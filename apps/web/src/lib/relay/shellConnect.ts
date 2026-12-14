import type { RelayOffer } from "../../../../../packages/mux/relay-offer.ts";
import { hintedRelays } from "../../../../../packages/protocol/relay-regions.ts";
import { accountDevice, withAccountDevice } from "../account/accountDevice.ts";
import { directoryProbeTargets } from "../account/myPcs.ts";
import { noteSession, SEEN_PCS_MAX } from "../account/seenPcs.ts";
import { keepFinding } from "./keptPcFacts.ts";
import { importPublicKey } from "../../../../../packages/mux/relay-e2ee.ts";
import { SignedOutError } from "../../../../../packages/account/service-wire.ts";
import { setTransport } from "../transport.ts";
import type { SavedDevice } from "./device.ts";
import { clearPcRemoved } from "./removedPcs.ts";
import { failureOf, forgetsDevice, markRemovedPc, offerDigest, openWayOf, type Attempt } from "./shellState.ts";
import type { RelayTransport } from "./transport.ts";
import { installOtherPcs, routedTransport } from "./otherPcs.ts";
import { shellOtherPcs } from "./otherPcsShell.ts";
import { ConsentChangedError } from "./accountController.ts";
import { endPairingSubject, withPairingConsent } from "./pairingHandoff.ts";
import { refusalOf } from "./firstLink.ts";
import { directoryRelayHint } from "./pcSweep.ts";
import { keepLaunchJoin, keepLaunchTried, launchJoinFor } from "./shellFront.ts";
import type { ShellPorts } from "./shellPorts.ts";

/** How long a failed saved-PC open waits at most for an optional directory relay hint before showing failure or failing over. */
export const DIRECTORY_HINT_WAIT_MS = 2_000;
/** How long a fresh account pairing waits for its link and sign-in before the PC opens anyway: a PC slow to answer must not hold the app. */
export const ACCOUNT_STEPS_WAIT_MS = 15_000;

/** The PC a hand open was marking as chosen was forgotten meanwhile: nothing is written for it. */
export class PcForgotten extends Error {
  constructor() { super("This PC was forgotten on this device"); this.name = "PcForgotten"; }
}

/**
 * The shell's open of a PC: one attempt from its connecting screen to the PC's admission, the enrollment that follows,
 * and the app it starts. Over the shell's ports (ShellPorts): the shell keeps every value these read and write.
 */
export function createShellConnect(p: ShellPorts) {
  // the mount's callbacks, called as plain functions, as the shell calls them: never with the ports as their receiver
  const { open, countOpen } = p;
  /** The PC's relay key as this device's record of its PCs names it (account/seenPcs.ts). */
  const endpointOf = (offer: RelayOffer): string => Array.from(importPublicKey(offer.server_public_key), (byte) => byte.toString(16).padStart(2, "0")).join("");
  /**
   * This device's own record of the PCs it held sessions with (account/seenPcs.ts): the PC just let it in, on a
   * channel bound to that PC's relay key, while signed in. Nothing waits for it; a refusal checks the account-store admission record.
   */
  const noteAdmitted = async (attempt: Attempt): Promise<void> => {
    try {
      // The authenticated identity belongs to this attempt, never to a later sign-in in another tab.
      const signedIn = attempt.accountOpen?.account ?? attempt.signIn?.account ?? attempt.recordFor;
      if (signedIn === undefined) return;
      const endpoint = endpointOf(attempt.offer);
      // what this device did itself here: a pairing it just made at the PC, by a QR code of that PC for the account
      // (`added`), or otherwise (a code typed here, the digits, a code for this device alone: `paired`); nothing, where
      // it opened a PC it held or was shown
      const made = !attempt.paired || attempt.fresh === true;
      // a code that carries the account's mark (`admission: 1`): one without it pairs with the PC alone
      const scanned = attempt.code && attempt.offer.admission === 1 && attempt.codeTyped !== true && attempt.accountEnrollment === true && !attempt.accountless;
      await p.decisions.update("admitted_pcs", (all) => ({ ...all, [signedIn]: [...(all?.[signedIn] ?? []).filter((key) => key !== endpoint), endpoint].slice(-SEEN_PCS_MAX) }));
      await noteSession(signedIn, endpoint, !made ? "none" : scanned ? "added" : "paired");
    } catch (error) {
      console.warn("Ovis: this session was not written to the device's record of its PCs", error instanceof Error ? error.name : error);
    }
  };
  const findDirectoryHint = (attempt: Attempt): Promise<string | undefined> | undefined => {
    if (!attempt.paired || attempt.fresh === true || attempt.accountOpen !== undefined || attempt.extraRelays !== undefined
      || attempt.retriedDirectoryHint === true || !p.account.enabled || hintedRelays(attempt.offer.relay, [attempt.offer.relay]) === undefined) return undefined;
    if (p.directoryHintRead?.attempt === attempt) return p.directoryHintRead.result;
    const waitHint = new AbortController();
    p.hintAbort?.abort();
    p.hintAbort = waitHint;
    const result = new Promise<string | undefined>((resolve) => {
      const onAbort = (): void => done(undefined);
      const timer = setTimeout(() => waitHint.abort(), DIRECTORY_HINT_WAIT_MS);
      const done = (found: string | undefined): void => {
        clearTimeout(timer);
        waitHint.signal.removeEventListener("abort", onAbort);
        if (p.hintAbort === waitHint) p.hintAbort = null;
        resolve(found);
      };
      waitHint.signal.addEventListener("abort", onAbort, { once: true });
      void (async (): Promise<string | undefined> => {
        const saved = await p.store.get(attempt.offer.server_id);
        if (waitHint.signal.aborted || p.last !== attempt || saved === undefined || (saved.relays?.length ?? 0) > 0) return undefined;
        const listed = await p.account.lookupDirectory(waitHint.signal);
        if (waitHint.signal.aborted || p.last !== attempt) return undefined;
        const target = directoryProbeTargets(listed).find((row) => row.server_id === saved.server_id);
        const hint = directoryRelayHint(saved.relay, saved.relays, target?.relay);
        if (hint !== undefined) p.keepRelayHint(saved, hint);
        return hint;
      })().then(done, () => done(undefined));
    });
    p.directoryHintRead = { attempt, result };
    return result;
  };

  const observeOwnAssignment = async (attempt: Attempt, controller: AbortController): Promise<void> => {
    const hintRead = findDirectoryHint(attempt);
    const hint = hintRead === undefined ? undefined : await hintRead;
    if (controller.signal.aborted || p.last !== attempt || p.shown?.kind !== "connecting") return;
    if (hint !== undefined) {
      void connect({ ...attempt, extraRelays: [hint], retriedDirectoryHint: true });
      return;
    }
    const id = attempt.offer.server_id;
    p.ownOffline = { id, finding: { kind: "offline", reason: "pc", at: Date.now() } };
    keepFinding(id, p.ownOffline.finding, attempt.offer);
    // The final relay socket still listens for the PC: showing the finding is not a failed handshake.
    p.show({ kind: "failed", failure: "pc-offline", name: attempt.offer.name ?? null, detail: null, server_id: id }, attempt);
  };

  const connect = async (attempt: Attempt): Promise<void> => {
    clearTimeout(p.holdTimer);
    if (!attempt.paired && p.codeLapsed(attempt.offer)) { p.askNewScan(attempt.offer); return; }
    attempt.compared = false;
    attempt.approvalPending = false;
    // nor does a link refused before a new pairing
    if (!attempt.paired) p.refusedLinks.delete(attempt.offer.server_id);
    p.last = attempt;
    p.opening?.abort();
    p.hintAbort?.abort();
    p.ownOffline = null;
    const controller = new AbortController();
    p.opening = controller;
    p.show({ kind: "connecting", name: attempt.offer.name ?? null, ...(attempt.paired && attempt.fresh !== true ? {} : { pairing: true as const }) }, attempt);
    let opened: RelayTransport;
    try {
      // a saved pairing signs in with the row its record names: that row is the one this attempt may forget
      if (attempt.paired && attempt.accountOpen === undefined && attempt.row === undefined) {
        attempt.row = (await p.store.get(attempt.offer.server_id))?.device_id ?? null;
        if (controller.signal.aborted) return;
      }
      const accountOpen = attempt.accountOpen;
      if (accountOpen !== undefined) {
        const session = await p.account.stored();
        controller.signal.throwIfAborted();
        if (session?.sign_in_id !== accountOpen.sign_in_id || session.account !== accountOpen.account) throw new SignedOutError();
      }
      const prepared = accountOpen === undefined ? await p.account.prepare(attempt.offer, controller.signal, p.consentOf(attempt), attempt.addIfMissing === true) : {};
      attempt.accountEnrollment = prepared.accountKey !== undefined;
      if (prepared.account !== undefined) attempt.recordFor = prepared.account;
      if (!attempt.paired) {
        const marked = attempt.offer.code !== undefined && attempt.offer.admission === 1;
        const saved = marked ? await p.store.get(attempt.offer.server_id) : undefined;
        // a Cancel, or another link, while the record was read: what a refused link restores is the newer attempt's
        if (controller.signal.aborted) return;
        if (marked) p.markedPairings.set(attempt.offer.server_id, saved?.device_id != null ? { older: saved } : {});
        else p.markedPairings.delete(attempt.offer.server_id);
      }
      if (!attempt.paired && (attempt.accountless || attempt.signIn)) {
        attempt.consent = { id: `${offerDigest(attempt.offer)}:${crypto.randomUUID()}`, owner: !attempt.accountless && attempt.signIn?.sign_in_id ? { account: attempt.signIn.account, sign_in_id: attempt.signIn.sign_in_id } : null };
      }
      opened = await open(attempt.offer, {
        store: !attempt.paired ? withPairingConsent(p.store, attempt.consent) : p.store, label: p.label, signal: controller.signal,
        ...prepared,
        ...(attempt.extraRelays ? { extraRelays: attempt.extraRelays } : {}),
        handOffSavedRefusals: attempt.paired,
        onAssigned: (pcOnline) => {
          if (pcOnline === false && !p.launchedHere && p.entry.serverId === attempt.offer.server_id && p.entry.offer === null
            && attempt.paired && attempt.fresh !== true && attempt.pairingRefused === undefined) {
            void observeOwnAssignment(attempt, controller);
          }
        },
        ...(accountOpen === undefined ? {} : { store: withAccountDevice(p.store, accountDevice(attempt.offer, accountOpen.key)), accountOpensAll: true }),
        ...(p.directSocket ? { directSocket: p.directSocket, ...(p.directTailnet ? { directTailnet: p.directTailnet } : {}) } : {}),
        ...(!attempt.paired && attempt.offer.code !== undefined ? {
          keyProof: (keyFingerprint: string) => {
            if (controller.signal.aborted || p.last !== attempt) return;
            attempt.approvalPending = true;
            if (p.shown?.kind === "connecting") p.show({ ...p.shown, keyFingerprint });
          },
        } : {}),
        // a link without a code: the digits wait on screen until this phone says they match
        compare: (digits, approveOn) => new Promise<void>((resolve) => {
          if (controller.signal.aborted) return;
          attempt.compared = true;
          // a join a PC's own page started for itself: the PC (or a device of the account) takes this number there, and that
          // is the comparison, so the join goes on at once and the screen only shows the number. So does a first join, typed
          // or not: the PC shows this number beside its Approve, and nobody else can approve it
          if ((p.sheetJoin?.alone && attempt.typed !== true) || approveOn !== undefined) {
            p.show({ kind: "compare", name: attempt.offer.name ?? null, digits, confirmed: true, challenge: ++p.challenge, ...(p.sheetJoin?.alone ? { alone: true as const } : {}), ...(approveOn === undefined ? {} : { approveOn }) });
            resolve();
            return;
          }
          p.comparison = { name: attempt.offer.name ?? null, digits, matched: resolve, typed: attempt.typed === true };
          p.show({ kind: "compare", name: p.comparison.name, digits: p.comparison.typed ? "" : digits, confirmed: false, challenge: ++p.challenge, ...(p.comparison.typed ? { typed: true } : {}) });
        }),
        onPcAway: () => { void p.moveAway(opened); },
        // the PC turned this phone away after it was in: the app goes, and the reason takes its place
        onFatal: (error) => {
          if (p.transport !== opened || p.last === null) return;
          p.transport = null;
          p.app?.unmount();
          p.app = null;
          installOtherPcs(null);
          p.updates.cancel();
          void p.failed(error, p.last);
        },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ConsentChangedError && p.last === attempt) {
        if (!attempt.paired && p.entry.offer === attempt.offer) { p.last = null; p.opening = null; p.readAgain(attempt.offer, () => undefined); return; }
        // a PC this page already paired opens with the key it holds, and joins no account
        if (attempt.paired) { await connect({ ...attempt, accountless: true }); return; }
      }
      await p.failed(error, attempt);
      return;
    }
    if (controller.signal.aborted) { opened.close(); return; }
    p.ownOffline = null;
    p.hintAbort?.abort();
    // the row the PC admitted this session as, which its channel saved: only it may be replaced by an older record, or
    // forgotten. Not read from the store again, where another tab may have saved a newer pairing of this PC since
    attempt.row = opened.deviceId ?? null;
    void noteAdmitted(attempt);
    p.opening = null;
    p.comparison = null;
    markRemovedPc(attempt.offer.server_id, null);
    clearPcRemoved(attempt.offer.server_id);
    p.openedBy = openWayOf(attempt);
    // change 8: the account key opened a PC that had turned this device's pairing down as revoked: that pairing is
    // forgotten, as the refusal would have done; the PC is not marked removed, it just let this device in
    const refusedBefore = attempt.pairingRefused;
    if (refusedBefore !== undefined && forgetsDevice(failureOf(refusedBefore.error, { code: false, paired: true, compared: false, codeless: false }))) {
      void p.forgetRow(refusedBefore.attempt).catch(() => undefined);
    }
    // the PC admitted this phone: a pairing code is spent, and every later attempt (Try again on
    // the update screen included) signs with the saved device key instead of pairing again
    const { code, ...saved } = attempt.offer;
    const fresh = !attempt.paired || attempt.fresh === true;
    const enrolled: Attempt = { ...(attempt.consent ? { consent: attempt.consent } : {}), offer: saved, code: false, paired: true, accountEnrollment: attempt.accountEnrollment === true, retryEnrollment: attempt.retryEnrollment === true, ...(attempt.row === undefined ? {} : { row: attempt.row }), ...(fresh ? { fresh: true } : {}), ...(attempt.accountless ? { accountless: true } : {}), ...(attempt.signIn ? { signIn: attempt.signIn } : {}), ...(attempt.recordFor === undefined ? {} : { recordFor: attempt.recordFor }), ...(attempt.accountOpen ? { accountOpen: attempt.accountOpen } : {}), ...(attempt.retriedAccountOpen ? { retriedAccountOpen: true } : {}) };
    p.last = enrolled;
    if (code !== undefined && p.entry.offer !== null) p.entry = { ...p.entry, offer: null };
    p.transport = opened;
    await p.updates.admit(opened, enrolled);
  };

  const keepOwnAnswer = (opened: RelayTransport, attempt: Attempt): void => {
    const route = opened.answeredRoute;
    if (route) keepFinding(attempt.offer.server_id, { kind: "answered", route, rttMs: 0 }, null);
  };
  const enterApp = (opened: RelayTransport, attempt: Attempt): void => {
    if (launchJoinFor(attempt.offer.server_id)) keepLaunchJoin(null);
    p.lastPc = attempt.offer.server_id;
    void p.decisions.set("last_pc", p.lastPc).catch(() => undefined);
    keepLaunchTried([]);
    // what the lists of every page of this browser may say of it meanwhile: it answered here (keptPcFacts, display only)
    keepOwnAnswer(opened, attempt);
    // the pairing's own page opened the PC: a later load of it acts as whoever is signed in then
    endPairingSubject(p.decisions, attempt.offer.server_id);
    if (attempt.consent) void p.store.update(attempt.offer.server_id, (row: SavedDevice | undefined) => {
      if (!row) throw new PcForgotten();
      if (row.pending_consent?.id !== attempt.consent?.id) return row;
      const { pending_consent: _consumed, ...rest } = row;
      return rest;
    }).catch((error: unknown) => { if (!(error instanceof PcForgotten)) console.warn("Ovis: pairing consent was not consumed", error); });

    // the sidebar's other PCs, each on a session of its own (otherPcs.ts): their requests leave this PC's carrier
    const others = shellOtherPcs({ label: p.label, directSocket: p.directSocket, directTailnet: p.directTailnet, account: p.account, open, countOpen });
    installOtherPcs(others);
    setTransport(routedTransport(opened, others));
    if (p.openedBy !== null) { countOpen(p.openedBy); p.openedBy = null; }
    p.shell?.unmount(); p.shell = null;
    p.app = p.mount.renderApp(); p.account.armRefresh();
    p.keepSaved();
    p.registerPending(attempt.offer.server_id);
    p.last = { ...attempt, fresh: false };
  };
  /**
   * A first link the PC refused (refusalOf): its new row there is gone. Kept for the failure screen, which says why
   * instead of the session's end that follows; while the pairing's own connecting screen is up, that screen comes now,
   * and the app is not opened over the row. True when the refusal was one of those.
   */
  const linkRefused = (opened: RelayTransport, attempt: Attempt, error: unknown): boolean => {
    if (attempt.fresh !== true || refusalOf(error) === null) return false;
    p.refusedLinks.set(attempt.offer.server_id, error);
    if (p.app === null && p.last === attempt && p.transport === opened && p.shown?.kind === "connecting") {
      p.transport = null;
      void p.failed(error, attempt);
    }
    return true;
  };
  const enroll = (opened: RelayTransport, attempt: Attempt, settled?: () => void, signal?: AbortSignal): void => {
    // the confirm said this device gets a key of its own: a sign-in stored since then adds nothing to its account here
    // a sign-in through the account by the registered key: no pairing of this device's to enroll
    if (attempt.accountless || attempt.accountOpen !== undefined) return;
    p.enrolling.add(opened);
    const done = p.account.enroll(opened, attempt.offer.server_id, attempt.fresh === true, { consent: p.consentOf(attempt), ...(settled ? { settled } : {}), ...(signal ? { signal } : {}) }).then((enrollment) => {
      // the new row's link passed (or none was needed): the record it replaced is no longer kept
      p.markedPairings.delete(attempt.offer.server_id);
      if (p.app === null && p.last === attempt && p.shown?.kind === "ready") p.show({ ...p.shown, enrollment });
    }, (error: unknown) => {
      if (linkRefused(opened, attempt, error)) return;
      console.warn("Ovis: this PC did not join the account yet", error instanceof Error ? error.name : error);
      if (p.app === null && p.last === attempt && p.shown?.kind === "ready") p.show({ ...p.shown, enrollment: "failed" });
    }).finally(() => { p.enrolling.delete(opened); if (p.transport !== opened) opened.close(); });
    if (attempt.fresh === true && p.markedPairings.has(attempt.offer.server_id)) {
      const settledLink = done.then(() => undefined, () => undefined);
      p.linking.set(attempt.offer.server_id, settledLink);
      void settledLink.then(() => { if (p.linking.get(attempt.offer.server_id) === settledLink) p.linking.delete(attempt.offer.server_id); });
    }
  };
  const accepted = (opened: RelayTransport, attempt: Attempt): void => {
    if (p.transport !== opened) return;
    if (attempt.retryEnrollment) { p.last = attempt; p.show({ kind: "ready", name: attempt.offer.name ?? null, server_id: attempt.offer.server_id, enrollment: attempt.accountEnrollment ? "pending" : "local" }); enroll(opened, attempt); return; }
    // paired with the account's key just now: the PC's row for this device joins the account by a link, which ends
    // the row's other sessions (this one too), and the session then signs in again. Both happen here, behind the
    // connecting screen, before the app has a terminal for them to end; the rest of the enrollment goes on behind the app
    if (attempt.fresh && attempt.accountEnrollment && !attempt.accountless) {
      p.last = attempt;
      p.show({ kind: "connecting", name: attempt.offer.name ?? null, approved: true, pairing: true });
      let waited: ReturnType<typeof setTimeout> | undefined;
      // a Cancel on this screen ends the account steps too: no link, no store write, no app after it
      const steps = new AbortController();
      p.frontSteps?.abort();
      p.frontSteps = steps;
      const enter = (): void => {
        clearTimeout(waited);
        // past this point the steps go on behind the app, as any enrollment does, and a Cancel no longer ends them
        if (p.frontSteps === steps) p.frontSteps = null;
        if (steps.signal.aborted || p.transport !== opened || p.last !== attempt || p.app !== null) return;
        enterApp(opened, attempt);
      };
      // a marked pairing's row can do nothing but link until its first link passes: its connecting screen and its
      // Cancel stay until that link is answered (settled, or a refusal said) or the attempt ends
      // fixed wait: a PC that takes longer than this over the account's steps is opened without them
      if (!p.markedPairings.has(attempt.offer.server_id)) waited = setTimeout(enter, ACCOUNT_STEPS_WAIT_MS);
      enroll(opened, attempt, enter, steps.signal);
      return;
    }
    enterApp(opened, attempt);
    enroll(opened, attempt);
  };
  return { connect, endpointOf, findDirectoryHint, enroll, keepOwnAnswer, enterApp, accepted };
}
