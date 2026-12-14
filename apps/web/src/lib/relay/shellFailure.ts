import { AccountOpenUnsupportedError, RelayPcOfflineError, RelayUnreachableError } from "../../../../../packages/mux/relay-channel.ts";
import { MuxProtocolError } from "../../../../../packages/mux/relay-mux.ts";
import { nextOpenStep, openRefusalOf } from "../account/openPc.ts";
import { newPcs } from "../account/myPcs.ts";
import { keepFinding } from "./keptPcFacts.ts";
import { ServerIdentityChangedError } from "./device.ts";
import { holdWaitMs } from "./joinHold.ts";
import { markPcRemoved } from "./removedPcs.ts";
import { failureOf, forgetsDevice, keyMismatch, offerChangedOf, offerOf, pairsAgainWithoutKey, type Attempt } from "./shellState.ts";
import { ADMISSION_WAIT_MS } from "./accountController.ts";
import { issueLaunch } from "./shellRoute.ts";
import { AccountPcError } from "../account/join.ts";
import { refusalOf } from "./firstLink.ts";
import { ACCOUNT_READ_WAIT_MS, keyRefused, pairingTakesOver } from "./pcHub.ts";
import { pcOpenability } from "./pcPick.ts";
import { keepLaunchTried, launchTried } from "./shellFront.ts";
import type { ShellPorts } from "./shellPorts.ts";

const HOLD_RETRY_MIN_MS = 1_000;
const HOLD_RETRY_MAX_MS = 30_000;

/**
 * What the shell does when an open fails: the refusal's next step (the account key, the pairing saved here, a wait, a
 * new pairing), what is forgotten or kept, and the failure screen. Over the shell's ports (ShellPorts): the shell keeps
 * every value these read and write.
 */
export function createShellFailure(p: ShellPorts) {
  // the mount's callback, called as a plain function, as the shell calls it: never with the ports as its receiver
  const { navigate } = p;
  /**
   * The account sign-in into `attempt`'s PC once more, by the one rule and the key a read of the account made now gives
   * (fixed wait: see ACCOUNT_READ_WAIT_MS): a sign-in made again on this device meanwhile signs in with its own key.
   */
  const accountOpenAgain = async (attempt: Attempt, tries: number): Promise<void> => {
    const serverId = attempt.offer.server_id, name = attempt.offer.name ?? null;
    p.show({ kind: "connecting", name }, attempt);
    const read = await readAccountWithin();
    if (p.last !== attempt) return;
    const again = read ? accountWayNow(serverId) : null;
    if (again === null) { p.show({ kind: "failed", failure: read ? "not-added-yet" : "account-unreachable", name, detail: null, server_id: serverId }, attempt); return; }
    await p.connect({ ...again, unseenTries: tries });
  };
  const failed = async (error: unknown, attempt: Attempt): Promise<void> => {
    if (p.last !== attempt) return;
    p.comparison = null;
    const blocked = offerChangedOf(error, attempt.offer); if (blocked !== null) { p.show(blocked, attempt); return; }
    // change 8: a PC that turns the account key down (an old PC, or a refusal at sign-in) opens by the pairing saved here instead, once: the way it opened before, never a wait for the account, a removal or a join
    if (attempt.pairingAfter !== undefined && pairingTakesOver(error)) {
      await p.connect({ ...attempt.pairingAfter, fellBack: true });
      return;
    }
    // the account key tried after a finished pairing was turned down: whatever it met, that pairing's refusal is the word
    if (attempt.pairingRefused !== undefined) {
      const { error: refusedWith, attempt: pairing } = attempt.pairingRefused;
      p.last = pairing;
      await failed(refusedWith, pairing);
      return;
    }
    // change 8: a finished pairing here that its PC turns down (an old saved pairing it no longer knows, one it took back,
    // or holds) tries the account key once, when the one rule opens the PC by it, before the page says why
    if (attempt.paired && attempt.accountOpen === undefined && attempt.code === false && attempt.fresh !== true && attempt.accountTried !== true
      && attempt.accountless !== true && attempt.signIn === undefined && keyRefused(error)) {
      const byKey = await accountAfterRefusal(attempt.offer.server_id);
      if (p.last !== attempt) return;
      if (byKey !== null) {
        await p.connect({ ...byKey, pairingRefused: { error, attempt: { ...attempt, accountTried: true } } });
        return;
      }
    }
    const refusal = attempt.paired ? openRefusalOf(error, attempt.accountOpen !== undefined) : null;
    // a PC answers a key it does not list with a bare auth_failed (server/relay/session.ts). It means removal only if this
    // device previously opened the PC with this account: only one that did says it removed this device
    const bareRefusal = error instanceof MuxProtocolError && error.code === "auth_failed";
    let seen = false;
    if (bareRefusal && attempt.accountOpen !== undefined) {
      try {
        seen = (await p.decisions.get("admitted_pcs"))?.[attempt.accountOpen.account]?.includes(p.endpointOf(attempt.offer)) === true;
      } catch {
        if (p.last === attempt) p.show({ kind: "failed", failure: "account-unreachable", name: attempt.offer.name ?? null, detail: null, server_id: attempt.offer.server_id }, attempt);
        return;
      }
    }
    if (p.last !== attempt) return;
    // this device's account key (every open key is one the service confirmed) that the PC has not read yet gets the same
    // bare auth_failed as a key it will never let in. It stays an account sign-in: the codeless join, which a PC takes only
    // while its own QR code is shown (server/relay/session.ts accountJoin), would end where nobody showed one
    if (bareRefusal && attempt.accountOpen !== undefined && !seen) { await p.waitForPcRead(attempt, attempt.accountOpen); return; }
    const step = (attempt.accountOpen !== undefined && error instanceof AccountOpenUnsupportedError) ? { kind: "pair" as const }
      : refusal === null ? null : nextOpenStep(refusal, attempt.retriedAccountOpen === true);
    if (step !== null) {
      switch (step.kind) {
        case "retry": await p.connect({ ...attempt, retriedAccountOpen: true }); return;
        case "pair":
          p.cancelAttempt();
          // Resume a sheet already pressed in place; navigating would dismiss it on a phone.
          if (p.entry.offer?.server_id === attempt.offer.server_id && p.sheetJoin?.server_id === attempt.offer.server_id) {
            p.show(p.confirmOf(p.entry.offer));
            p.pair();
            return;
          }
          const listed = p.rowToJoin(attempt.offer.server_id);
          const typed = listed !== undefined && newPcs([listed], Date.now()).length > 0;
          await p.joinPc({ ...attempt.offer, join: attempt.offer }, {
            sheet: typed ? "new" : "join", alone: true, pairingFallback: true, ...(typed ? { typed: true } : {}),
          });
          return;
        case "wait": {
          p.show({ kind: "connecting", name: attempt.offer.name ?? null, waiting: true, ...(step.hold === undefined ? {} : { hold: step.hold }) }, attempt);
          const remainingMs = holdWaitMs(step.hold, Date.now()) ?? 0;
          const retryMs = attempt.holdRetryMs ?? HOLD_RETRY_MIN_MS;
          // The refusal closes the channel, so retry in case the PC starts accepting this device.
          // Back off from one second, capped by any remaining time on this PC's deadline.
          p.holdTimer = setTimeout(() => {
            if (p.last === attempt) void p.connect({ ...attempt, holdRetryMs: Math.min(HOLD_RETRY_MAX_MS, retryMs * 2) });
          }, remainingMs > 0 ? Math.min(remainingMs, retryMs) : retryMs);
          return;
        }
        default: {
          const exhaustive: never = step;
          return exhaustive;
        }
      }
    }
    if (pairsAgainWithoutKey(error, { ...attempt, codeless: attempt.codeless === true })) {
      await forgetRow(attempt);
      if (p.last !== attempt) return;
      await p.connect({ ...attempt, refreshed: true });
      return;
    }
    // the PC ends a refused row's sessions as it answers that row's first link, and the end may come here first: a
    // marked pairing's link still on its way is waited for, bounded, so its refusal decides what is kept
    const inFlight = p.linking.get(attempt.offer.server_id);
    if (inFlight !== undefined && p.refusedLinks.get(attempt.offer.server_id) === undefined) {
      // fixed wait: a link answer that takes longer than the admission's own bound counts as none
      await Promise.race([inFlight, new Promise<void>((resolve) => { setTimeout(resolve, ADMISSION_WAIT_MS); })]);
      if (p.last !== attempt) return;
    }
    // a first link this PC refused (linkRefused): its words say more than the end of the session that may follow it
    const refused = p.refusedLinks.get(attempt.offer.server_id);
    const failure = refusalOf(error) ?? failureOf(error, attempt);
    // the relay had nobody for this PC: what every list of this browser says of it now, over an answer kept from before
    if (failure === "pc-offline" && error instanceof RelayPcOfflineError) keepFinding(attempt.offer.server_id, { kind: "offline", reason: "pc", at: Date.now() }, null);
    // the PC ended a marked pairing's new row before its link passed, with a refusal of its own words or none: the
    // record the scan replaced still names a pairing the PC may hold, and opens it as before the scan
    const restored = refused !== undefined || (attempt.fresh === true && failure === "revoked") ? await reopenOlder(attempt) : "none";
    if (restored === "restored") { p.refusedLinks.delete(attempt.offer.server_id); return; }
    if (p.last !== attempt) return;
    if (failure === "revoked") {
      const saved = await p.store.get(attempt.offer.server_id);
      if (p.last !== attempt) return;
      // a link whose answer was lost: the PC may hold the account key now, so that key is tried once before anything is
      // forgotten; a link the PC refused never gave it that key
      if (refused === undefined && saved?.pending_key && !attempt.retriedPending) {
        const { pending_key: pending, ...rest } = saved;
        await p.store.update(saved.server_id, () => ({ ...rest, private_key: pending.private_key, public_spki: pending.public_spki }));
        if (p.last !== attempt) return;
        await p.connect({ ...attempt, retriedPending: true });
        return;
      }
    }
    // forgotten once the PC ended the pairing: its session ended, a sign-in was refused, or it turned a new pairing's
    // first link away (refusalOf: the code ended, the link was for another account than the one it was set up for, or
    // the account did not confirm the device), which ends that row and leaves no older record to reopen
    p.markedPairings.delete(attempt.offer.server_id);
    // the attempt's own row only, read and deleted in one write: a Forget or a newer pairing made since stands
    const rowEnded = restored === "none" && refused instanceof AccountPcError && refusalOf(refused) !== null;
    // removed by the PC: kept first, with its name, so every list still draws its row and says Removed once its keys are
    // forgotten below, until this device is let in again (removedPcs)
    if (forgetsDevice(failure)) markPcRemoved({ server_id: attempt.offer.server_id, account: null, why: "revoked", at: Date.now(), ...(attempt.offer.name ? { name: attempt.offer.name } : {}) });
    if (forgetsDevice(failure) || rowEnded) await forgetRow(attempt).catch(() => undefined);
    if (p.last !== attempt) return;
    p.refusedLinks.delete(attempt.offer.server_id);
    const mismatch = error instanceof ServerIdentityChangedError && error.saved !== undefined && error.offered !== undefined
      ? keyMismatch(attempt.offer.server_id, [{ key: error.saved, from: "saved" }, { key: error.offered, from: "link" }]) : null;
    // A saved Ovis-relay pairing without an authenticated relay list yet may have moved to another Ovis relay listed in
    // the account directory; consult the directory once under a strict deadline covering both storage and HTTP reads,
    // with an attempt-owned AbortSignal passed straight to listPcs so timeout/Cancel aborts it and Retry starts fresh.
    const hintRead = refused === undefined && (error instanceof RelayPcOfflineError || error instanceof RelayUnreachableError) ? p.findDirectoryHint(attempt) : undefined;
    if (hintRead !== undefined) {
      const hint = await hintRead;
      if (p.last !== attempt) return;
      if (hint !== undefined) {
        await p.connect({ ...attempt, extraRelays: [hint], retriedDirectoryHint: true });
        return;
      }
    }
    // the PC a launch opened before its check could say it is off: the relay now says nobody answered (timeout: a PC that
    // answered and refused, or ran into an error, is on and keeps its card), and the launch lands where it
    // would have, on the front page, which goes on with the PCs it did not try; a PC opened by a person keeps its card
    if (p.launchedHere && attempt.paired && attempt.fresh !== true && p.app === null && failure === "pc-offline" && error instanceof RelayPcOfflineError && refused === undefined && !p.launchStays() && p.entries === 0) {
      // left: Back restoring this page from the browser's cache loads it again (the pageshow below)
      if (await issueLaunch(p.decisions, { resume: true }, () => p.last === attempt && p.entries === 0 && !p.launchStays())) {
        p.cancelAttempt(); p.left = true; keepLaunchTried([...launchTried(), attempt.offer.server_id]); navigate("/"); return;
      }
      if (p.last !== attempt) return;
    }
    const finalFailure = (refused === undefined ? null : refusalOf(refused)) ?? failure;
    if (finalFailure === "relay-unreachable" && attempt.paired && !attempt.fresh) {
      keepFinding(attempt.offer.server_id, { kind: "offline", reason: "relay", at: Date.now() }, attempt.offer);
    }
    if (finalFailure !== "pc-offline") p.ownOffline = null;
    p.show({ kind: "failed", ...(attempt.paired && attempt.fresh !== true ? {} : { pairing: true as const }),
      ...(attempt.approvalPending ? { keyApproval: attempt.codeTyped ? "typed-code" : "key-link" } as const : {}),
      failure: finalFailure, name: attempt.offer.name ?? null, detail: null, server_id: attempt.offer.server_id, ...(mismatch ? { mismatch } : {}) }, attempt);
  };
  /** Forgets the attempt's own row (Attempt.row), or the saved record when the attempt never knew one. */
  const forgetRow = async (attempt: Attempt): Promise<void> => {
    if (attempt.accountOpen !== undefined || attempt.row === null) return;
    if (attempt.row === undefined) await p.store.remove(attempt.offer.server_id);
    else await p.store.removeRow(attempt.offer.server_id, attempt.row);
  };
  /**
   * The record of a saved pairing that paired again from a marked code and whose new link was refused: saved again, and
   * the PC opened with it, as it was before the scan. Only while the refused row's own record is the saved one, checked
   * in the same write: a Forget or a newer pairing made since (another tab) stands ("superseded"). "none": there is none.
   */
  const reopenOlder = async (attempt: Attempt): Promise<"restored" | "none" | "superseded"> => {
    const kept = p.markedPairings.get(attempt.offer.server_id);
    const older = kept?.older;
    if (older === undefined) return "none";
    p.markedPairings.delete(attempt.offer.server_id);
    let superseded = false;
    try {
      await p.store.update(older.server_id, (current) => {
        if (current === undefined || attempt.row == null || current.device_id !== attempt.row) { superseded = true; throw new DOMException("The refused pairing was replaced", "AbortError"); }
        return older;
      });
    } catch (error) {
      if (superseded) return "superseded";
      // a store that cannot keep the record says why
      void failed(error, attempt);
      return "restored";
    }
    // a Cancel or another link meanwhile owns the screen
    if (p.last === attempt) void p.connect({ offer: offerOf(older), code: false, paired: true, accountEnrollment: attempt.accountEnrollment === true, ...(attempt.signIn ? { signIn: attempt.signIn } : {}) });
    return "restored";
  };
  /**
   * A read of the account made now and answered, waited for at most ACCOUNT_READ_WAIT_MS (fixed wait: see there): true
   * once it ended. reread waits out a read already under way and then reads again, so the rows the one rule is asked
   * about next are for the current sign-in. A failed directory response may keep that sign-in's verified routes.
   * False for a read that hung or threw: don't switch credentials on the basis of an unfinished read.
   */
  const readAccountWithin = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ACCOUNT_READ_WAIT_MS); });
    try { return await Promise.race([p.account.reread().then(() => true, () => false), late]); } finally { clearTimeout(timer); }
  };
  /**
   * change 8: the account's own way into a PC whose finished pairing here it just turned down, from a read of the account
   * made now (fixed wait: see ACCOUNT_READ_WAIT_MS; a hung read leaves the pairing's refusal to show). Null when the one
   * rule does not open it by the account key.
   */
  const accountAfterRefusal = async (serverId: string): Promise<Attempt | null> => {
    if (!p.account.enabled || !await readAccountWithin()) return null;
    return accountWayNow(serverId);
  };
  /**
   * The account's own way into `serverId` from the directory and this sign-in's registered key.
   */
  const accountWayNow = (serverId: string): Attempt | null => {
    const view = p.account.state, openKey = p.account.openKey;
    if (view?.kind !== "signed-in" || view.pcs === null) return null;
    const row = view.pcs.find((pc) => pc.server_id === serverId);
    const way = row === undefined ? null : pcOpenability(row, { keyed: openKey !== null });
    if (way === null || !way.open || openKey === null) return null;
    const { server_id, server_public_key, relay, name } = way.target;
    return { offer: { v: 1, server_id, server_public_key, relay, ...(name === undefined ? {} : { name }) }, code: false, paired: true, accountOpen: openKey };
  };
  return { failed, forgetRow, accountOpenAgain, readAccountWithin, accountWayNow };
}
