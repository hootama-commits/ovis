import { matchesDirectoryTarget, type MyPc } from "../account/myPcs.ts";
import { keepFinding, keptOpenFailure } from "./keptPcFacts.ts";
import { serverScopePath } from "../shellMode.ts";
import type { RelayDevice } from "./device.ts";
import type { RelayShellState } from "./shellState.ts";
import type { RelayTransport } from "./transport.ts";
import { PC_LIST_URL, firstTabVisit, markTabVisited, issueLaunch, setShellRoute, shellRoute } from "./shellRoute.ts";
import { CHECK_GAP_MS, directoryRelayHint } from "./pcSweep.ts";
import type { ProbeTarget } from "./pcStatus.ts";
import { accountLaunchOff } from "./pcOpenability.ts";
import { ACCOUNT_READ_WAIT_MS } from "./pcHub.ts";
import { accountOpenablePcs, lastFirst, openablePcs, pcOpenability } from "./pcPick.ts";
import { PAGE_LEAVING_EVENT } from "../paneLifetime.ts";
import type { LaunchTarget, ShellPorts } from "./shellPorts.ts";

/**
 * The account PC whose join card a launch put up, waiting for the person's press: kept in this tab until that press opens
 * the PC (enterApp) or a Cancel ends it, so a reload of the card asks again rather than opening the PC by the account's
 * own way in (security-triage condition 3: nothing this device did not choose opens without a press).
 */
export function keepLaunchJoin(serverId: string | null): boolean {
  try { setShellRoute({ join: serverId ?? undefined }); return true; } catch { return false; }
}
export function launchJoinFor(serverId: string): boolean { return shellRoute().join === serverId; }

/**
 * A launch whose saved PC turned out off on its own page goes on at the front page with the account's PCs, as it would
 * have had the check said so in time: the return command belongs to the following history entry.
 */
export function keepLaunchTried(tried: readonly string[]): void { setShellRoute({ tried }); }
export function launchTried(): readonly string[] { return shellRoute().tried ?? []; }

/** How many saved PCs a launch asks, and how long it waits for one to answer before it opens none (My PCs lists them). */
const LAUNCH_PCS = 4;
const LAUNCH_WAIT_MS = 4_000;

/**
 * The saved PCs a launch may open, in the order it prefers them: the one opened last while it is still saved, then the
 * others. Only the first front page of this tab's session opens one (`opens`: it came with no fragment), whatever it
 * shows: Back from a PC, a Cancel on its page, or a reload lands on the front page and stays there. `signedIn`: the page
 * a sign-in returned to, which opens one once its sign-in is read, as the launch it continues would have. `resumed`:
 * the front page the PC a launch opened sent back because it was off, which goes on with the PCs not tried yet.
 */
function launchOrder(devices: readonly RelayDevice[], opens: boolean, last: string | null, signedIn = false, resumed = false): RelayDevice[] | null {
  try {
    const first = firstTabVisit();
    markTabVisited();
    if (!(opens && (first || signedIn || resumed))) return null;
    const tried = resumed ? launchTried() : [];
    if (!resumed) keepLaunchTried([]);
    // the PC opened last here was opened on this device; any other is one a person paired by hand here (openablePcs)
    return lastFirst(openablePcs(devices).filter((device) => !tried.includes(device.server_id)), last).slice(0, LAUNCH_PCS);
  } catch { return null; }
}

/**
 * The account's PCs a launch with no saved PC to open may go to, to ask to join one on its own page (approved on that PC
 * or a device already in): those this device has no pairing for, that have a way to join and were seen lately, the one
 * opened last first, then the one seen most recently. The launch asks the first its check does not find off.
 * It tries the account-key routes before looking for a PC to ask to join.
 */
export function accountLaunchPcs(pcs: readonly MyPc[], last: string | null = null): (MyPc & { readonly join: NonNullable<MyPc["join"]> })[] {
  const open = pcs.filter((pc): pc is MyPc & { readonly join: NonNullable<MyPc["join"]> } => !pc.paired && pc.join !== undefined && !accountLaunchOff(pc));
  const seen = (pc: MyPc): number => pc.last_seen_at === null ? 0 : Date.parse(pc.last_seen_at);
  return [...open].sort((a, b) => Number(b.server_id === last) - Number(a.server_id === last) || seen(b) - seen(a));
}

/**
 * The shell's front page and its launch: what the first front page of a launch opens, the checks it asks of the PCs
 * it may open, Check again, and the move to another PC when the page's own goes away. Over the shell's ports
 * (ShellPorts): the shell keeps every value these read and write.
 */
export function createShellFront(p: ShellPorts) {
  // the mount's callbacks, called as plain functions, as the shell calls them: never with the ports as their receiver
  const { navigate, replace } = p;
  const showFront = async (): Promise<void> => {
    const before = p.shown;
    const [devices] = await Promise.all([p.store.list(), p.lastRead]);
    if (p.shown !== before) return;
    if (devices.length > 0 || p.account.state?.kind === "signed-in") p.keepSaved();
    // the app opens on a PC: the first front page of a launch goes straight into the PC this device opened last, by its
    // saved pairing (a page scoped to it connects with the key it holds; nothing is paired here), or, when that one does
    // not answer, the first other saved PC that does. None answering: the front page says no PC is online
    // nothing moved since the entry was read (a link, Back, a sheet's route): the page stays where it was taken
    // one launch a page: a sign-in that lands after a launch found no PC answering asks none of them again
    const order = p.left || p.launched || p.launchStays() || p.entries !== 0 ? null : launchOrder(devices, p.launching, p.lastPc, p.signedInNow, p.launchResumed);
    // a launch with no saved PC answering goes on to the account's PCs this device is not in yet, once they are read
    // and so does a sign-in that finished on this page after the launch, which read no account yet. A later front page
    // of the tab opens nothing by any key: launchOrder's first visit is the one gate for every way in
    if (order !== null || (p.signedInNow && !p.accountTried && !p.left && !p.launchStays() && p.entries === 0)) p.accountLaunch = true;
    if (order !== null && order.length > 0) {
      p.launched = true;
      p.launchSaved = order.map(pc => pc.server_id);
      const loaded = p.entries, asking: RelayShellState = { kind: "connecting", name: order[0]?.name ?? null };
      const initialExtras = new Map(p.accountProbeTargets().map((target) => [target.server_id, target]));
      const hadHintBefore = new Set(order
        .filter((device) => directoryRelayHint(device.relay, device.relays, initialExtras.get(device.server_id)?.relay) !== undefined)
        .map((device) => device.server_id));
      p.show(asking);
      const pc = await reachable(order.map((device): LaunchTarget => ({ server_id: device.server_id, target: device, source: "saved" })));
      // a Cancel or a link meanwhile owns the page
      if (p.entries !== loaded || p.shown !== asking) { p.accountLaunch = false; p.launchOfflineSaved = []; return; }
      // an address taken meanwhile (the dashboard's, Back) wins over the launch: the front page draws it
      if (pc !== null && !p.launchStays()) { p.syncRelayHints(devices); await leaveFor(pc); }
      p.noneOnline = pc === null || keptOpenFailure(pc) !== undefined;
      // Remember saved PCs that lacked a regional hint when launch probed them so once the directory arrives with a
      // newly eligible hint, cold launch reconsiders them before finalizing "No PC online".
      if (pc === null && p.account.enabled) {
        p.launchOfflineSaved = order.filter((device) => !hadHintBefore.has(device.server_id));
      }
    } else if (order !== null && p.launchResumed) p.noneOnline = true;
    if (p.left) return;
    p.launched = p.launched || order !== null;
    if (p.accountLaunch && (p.launchStays() || p.entries !== 0)) { p.accountLaunch = false; p.launchOfflineSaved = []; }
    if (p.accountLaunch) {
      const view = p.account.state;
      // the stored sign-in is not read yet, or its directory: the launch waits on its card until they are (#16: a slow read
      // never falls back to My PCs), and its Cancel ends it
      const unread = p.account.enabled && (!p.accountRead || view?.kind === "signing-in" || (view?.kind === "signed-in" && view.pcs === null && view.error === null));
      if (unread && p.launchCard === null) {
        p.launchCard = { kind: "connecting", name: null };
        p.show(p.launchCard);
        return;
      }
      if (unread && p.shown === p.launchCard) return;
      // only a signed-in read is the launch's one try: a signed-out one leaves it to a sign-in made on this page
      if (view?.kind === "signed-in") p.accountTried = true;
      // signed in and the directory not read yet: the launch waits for it on its card (accountChanged draws this again)
      p.accountLaunch = false; p.launchCard = null;
      // Reconsider any saved PCs that cold launch found offline before the directory arrived with a new regional hint.
      const pendingSaved = p.launchOfflineSaved;
      p.launchOfflineSaved = [];
      if (pendingSaved.length > 0 && view?.kind === "signed-in") {
        const extrasById = new Map(p.accountProbeTargets().map((target) => [target.server_id, target]));
        const liveById = new Map(devices.map((device) => [device.server_id, device]));
        const reconciled = p.sweep.status;
        const hintedSaved = pendingSaved
          .map((device) => liveById.get(device.server_id))
          .filter((device): device is RelayDevice =>
            device !== undefined
            && !reconciled.has(device.server_id)
            && directoryRelayHint(device.relay, device.relays, extrasById.get(device.server_id)?.relay) !== undefined);
        if (hintedSaved.length > 0) {
          const loaded = p.entries, asking: RelayShellState = { kind: "connecting", name: hintedSaved[0]?.name ?? null };
          p.show(asking);
          const foundSaved = await reachable(hintedSaved.map((device): LaunchTarget => ({ server_id: device.server_id, target: device, source: "saved" })));
          if (p.entries !== loaded || p.shown !== asking) return;
          if (foundSaved !== null && !p.launchStays()) { p.syncRelayHints(devices); await leaveFor(foundSaved); return; }
        }
      }
      // an account PC this device may open by itself (accountOpenablePcs) goes as a saved one does, on its own page
      const opensOwner = p.account.signedInAs?.account ?? null;
      const opens = opensOwner === null ? [] : lastFirst(accountTargets(devices, p.launchResumed ? launchTried() : []), p.lastPc).slice(0, LAUNCH_PCS)
        .map((target): LaunchTarget => ({ server_id: target.server_id, target, source: "directory", owner: opensOwner, openable: true }));
      if (opens.length > 0) {
        const loaded = p.entries, asking: RelayShellState = { kind: "connecting", name: opens[0]?.target.name ?? null };
        p.show(asking);
        const found = await reachable(opens);
        if (p.entries !== loaded || p.shown !== asking) return;
        const chosen = found === null ? undefined : opens.find((item) => item.server_id === found);
        if (chosen !== undefined && directoryRowEligible(chosen) && !p.launchStays()) { await leaveFor(chosen.server_id); return; }
        if (found === null && p.account.signedInAs?.account === opensOwner) p.noneOnline = true;
      }
      // a PC this launch's own check just found off is no join card's either, whatever the account's last read of it says
      const launchStatuses = p.sweep.status;
      const foundOff = (serverId: string): boolean => {
        const now = launchStatuses.get(serverId), found = now?.kind === "checking" ? now.previous : now;
        return found?.kind === "offline" && found.reason === "pc";
      };
      const joinOwner = p.account.signedInAs?.account ?? null;
      const order = view?.kind === "signed-in" && joinOwner !== null ? accountLaunchPcs((view.pcs ?? []).filter((row) => !foundOff(row.server_id)), p.lastPc).slice(0, LAUNCH_PCS) : [];
      let pc: MyPc | null = null, moved = false;
      if (order.length > 0 && joinOwner !== null) {
        // #16: only one that is on is asked; with none on, the front page says to turn one on
        const loaded = p.entries, asking: RelayShellState = { kind: "connecting", name: order[0]?.name ?? null };
        p.show(asking);
        const joinTargets = order.map((row): LaunchTarget => ({
          server_id: row.server_id,
          target: { server_id: row.server_id, server_public_key: row.join.server_public_key, relay: row.join.relay, name: row.name },
          source: "directory",
          owner: joinOwner,
        }));
        const on = await reachable(joinTargets);
        if (p.entries !== loaded || p.shown !== asking || p.left) return;
        // an address taken meanwhile (a fragment, Back) wins over the launch, as for the probes above: no join, the front page
        const picked = on === null ? undefined : joinTargets.find((item) => item.server_id === on);
        moved = p.launchStays() || p.account.signedInAs?.account !== joinOwner;
        if (!moved && picked !== undefined && directoryRowEligible(picked)) {
          const freshPcs = p.account.state?.kind === "signed-in" ? p.account.state.pcs ?? [] : [];
          pc = freshPcs.find((row) => row.server_id === picked.server_id && !row.paired && row.join !== undefined) ?? null;
        }
      }
      // its join, asked at once (#16: the PC pops its approval by itself), on the PC's own page: never the PC's bare page,
      // which opens a PC the account lets this device into by itself (security-triage condition 3)
      if (pc !== null && await p.joinAtOnce(pc, true)) return;
      // signed in with nothing saved here and none of the account's PCs to ask: one line says to turn a PC on (#16)
      if (view?.kind === "signed-in" && !moved) { p.waitingPc = true; p.waitingPcName = order[0]?.name ?? (view.pcs ?? []).find((row) => !row.paired)?.name ?? null; }
    }
    // the line to turn a PC on stays while it holds: signed in, nothing saved here, and the account lists PCs not on yet
    const view = p.account.state;
    p.waitingPc = p.waitingPc && devices.length === 0 && view?.kind === "signed-in" && (view.pcs ?? []).some((row) => !row.paired);
    p.syncRelayHints(devices);
    if (window.location.pathname === "/" && !window.location.hash && (devices.length > 0 || view?.kind === "signed-in")) {
      window.history.replaceState(window.history.state, "", PC_LIST_URL);
    }
    p.show({ ...(devices.length ? { kind: "list", devices } : { kind: "empty", ...(p.waitingPc ? { waitPc: true as const, ...(p.waitingPcName === null ? {} : { offPc: p.waitingPcName }) } : {}) }), account: p.account.state, ...(p.noneOnline ? { noneOnline: true as const } : {}) });
    const targets = [...devices, ...p.accountProbeTargets()];
    if (targets.length > 0) {
      if (!p.checked) {
        p.checked = true;
        const statuses = p.sweep.status;
        if (targets.some((pc) => !statuses.has(pc.server_id))) void p.sweep.check();
        else p.sweep.arm();
      } else if (globalThis.document?.visibilityState !== "hidden") {
        void p.sweep.checkIfDue();
      }
    }
  };
  /** Current eligible directory probe target for `item` under `item.owner`, if still listed with a verified route. */
  const currentDirectoryTarget = (item: Extract<LaunchTarget, { source: "directory" }>): ProbeTarget | undefined => {
    const view = p.account.state;
    if (p.account.signedInAs?.account !== item.owner || view?.kind !== "signed-in") return undefined;
    const row = view.pcs?.find((pc) => pc.server_id === item.server_id && !pc.paired && pc.join !== undefined);
    if (row?.join === undefined) return undefined;
    // still opens by the account key, by the one rule (pcOpenability); a PC saved here never became such a candidate
    // (accountTargets left it out), so no saved rows are asked about again
    if (item.openable && !pcOpenability(row, { keyed: p.account.openKey !== null }).open) return undefined;
    const candidate: ProbeTarget = { server_id: row.server_id, server_public_key: row.join.server_public_key, relay: row.join.relay, name: row.name };
    return p.account.directory.some((pc) => matchesDirectoryTarget(pc, candidate)) ? candidate : undefined;
  };
  /** Whether a launch/failover candidate is still owned by the signed-in account with the exact key and relay of `item.target`. */
  const directoryTargetLive = (item: LaunchTarget): boolean =>
    item.source !== "directory"
    || (p.account.signedInAs?.account === item.owner
      && p.account.state?.kind === "signed-in"
      && p.account.directory.some((pc) => matchesDirectoryTarget(pc, item.target)));
  /** Whether a launch/failover candidate is still eligible under `item.owner` (allowing a mid-flight directory relay move). */
  const directoryRowEligible = (item: LaunchTarget): boolean =>
    item.source !== "directory" || currentDirectoryTarget(item) !== undefined;
  const automaticTarget = (item: LaunchTarget): boolean => keptOpenFailure(item.server_id) === undefined;
  /**
   * A launch needs this check's answer to open a PC. A manual retry or a sheet asking to join, not opening
   * a session, can still try an inconclusive route. A definitive Off skips the PC in all three cases.
   */
  const reachable = async (asked: readonly LaunchTarget[], pressed = false): Promise<string | null> => {
    // a PC whose open a page of this browser saw fail (its check answers, its herdr does not) is none a launch lands on by
    // itself: what is kept (keptPcFacts) may hold a PC back here, and never picks one, admits one or names a key. A person's
    // Check again holds nothing back: the PC they ask for is checked, and opened if it answers
    const order = pressed ? asked : asked.filter(automaticTarget);
    const checks = checksOf(order, pressed ? "front" : "launch");
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One deadline for the group; a slower first choice does not hide later checks that already settled.
    const late = new Promise<"pending">((resolve) => { timer = setTimeout(() => resolve("pending"), LAUNCH_WAIT_MS); });
    let found: string | null = null;
    for (const [index, check] of checks.entries()) {
      const result = await Promise.race([check, late]);
      const item = order[index];
      if (item === undefined || !directoryRowEligible(item) || (!pressed && !automaticTarget(item))) continue;
      if (!result || (result !== "pending" && result.kind === "offline" && result.reason === "pc")) continue;
      if ((result !== "pending" && result.kind === "answered") || pressed || (item.source === "directory" && !item.openable)) {
        found = item.server_id;
        break;
      }
    }
    clearTimeout(timer);
    return found;
  };
  /**
   * Check each target in the requested queue and return its fresh finding, not a previous answer restored
   * for display after a refusal. A skipped or superseded probe supplies no evidence for opening a PC.
   */
  const checksOf = (order: readonly LaunchTarget[], where: "front" | "back" | "launch") => order.map((item) => {
    const extra = item.source === "directory"
      ? { owner: item.owner, stillListed: () => directoryTargetLive(item), replacement: () => currentDirectoryTarget(item) }
      : undefined;
    return p.sweep.checkOne(item.server_id, where, item.target, extra);
  });
  /** The first of `order` whose check finds it on (it answered), in that order; null when none did. */
  const answering = async (order: readonly LaunchTarget[], where: "front" | "back" = "back"): Promise<string | null> => {
    for (const [index, check] of checksOf(order, where).entries()) {
      if ((await check)?.kind === "answered") {
        const item = order[index];
        if (item === undefined || !directoryRowEligible(item)) continue;
        return item.server_id;
      }
    }
    return null;
  };
  /**
   * The account's PCs, as last read, that this device may open by itself (accountOpenablePcs) and is not told to `skip`.
   * Signed out, or the directory not read: none.
   */
  const accountTargets = (devices: readonly RelayDevice[], skip: readonly string[]): ProbeTarget[] => {
    const view = p.account.state, signIn = p.account.signedInAs;
    if (view?.kind !== "signed-in" || view.pcs === null || signIn === undefined || p.account.openKey === null) return [];
    // Finished pairings already have a launch route. An unfinished pairing does not hide a verified account route.
    return accountOpenablePcs(view.pcs)
      .filter((pc) => !skip.includes(pc.server_id) && !devices.some((device) => device.server_id === pc.server_id && device.device_id !== null));
  };
  /** Every PC a launch may open, saved ones and the account's, the one opened last first. */
  const candidates = (devices: readonly RelayDevice[]): LaunchTarget[] => {
    const owner = p.account.signedInAs?.account ?? null;
    return lastFirst([
      ...openablePcs(devices).map((device): LaunchTarget => ({ server_id: device.server_id, target: device, source: "saved" })),
      ...(owner === null ? [] : accountTargets(devices, []).map((target): LaunchTarget => ({ server_id: target.server_id, target, source: "directory", owner, openable: true }))),
    ], p.lastPc);
  };
  // a PC of the account with no saved pairing opens on its own page through the account key (the page's load, below)
  const leaveFor = async (serverId: string, pressed = false): Promise<void> => {
    const loaded = p.entries, screen = p.shown;
    if (!await issueLaunch(p.decisions, { launchedPc: serverId }, () => p.entries === loaded && p.shown === screen && !p.left && !p.launchStays() && (pressed || keptOpenFailure(serverId) === undefined))) return;
    p.left = true; navigate(serverScopePath(serverId));
  };
  /** Check again on the front page: repeat the launch's pick, or retry just the failed open the person chose. */
  const findPc = async (picked?: string): Promise<void> => {
    if (p.left || !p.frontUp()) return;
    const loaded = p.entries, address = window.location.href;
    if (picked === undefined) keepLaunchTried([]);
    // The row already has a route. Queue its press in this turn, not after an IndexedDB read
    // during which another tab could take the next seat. Re-read the pairings before opening it.
    let devices = picked !== undefined && (p.shown?.kind === "list" || p.shown?.kind === "empty")
      ? (p.shown.kind === "list" ? p.shown.devices : []) : await p.store.list();
    if (p.entries !== loaded || p.left || !p.frontUp() || window.location.href !== address) return;
    const eligible = candidates(devices);
    const order = picked === undefined ? eligible.slice(0, LAUNCH_PCS) : eligible.filter(pc => pc.server_id === picked);
    if (order.length === 0) { if (picked !== undefined) await p.sweep.checkOne(picked, "front", { devices }); return; }
    const asking: RelayShellState = { kind: "connecting", name: order[0]?.target.name ?? null };
    p.show(asking);
    // a navigation in this document while the checks run (another fragment, Back) is the person's: no PC is left for then
    let moved = false;
    const move = (): void => { moved = true; };
    window.addEventListener("hashchange", move);
    window.addEventListener("popstate", move);
    let pc: string | null;
    try {
      pc = picked === undefined ? await reachable(order, true) : await answering(order, "front");
      if (picked !== undefined && pc !== null) {
        devices = await p.store.list();
        if (!candidates(devices).some(item => item.server_id === picked && item.source === order[0]?.source
          && item.target.server_public_key === order[0].target.server_public_key)) pc = null;
      }
    }
    finally { window.removeEventListener("hashchange", move); window.removeEventListener("popstate", move); }
    // a Cancel meanwhile owns the page
    if (p.entries !== loaded || p.shown !== asking) return;
    const chosen = pc === null ? undefined : order.find((item) => item.server_id === pc);
    if (chosen !== undefined && directoryRowEligible(chosen) && !moved) {
      p.syncRelayHints(devices);
      if (picked === undefined) { await leaveFor(chosen.server_id, true); return; }
      // Another tab recovering clears the displayed failure, not this tab's explicit choice.
      if (launchJoinFor(picked)) keepLaunchJoin(null);
      p.left = true; navigate(serverScopePath(picked)); return;
    }
    await showFront();
  };
  /**
   * The PC this page is open on went away (its transport's onPcAway): the page moves to another saved PC that answers,
   * without asking, as the person switching PCs in the sidebar would, at most once a sweep's gap. None answering, or this
   * PC back meanwhile, it stays and keeps reconnecting. Nothing typed is sent: the page leaves the way the app replaces a
   * page (PAGE_LEAVING_EVENT), which keeps what it held in memory alone for this PC's page, never for the next PC.
   */
  const moveAway = async (from: RelayTransport): Promise<void> => {
    if (p.app === null || p.transport !== from || p.last === null || p.left) return;
    // the relay has nobody for this page's PC: what every list of this browser says of it now (keptPcFacts), over an answer
    // kept while it was open, wherever this page goes next
    keepFinding(p.last.offer.server_id, { kind: "offline", reason: "pc", at: Date.now() }, null);
    if (document.visibilityState === "hidden") return;
    if (Date.now() - p.awayCheckAt < CHECK_GAP_MS) return;
    p.awayCheckAt = Date.now();
    const here = p.last.offer.server_id;
    // the account's PCs as they are now: this page's own read of them may be old, or was never made. Waited for no longer
    // than a read may take (fixed wait: see ACCOUNT_READ_WAIT_MS): a hung read moves on with what was read before
    if (p.account.enabled) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, ACCOUNT_READ_WAIT_MS); });
      try { await Promise.race([p.account.reread(), late]); }
      finally { clearTimeout(timer); }
    }
    const devices = await p.store.list();
    // never to a PC whose open a page of this browser saw fail, though its check answers: none left, the page stays
    const pc = await answering(candidates(devices).filter((target) => target.server_id !== here && keptOpenFailure(target.server_id) === undefined).slice(0, LAUNCH_PCS));
    if (pc === null || p.app === null || p.transport !== from || from.route !== undefined || p.left) return;
    if (!await issueLaunch(p.decisions, { launchedPc: pc }, () => p.app !== null && p.transport === from && from.route === undefined && !p.left)) return;
    p.syncRelayHints(devices);
    p.left = true;
    keepLaunchTried([here]);
    window.dispatchEvent(new Event(PAGE_LEAVING_EVENT));
    replace(serverScopePath(pc));
  };
  return { showFront, automaticTarget, reachable, candidates, findPc, moveAway };
}
