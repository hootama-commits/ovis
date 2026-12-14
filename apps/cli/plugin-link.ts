/**
 * `link`: a PC with no screen of its own joins the relay from its terminal (docs/relay.md, "A PC
 * with no screen"). Both ways are the ones its own Settings page offers, through the same routes:
 *
 * - `link` (also `add` and `login`, apps/cli/plugin-runtime.ts COMMAND_ALIASES): sign in to the account with a device code (as a PC's own page does,
 *   packages/account/deviceSignIn.ts): the Ovis link page's where the service has it, else, or with
 *   `--github` / `--google`, the provider's own device flow. Then list this PC in the account (apps/web/src/lib/account/addThisPc.ts),
 *   once the person here confirmed the account that signed in (typed yes at its name, or named it with `--account`, the
 *   only way without a terminal: whoever signs in with the code picks the account), and wait until a device signed in to
 *   it presses Add on this PC's card: that is the account's one-press admission, which this PC takes with its own key's
 *   proof (`addByPress`). At a terminal it then lets in the first device that opens this PC, which nobody else may,
 *   once the six digits that device shows are typed (`watchFirstJoins`).
 * - `link --qr` (or `--print`), and `link` on a PC that takes no such admission: the same sign-in, then
 *   one QR code: a device signed in to that account that scans it puts this PC in the account, with nothing
 *   to type and nothing to approve here (docs/relay.md, "Who gets in": a code admits whoever holds it).
 *   So the code is shown only on a terminal (or with `--print`), on a screen of its own that goes when it ends, for
 *   30 minutes at most (under the fleet preview, apps/host/platform/preview.ts: only on a terminal, `--print` too, and only once
 *   Enter was pressed there under the name of the account that signed in), and the command says which account this PC
 *   joined and by which of its devices. Any other device the code let in is asked about, and removed unless the person
 *   types keep; with this PC in another account than the one that signed in, every device that came since the code was
 *   shown is removed.
 * - `link --approve`: the same sign-in, then approve here, after comparing six digits, the device of the account that
 *   adds it.
 * - `link --code`: the code to type and the relay QR code that Connect a device shows, renewed
 *   as they run out, until Ctrl+C.
 *
 * It talks only to a server on this machine (a loopback address): approving a device is an act of
 * the PC itself (docs/relay.md, "Who gets in"), and the sign-in lives in this process.
 */
import { hostname } from "node:os";
import { isLoopbackHost } from "../host/services/access/access.ts";
import { accountOsOfPlatform, type AccountOs } from "../../packages/protocol/account-asker.ts";
import { decodeOffer } from "../../packages/mux/relay-offer.ts";
import { DEFAULT_ACCOUNT_SERVICE } from "../../packages/protocol/web-policy.ts";
import { importPublicKey } from "../../packages/mux/relay-e2ee.ts";
import { startDeviceSignIn, startLinkPageSignIn } from "../../packages/account/deviceSignIn.ts";
import { ownPcProof } from "../../packages/account/pcProof.ts";
import { AccountService, AccountServiceError, DEVICE_PROVIDERS, offeredProviders, type DeviceProvider, type DirectoryPc } from "../../packages/account/service.ts";
import { memoryAccountStore, memoryLock, type AccountProvider } from "../../packages/account/store.ts";
import { shortAccount } from "./plugin-cli.ts";
import { NEW_PC_MS } from "../../packages/account/service-wire.ts";
import { type LinkOptions, POLL_MS, RELIST_MS, REOPEN_MS, WAITING_MS, WINDOW_MS, LAST_MS, waitFor, qr, LocalError, AwayError, localApi, type Api, relayOnline, relayOn, plainLabel, cli, PROVIDER_NAMES, appHost, remaining, STEP_INDENT, step, loginClosing } from "./plugin-link-local.ts";
import { type WaitingDevice, asking, askLine } from "./plugin-link-answers.ts";
import { linkWithCode, addByQr } from "./plugin-link-codes.ts";
import { takesPress, addByPress } from "./plugin-link-press.ts";
export { approveJoins, approveWaiting, lockRefusal, type OwnJoin, type WaitingDevice } from "./plugin-link-answers.ts";
export { linkSettings } from "./plugin-link-local.ts";

/** `os`: the system this PC runs, which the card of a listing that asks to join shows the account's devices */
export interface Listing { readonly serverId: string; readonly entry: { label: string; public_key: string; relay: string; os?: AccountOs } }

/**
 * Lists this PC in the account with its relay key, which opens the approve-here window (addThisPc.ts
 * listThisPc). An entry about to stop showing as new is listed anew: the service keeps `added_at`
 * over a PUT, so only a DELETE then a PUT shows the card again. The entry is `unlisted.listing` from
 * before that DELETE (whose answer can be lost after the service applied it) until the PUT lands: the
 * caller lists it again until it is back, so a renewal never leaves the PC unlisted.
 * A device code's sign-in may end only a pending listing it wrote itself (account#63), and a refresh takes only a
 * confirmed PC: a listing an earlier run wrote is kept as it is, by a PUT, and `unlisted.kept` says so from then on.
 */
async function listThisPc(api: Api, service: AccountService, now: () => number, unlisted: { listing: Listing | null; kept: boolean }, opened?: Listing): Promise<Listing> {
  const listing = opened ?? await openedListing(api);
  const listed = (await service.listPcs()).find((pc) => pc.server_id === listing.serverId);
  if (listed === undefined || unlisted.kept || now() - Date.parse(listed.added_at) < NEW_PC_MS - RELIST_MS) {
    await service.putPc(listing.serverId, { ...listing.entry, ...await ownPcProof(listing.serverId, (path) => api("POST", path)) });
    unlisted.listing = null;
    await nameRelayAccount(api, service);
    return listing;
  }
  unlisted.listing = listing;
  try { await service.deletePc(listing.serverId); } catch (error) {
    if (!(error instanceof AccountServiceError && error.status === 403 && error.code === "own_sign_in_required")) throw error;
    unlisted.kept = true;
  }
  if (await putListing(api, service, listing)) unlisted.listing = null;
  await nameRelayAccount(api, service);
  return listing;
}

export async function openedListing(api: Api): Promise<Listing> {
  const { url } = await api<{ url: string }>("POST", "/api/relay/link", { headers: { "x-ovis-local-only": "1" } });
  const offer = decodeOffer(url);
  if (offer === null) throw new LocalError("This PC's pairing link did not parse.");
  const label = (offer.name ?? offer.server_id.slice(0, 8)).slice(0, 48);
  const publicKey = Array.from(importPublicKey(offer.server_public_key), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const os = accountOsOfPlatform(process.platform);
  return { serverId: offer.server_id, entry: { label, public_key: publicKey, relay: offer.relay, ...(os === null ? {} : { os }) } };
}

/**
 * Tells this PC the account it is listed under, which its relay pass is asked under (docs/relay.md,
 * "Relay pass"). An Ovis from before relay passes has no such route; this runs again with every relist.
 */
async function nameRelayAccount(api: Api, service: AccountService): Promise<void> {
  const session = await service.session();
  if (session) await api("POST", "/api/account/relay-account", { body: { account: session.account } }).catch(() => undefined);
}

/** Lists this PC with its own proof (ownPcProof), which alone lists it again after `ovis logout` left the account. */
async function putListing(api: Api, service: AccountService, listing: Listing): Promise<boolean> {
  try { await service.putPc(listing.serverId, { ...listing.entry, ...await ownPcProof(listing.serverId, (path) => api("POST", path)) }); return true; } catch { return false; }
}


/**
 * What `add --account` and `join` say of a PC in another account than the one they were given: it is never moved, and
 * that account is named by its start only, as `ovis status` names it.
 */
export const inAnotherAccount = (options: LinkOptions, account: string, command: string): string =>
  `This PC is in another Ovis account (${shortAccount(account)}). Run ${cli(options)} logout to take it out of that one first, then run ${command} again.`;

/** `--account`'s id names `account`: all of it, or its start as `ovis status` shows it (12 characters at least). */
export const pins = (pinned: string, account: string): boolean => pinned === account || (pinned.length >= 12 && account.startsWith(pinned));

/**
 * The account that signed in, as the person at this PC is asked to confirm it. Its id leads, with where to compare it:
 * whoever signed in with the code chose that account, and the names of its PCs are its own word (a decoy account can
 * carry the owner's PC names), so they follow as what it lists, never as proof.
 */
function accountQuestion(options: LinkOptions, provider: AccountProvider, account: string, pcs: readonly DirectoryPc[]): string[] {
  const listed = pcs.slice(0, 6).map((pc) => `  - ${plainLabel(pc.label)}${Number.isFinite(Date.parse(pc.added_at)) ? ` (added ${pc.added_at.slice(0, 10)})` : ""}`);
  return [
    `Ovis account ${shortAccount(account)} (signed in with ${PROVIDER_NAMES[provider]}).`,
    "Compare this ID with Settings → Manage account → Account ID in your",
    `Ovis app, or with ${cli(options)} status on a PC you already use.`,
    ...pcs.length === 0 ? ["That account lists no PCs yet."]
      : ["That account lists:", ...listed, ...pcs.length > listed.length ? [`  and ${pcs.length - listed.length} more`] : []],
  ];
}

async function linkToAccount(options: LinkOptions, api: Api, forced: DeviceProvider | undefined, mode: { readonly approve: boolean; readonly print: boolean; readonly qr: boolean; readonly account?: string }): Promise<number> {
  const { out, signal } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;
  const status = () => api<{ account: string | null; enrolling?: boolean }>("GET", "/api/account/status");
  let first: { account: string | null; enrolling?: boolean };
  try { first = await status(); } catch (error) {
    if (!(error instanceof LocalError && error.status === 404)) throw error;
    out("The Ovis running on this PC is older than link needs. Update it in Settings → Updates (or reinstall the plugin), then run this again.\n");
    return 1;
  }
  if (first.account !== null) {
    // a script's --account names the account it means: another one is never reported as done, nor switched to
    if (mode.account !== undefined && !pins(mode.account, first.account)) {
      out(`${inAnotherAccount(options, first.account, `${cli(options)} add`)}\n`);
      return 1;
    }
    if (first.enrolling !== true) {
      out(`This PC is already in an Ovis account (${shortAccount(first.account)}).\n`);
      return 0;
    }
    out(`This PC is already in an Ovis account (${shortAccount(first.account)}), but its account's other devices are not in yet. Open the Ovis app on the phone that added it. Waiting for them; press Ctrl+C to stop.\n`);
    const stopAt = now() + WAITING_MS;
    for (;;) {
      await wait(POLL_MS, signal);
      let again: { account: string | null; enrolling?: boolean } | null = null;
      try { again = await status(); } catch (error) {
        if (!(error instanceof AwayError)) throw error;
      }
      if (again !== null && again.account === null) {
        out("This PC is no longer in an account. Run this again to add it.\n");
        return 1;
      }
      if (again !== null && again.enrolling !== true) {
        out(`This PC is in an Ovis account (${shortAccount(again.account ?? first.account)}): every device of that account can use it.\n`);
        return 0;
      }
      if (now() >= stopAt) {
        out("Stopped waiting after 30 minutes: this PC is in the account, but its other devices are not in yet. Open the Ovis app on the phone that added it, then run this again.\n");
        return 1;
      }
    }
  }
  if (options.accountService === null) {
    out("The account service is off on this PC (OVIS_ACCOUNT_SERVICE_URL=off). Link it with a code instead: run this again with --code.\n");
    return 1;
  }
  // Without --qr (or --print, which is about the QR code), a device of the account adds this PC by pressing Add, and
  // this PC takes that admission itself. One that takes none from here (its Step 2 off, or older) shows the QR code
  const takes = !mode.approve && !mode.qr ? await takesPress(api) : null;
  const press = takes === "press";
  const byQr = !mode.approve && !press;
  const preview = options.preview === true;
  // Whoever signs in with the code this command shows names the account this PC joins, and a code can leak (a
  // scrollback, a shared screen, a transcript). So the person at this PC confirms the account before anything is
  // listed: at a terminal by typing yes, elsewhere only by naming it in advance (--account). Said before the sign-in
  const interactive = options.terminal === true && options.isTty === true;
  if (press && preview && !interactive) {
    out(`Adding this PC needs a terminal: there it asks whether the account that signed in is yours. Run ${cli(options)} add in a terminal (over ssh, run ssh -t).\n`);
    return 1;
  }
  if (press && !interactive && mode.account === undefined) {
    out(`Not run in a terminal, so nobody here can confirm the account that signs in. Run ${cli(options)} add --account <your account id> (${cli(options)} status on a PC already in your account shows the id, and so does Manage account in Settings), or run ${cli(options)} add in a terminal.\n`);
    return 1;
  }
  // said before the sign-in, not after it: the QR code admits whoever reads it, so it goes to a terminal only
  // (under the fleet preview with --print too, and only once Enter was pressed there under the account's name)
  if (preview && byQr && (options.isTty !== true || options.terminal !== true)) {
    out(`Adding this PC needs a terminal: the QR code and the code to type are a key to this PC, so they are never written to a pipe, a file or a log. Run ${cli(options)} add in a terminal (over ssh, run ssh -t).\n`);
    return 1;
  }
  if (!preview && byQr && !mode.print && options.isTty !== true) {
    out("The QR code is a key to this PC. Run this in a terminal, or pass --print to write it anyway.\n");
    return 1;
  }
  if (byQr && takes !== null) {
    out(takes === "not-own"
      ? "The Ovis on this PC does not count this terminal as the PC itself, so it cannot take an Add pressed on your phone from here: a device of your account adds it by scanning a QR code.\n"
      : "The Ovis on this PC cannot take an Add pressed on your phone (its Step 2 is off, or it is older), so a device of your account adds it by scanning a QR code.\n");
  }
  await relayOn(options, api);
  const store = memoryAccountStore();
  const lock = memoryLock();
  const serviceFetch = options.serviceFetch ?? fetch;
  const offer = forced === undefined ? await offeredProviders(options.accountService, ["github"], { fetch: serviceFetch }) : null;
  const requester = { label: hostname(), os: accountOsOfPlatform(process.platform) };
  const startOptions = { service: options.accountService, store, lock, fetch: serviceFetch, now, wait, requester };
  const signIn = offer !== null && offer.page.length > 0 ? await startLinkPageSignIn(startOptions, offer.device[0] ?? "github") : await startDeviceSignIn({ ...startOptions, provider: forced ?? offer?.device[0] ?? "github" });
  out(signInSteps(signIn, { ...options, label: requester.label, expiresIn: remaining(Math.max(0, signIn.expiresAt - now())) }));
  await signIn.finish(signal);
  const service = new AccountService({ store, lock, fetch: serviceFetch, now });
  const session = await service.session();
  const signedIn = session?.account ?? null;
  const pending: { listing: Listing | null; kept: boolean } = { listing: null, kept: false };
  const unlisted = "This PC could not be listed in your account again just now; it is tried again until it is.\n";
  let ended = false;
  // the sign-in was only for this: it ends with it, and nothing of it stays on the PC. A listing a renewal took away goes back first
  const signOut = async (): Promise<void> => {
    if (ended) return;
    ended = true;
    if (pending.listing !== null && !await putListing(api, service, pending.listing)) out("This PC dropped out of your account's list; run link again to list it.\n");
    await service.signOut().catch(() => out("The sign-in could not be ended at the account service; it ends by itself when it runs out.\n"));
  };
  const kept = "This PC stays listed, but an earlier run listed it, so your other devices may no longer show it as new.\n";
  try {
    if (session === undefined || signedIn === null) throw new LocalError("The sign-in did not last. Run this again.");
    if (mode.account !== undefined && !pins(mode.account, signedIn)) {
      out(`Signed in to Ovis account ${shortAccount(signedIn)}, not the one --account names (${shortAccount(mode.account)}), so this PC was not listed in it. Run ${cli(options)} add again and sign in with that account.\n`);
      return 1;
    }
    // the account's own PCs and the ones it waits to add, read before anything is listed: named in the question, and
    // telling whether an earlier run listed this PC
    const lists = press ? await Promise.all([service.listUnconfirmedPcs(), service.listPcs()]) : null;
    if (lists !== null) {
      if (mode.account === undefined || preview) {
        const asked = step([...accountQuestion(options, session.provider, signedIn, lists[1]), "Is this your account? Type yes to add this PC to it: "]).join("\n");
        const line = await askLine(options, asked);
        if (line === null || line.normalize("NFKC").trim().toLowerCase() !== "yes") {
          out(`This PC was not listed in that account. Run ${cli(options)} add again and sign in with your own account.\n`);
          return 1;
        }
      } else out(`${STEP_INDENT}Ovis account ${shortAccount(signedIn)} (signed in with ${PROVIDER_NAMES[session.provider]}) is the one --account names.\n`);
    }
    if (preview && byQr) {
      // The account as the service's token answer names it: its id and the provider it signed in with (the service
      // keeps no login or email to name it by). It is named before this PC is listed in it or any QR code is shown,
      // and the QR code waits for Enter under that name
      const line = await askLine(options, `Signed in as Ovis account ${signedIn} (signed in with ${PROVIDER_NAMES[session.provider]}). Press Enter to show the QR code for this account's phone, or press Ctrl+C if that is not your account: `);
      if (line === null || line.normalize("NFKC").trim() !== "") {
        out(`The QR code was not shown, and this PC was not listed in that account. Run ${cli(options)} add again and sign in with your own account.\n`);
        return 1;
      }
    }
    const opened = press ? await openedListing(api) : undefined;
    const first = await listThisPc(api, service, now, pending, opened);
    if (pending.kept) out(kept);
    if (pending.listing !== null) out(unlisted);
    // a renewal's listing not put back yet goes back first: an account that does not list the PC gives it no pass
    if (pending.listing !== null && await putListing(api, service, pending.listing)) { pending.listing = null; await nameRelayAccount(api, service); }
    if (lists !== null) {
      // the listing an earlier run left: the account's devices offer Add for ten minutes from its own listing, and none
      // once the account lists the PC as its own (an Add pressed then)
      const at = Date.parse(lists[0].find((pc) => pc.server_id === first.serverId)?.added_at ?? "");
      return await addByPress(options, api, {
        signedIn, name: first.entry.label, listedAt: Number.isFinite(at) ? at : null,
        confirmed: lists[1].some((pc) => pc.server_id === first.serverId),
        named: () => nameRelayAccount(api, service),
        signOut,
        unlist: async () => {
          try { await service.deletePc(first.serverId); return "removed"; } catch (error) {
            if (!(error instanceof AccountServiceError && error.status === 403 && error.code === "own_sign_in_required")) return "failed";
          }
          try { return [...await service.listUnconfirmedPcs(), ...await service.listPcs()].some((pc) => pc.server_id === first.serverId) ? "kept" : "gone"; }
          catch { return "failed"; }
        },
      });
    }
    try { await relayOnline(options, api); } catch (error) {
      if (!(error instanceof LocalError)) throw error;
      throw new LocalError(`This PC stays listed in your account, but its Ovis relay is not online yet (${error.message}) Run this again once it is.`);
    }
    const name = first.entry.label;
    if (!mode.approve) {
      out(`${STEP_INDENT}${preview ? `This PC is listed in that account as ${name}.` : `Signed in. This PC is listed in your account as ${name}.`}\n`);
      return await addByQr(options, api, {
        signedIn, status, plain: mode.print || options.isTty !== true,
        unlist: () => { pending.listing = null; return service.deletePc(first.serverId).then(() => true, () => false); },
        name: () => nameRelayAccount(api, service),
        tend: async () => { if (pending.listing !== null && await putListing(api, service, pending.listing)) pending.listing = null; },
      });
    }
    let listedAt = now();
    let openedAt = listedAt;
    const stopAt = listedAt + WAITING_MS;
    // the window is asked for only while it would end by the time this run stops, so it never outlives the 30 minutes
    const mayOpen = () => now() <= stopAt - WINDOW_MS;
    let enrollingSaid = false;
    let added = false;
    let away = false;
    out([
      `${STEP_INDENT}Signed in. This PC is listed in your account as ${name}.`,
      "",
      "2/2  Approve the device that adds this PC",
      `On a device already signed in to this account (the Ovis app or ${appHost(options, options.app ?? "https://app.ovis.sh")}), choose Add on ${name}.`,
      "If it shows Join there instead, choose Join, then Ask to join or Type the number.",
      "Its request shows here to approve. Press Ctrl+C to stop.",
      "",
    ].join("\n"));
    // Read from here on, before anything is asked: a line typed ahead (the terminal kept those of the sign-in) comes
    // now, under no request, and answers none. Not sooner: a run in the background is stopped by its first read of
    // the terminal, and by now the PC is listed and the person was told what to do.
    const desk = asking({ lines: options.lines, ...options.terminal === undefined ? {} : { terminal: options.terminal }, ...options.discard === undefined ? {} : { discard: options.discard }, out, signal, now });
    const { say } = desk;
    const elsewhere = async (account: string): Promise<number> => {
      pending.listing = null;
      const unlistedThere = await service.deletePc(first.serverId).then(() => true, () => false);
      await api("POST", "/api/account/relay-account", { body: { account } }).catch(() => undefined);
      say(`This PC joined another Ovis account (${shortAccount(account)}), not the one you signed in to (${shortAccount(signedIn)}). ${unlistedThere ? "It was taken off the list of the account you signed in to." : "It could not be taken off the list of the account you signed in to; remove it there."} If that was not you, open Settings → PCs & devices on this PC and choose Revoke all.\n`);
      return 1;
    };
    let lastListed = false;
    const lastLooks = () => mayOpen() && now() >= stopAt - WINDOW_MS - LAST_MS;
    const asked = new Set<string>();
    for (;;) {
      try {
        if (away && !added && !mayOpen()) {
          let back: { account: string | null } | null = null;
          try { back = await status(); } catch (error) {
            if (!(error instanceof AwayError)) throw error;
          }
          if (back === null || back.account === null) {
            // a server that restarted has no window, and this run may not open one that would outlive it
            say("The Ovis on this PC stopped answering, too close to this run's 30 minutes to open its approval window again. Run this again once it is back.\n");
            return 1;
          }
          added = back.account === signedIn;
          if (!added) return await elsewhere(back.account);
        }
        desk.look();
        if (away) {
          if (!added) await api("POST", "/api/relay/link", { headers: { "x-ovis-local-only": "1" } });
          else await status();
          openedAt = now();
          away = false;
          say("The Ovis on this PC answers again.\n");
        }
        // Three digits approve a request only while no other waiting one ends in them: one may have come since the
        // last look, so the list is read once more before such an approval is sent
        if (desk.byThree) desk.beside((await api<{ pairings: WaitingDevice[] }>("GET", "/api/relay/pairings")).pairings);
        const answer = desk.answer();
        if (answer !== null) {
          const { id, label, decision } = answer;
          try {
            await api("POST", "/api/relay/pairing", { body: { id, decision } });
            out(decision === "approve" ? "Approved.\n" : "Declined.\n");
          } catch (error) {
            if (error instanceof AwayError) {
              // whether it was taken is not known: the request is asked about again while it still waits, never answered by itself
              asked.delete(id);
              // nor by a line typed meanwhile, whichever request is asked about next
              desk.lost();
              out(`Your answer may not have reached the Ovis on this PC. ${label} is asked about again if it is still waiting.\n`);
            }
            if (!(error instanceof LocalError)) throw error;
            out(`${label} is no longer waiting.\n`);
          }
        }
        const { pairings } = await api<{ pairings: WaitingDevice[] }>("GET", "/api/relay/pairings");
        const shown = desk.open;
        if (shown !== null && !pairings.some((pairing) => pairing.id === shown.id)) desk.gone();
        // another request that ends in the same three digits waits beside the one asked about: that one asks for all six
        desk.beside(pairings);
        const next = desk.open === null ? pairings.find((pairing) => !asked.has(pairing.id)) : undefined;
        if (next !== undefined) {
          asked.add(next.id);
          desk.ask(next, pairings);
        }
        const joined = await status();
        if (joined.account !== null && joined.account !== signedIn) return await elsewhere(joined.account);
        if (joined.account !== null && joined.enrolling !== true) {
          say(`This PC is in your account (${shortAccount(joined.account)}): every device of your account can use it.\n${loginClosing(options)}`);
          return 0;
        }
        added = joined.account !== null;
        if (added && !enrollingSaid) {
          enrollingSaid = true;
          say("Added. Bringing in your account's other devices…\n");
        }
        // a listing a renewal took away goes back, also once this PC is in the account: unlisted, it gets no relay pass
        if (pending.listing !== null && now() < stopAt && await putListing(api, service, pending.listing)) pending.listing = null;
        if (!added && now() < stopAt) {
          const last = lastLooks();
          let opened = false;
          if ((now() - listedAt >= RELIST_MS || (last && !lastListed)) && mayOpen()) {
            // a renewal that failed after its DELETE went out keeps waiting: the listing is put back above, as after a failed PUT.
            // None in the last ten minutes: it would show the PC as new for ten more, past the window's end
            const keptBefore = pending.kept;
            try { await listThisPc(api, service, now, pending); } catch (error) {
              if (pending.listing === null) throw error;
            }
            if (pending.kept && !keptBefore) say(kept);
            if (pending.listing !== null) say(unlisted);
            listedAt = now();
            openedAt = listedAt;
            opened = true;
            if (last) lastListed = true;
          }
          // every one of the last looks asks too, so the last window ends with the run, not up to 30 seconds before it,
          // whichever of them turns out to be the last in time
          if (!opened && mayOpen() && (now() - openedAt >= REOPEN_MS || last)) {
            await api("POST", "/api/relay/link", { headers: { "x-ovis-local-only": "1" } });
            openedAt = now();
          }
        }
      } catch (error) {
        if (signal.aborted) { say("Stopped. Run this again to keep waiting.\n"); return 1; }
        if (!(error instanceof AwayError)) throw error;
        if (!away) {
          away = true;
          say("The Ovis on this PC is not answering (is it restarting?). Waiting for it…\n");
        }
      }
      if (now() >= stopAt) {
        say(added
          ? "Stopped waiting after 30 minutes: this PC is in your account, but its other devices are not in yet. Open the Ovis app on the phone that added it, then run this again.\n"
          : "Stopped waiting after 30 minutes. Run this again to keep waiting.\n");
        return 1;
      }
      desk.show();
      const answered = desk.answered;
      if (!away && answered) continue;
      try {
        if (desk.open === null || answered) await wait(POLL_MS, signal);
        else {
          const early = new AbortController();
          const pause = wait(POLL_MS, AbortSignal.any([signal, early.signal]));
          const first = await Promise.race([pause.then(() => "waited" as const), desk.arrived().then(() => "typed" as const)]);
          if (first === "typed") { pause.catch(() => undefined); early.abort(); }
          signal.throwIfAborted();
        }
      } catch (error) {
        if (signal.aborted) { say("Stopped. Run this again to keep waiting.\n"); return 1; }
        throw error;
      }
    }
  } finally {
    await signOut();
  }
}

/**
 * Step 1 of `ovis login`, laid out as `codex login` is: on a desktop the sign-in page opens by itself, with the code
 * filled in where the service gives one, and the address stays on screen for another device; anywhere else (SSH,
 * --no-browser, no desktop) the address and the code to type are the screen, with a QR code of the filled-in page.
 */
function signInSteps(
  signIn: { readonly provider: string; readonly verificationUri: string; readonly verificationUriComplete: string | null; readonly userCode: string },
  options: LinkOptions & { readonly label: string; readonly expiresIn: string },
): string {
  const page = signIn.verificationUriComplete ?? signIn.verificationUri;
  // a test copy of the service may ask for another sign-in there
  const there = signIn.provider !== "ovis" ? `Sign in with ${signIn.provider === "github" ? "GitHub" : "Google"} there.`
    : options.accountService === DEFAULT_ACCOUNT_SERVICE ? "Then continue with GitHub or Google there." : "Then sign in there.";
  const opened = options.openBrowser?.(page) === true;
  // the QR code keeps the left edge: a scanner needs its quiet zone, not an indent
  const body = opened
    ? step([
      "Opening your browser at:",
      `  ${page}`,
      `Check that the page shows the code ${signIn.userCode}, then continue there.`,
      `No browser here? Open ${signIn.verificationUri} on any device and enter that code.`,
      "",
      `Waiting for the sign-in… (expires in ${options.expiresIn}, Ctrl+C to cancel)`,
    ])
    : [
      ...step([`1. On any device, open: ${signIn.verificationUri}`, `2. Enter this code: ${signIn.userCode}   (expires in ${options.expiresIn})`]),
      ...signIn.verificationUriComplete === null ? [] : [...step(["Or scan this to open the page with the code filled in:"]), qr(signIn.verificationUriComplete).replace(/\n+$/, "")],
      ...step([there, "", `Enter the code only if you started ${cli(options)} login yourself.`, "Waiting for the sign-in… (Ctrl+C to cancel)"]),
    ];
  return ["", `Add this PC (${options.label}) to your Ovis account`, "", "1/2  Sign in", ...body, ""].join("\n");
}

const ACCOUNT_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/** The value of `name` in `args` (`--account <id>` or `--account=<id>`): "" when it has none, undefined without the flag. */
function flagValue(args: readonly string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === name) return args[index + 1] ?? "";
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

export async function link(args: readonly string[], options: LinkOptions): Promise<number> {
  let host: string;
  try { host = new URL(options.origin).host; } catch { host = ""; }
  if (!isLoopbackHost(host)) {
    options.out(`The server at ${options.origin} is not on a loopback address. Run link only on the PC itself, with Ovis listening on 127.0.0.1 (HOST unset).\n`);
    return 1;
  }
  const provider = DEVICE_PROVIDERS.find((name) => args.includes(`--${name}`));
  const api = localApi(options);
  try {
    const pinned = flagValue(args, "--account");
    if (pinned !== undefined && !ACCOUNT_SHAPE.test(pinned)) {
      options.out(`--account takes your Ovis account's id, or its start as ${cli(options)} status shows it.\n`);
      return 1;
    }
    return args.includes("--code") ? await linkWithCode(options, api)
      : await linkToAccount(options, api, provider, { approve: args.includes("--approve"), print: args.includes("--print"), qr: args.includes("--qr") || args.includes("--print"), ...pinned === undefined ? {} : { account: pinned } });
  } catch (error) {
    if (options.signal.aborted) { options.out("Stopped.\n"); return 1; }
    // the account's list refused this PC for want of room (409 directory_full): its code alone says nothing to a person
    const full = error instanceof AccountServiceError && error.code === "directory_full";
    // 409 pc_left: this PC left that account with ovis logout, and its own proof did not come with the listing
    const left = error instanceof AccountServiceError && error.code === "pc_left";
    options.out(`Could not link this PC: ${full ? `Your account holds as many PCs as it can. Remove one in the Ovis app, then run ${cli(options)} add again.`
      : left ? `This PC left that account (${cli(options)} logout), and the Ovis running on it did not prove it is this PC, which listing it again takes. Update Ovis on this PC (Settings → Updates), then run ${cli(options)} login again.`
      : error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
