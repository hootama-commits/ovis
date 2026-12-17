import { capturePiDeliveryAnchorRetrying, type PiDeliveryAnchor } from "../agents/pi/pi-delivery.ts";
import { piTranscriptPath, piUnwrittenHeaderId, type PiTranscriptOptions } from "../agents/pi/pi.ts";
import { sessionBinding } from "../../../packages/protocol/live-session.ts";
import type { HerdrPane } from "../../../packages/protocol/protocol.ts";
import type { AgentInfo, AgentSessionInfo } from "../../../packages/protocol/runtime-api.ts";
import { HerdrError } from "../herdr/client.ts";
import { followReports, holdMoves, releaseMoves, reportClock, tellReport, type Flight, type ReportRead } from "../herdr/report-clock.ts";
import { samePendingIdentity, type PendingIdentity, type PiTarget } from "../panes/pending-input.ts";

type Pin = NonNullable<PendingIdentity["piSession"]>;
/** One confirmed lookup of a pane: what piTranscriptPath found, the target it confirmed, and when it was asked (report-clock.ts). */
type Look = { readonly found: Awaited<ReturnType<typeof piTranscriptPath>>; readonly seen: PiTarget | undefined; readonly paneId: string; readonly since: number;
  /** the moves herdr made since `since`, for the pin this lookup's send may make (report-clock.ts holdMoves) */
  readonly moves: Flight };

const piChanged = () => new HerdrError("pending_target_changed", "Pi changed conversations. Review the message before sending it again.");

/** herdr's own report of the pinned file: its Pi path report of the file the extension named, as Pi wrote it. */
const namesPin = (report: AgentSessionInfo, named: string): boolean =>
  report.agent === "pi" && report.source === "herdr:pi" && report.kind === "path" && report.value === named;

type Evidence = { readonly named: string; seenAt?: number; missedAt?: number };
/**
 * herdr's report as evidence for a Pi pin: the one rule every read of herdr's record goes through, each read once
 * (report-clock.ts). A read names the pinned file, names nothing, or names something else. It holds the target when it
 * names something else, names nothing and was asked after the earliest read that named the file was answered (`seenAt`),
 * or names the file and a read that named nothing was asked after this one was answered (`missedAt`). Reads come in the
 * order herdr answered them, but two logs merged when herdr moves a pane do not, and the rule gives the same answer in any
 * order. A miss asked before a sighting was answered is never judged against it, so a report that appears is no loss.
 */
function judge(evidence: Evidence, { startedAt, endedAt, report }: ReportRead): boolean {
  if (report === null) {
    evidence.missedAt = Math.max(evidence.missedAt ?? startedAt, startedAt);
    return evidence.seenAt !== undefined && startedAt > evidence.seenAt;
  }
  if (!namesPin(report, evidence.named)) return true;
  evidence.seenAt = Math.min(evidence.seenAt ?? endedAt, endedAt);
  return evidence.missedAt !== undefined && evidence.missedAt > endedAt;
}

/**
 * A new pin follows its pane from its send's arrival (report-clock.ts, under its new ID once herdr moved it):
 * every read of the pane's report asked since, as herdr answered it,
 * whichever send, lookup or snapshot made it. A read that holds stamps the loss at its answer (`lostAt`), which holds every
 * send of the message that arrived before it (piPinLost). The pane holds the pin weakly: a message gone takes it along.
 */
function follow(paneId: string, pin: Pin, since: number, flight: Flight): void {
  const ref = new WeakRef(pin);
  const lose = (at: number): void => {
    const held = ref.deref();
    if (held) held.lostAt = Math.max(held.lostAt ?? at, at);
  };
  followReports(paneId, since, (read) => {
    const held = ref.deref();
    if (!held) return false;
    if (judge(held, read)) lose(read.endedAt);
    return true;
  }, lose, flight);
}

/** A loss was found, by any read of the pane, after the send using `identity` arrived (or it has no arrival). */
export const piPinLost = (identity: PendingIdentity): boolean => {
  const at = identity.piSession?.lostAt;
  return at !== undefined && at > (identity.piSince ?? -Infinity);
};

/**
 * One confirmed lookup ending on the extension's branch proof (piTranscriptPath). `since`: when its first record was asked
 * for. Each record herdr gives is told to the pane's report log as it arrives.
 */
async function look(paneId: string, options: PiTranscriptOptions = {}, since = reportClock(), sent?: Flight): Promise<Look> {
  // a send's own flight lasts until its pin is made (pinPiTarget); a lookup's own, while it reads
  const moves = sent ?? holdMoves(since);
  try { return await lookUp(paneId, options, since, moves); } finally { if (!sent) releaseMoves(moves); }
}

async function lookUp(paneId: string, options: PiTranscriptOptions, since: number, moves: Flight): Promise<Look> {
  const reads: ReportRead[] = [];
  let terminalId: string | undefined, roundAt = since;
  const found = await piTranscriptPath(paneId, undefined, { confirmExtensionSession: true, requireBranch: true, ...options,
    onRound: () => { roundAt = reportClock(); },
    onAgent: (agent) => {
      terminalId ??= agent.terminal_id;
      const read = { startedAt: reads.length === 0 ? since : roundAt, endedAt: reportClock(), report: agent.agent_session ?? null };
      reads.push(read);
      tellReport(paneId, read, moves);
    } }).catch(() => null);
  if (!found || !("path" in found) || found.named === undefined || terminalId === undefined) return { found, seen: undefined, paneId, since, moves };
  const seen: PiTarget = { path: found.path, named: found.named, fileIdentity: found.identity, selection: found.selection?.generation, terminalId };
  // its own reads, judged on their own (piTranscriptPath already refuses those that would hold here)
  const own: Evidence = { named: seen.named };
  return { found, seen: reads.some((read) => judge(own, read)) ? undefined : seen, paneId, since, moves };
}

/** A confirmed lookup outside a send's arrival: a write check's, or a roster's, which only wants the target (session-targets.ts). */
export async function piTarget(paneId: string): Promise<Look> {
  return look(paneId);
}

/**
 * The send target of the branch a running Pi's own extension confirmed in its session file, or null: a file not
 * written yet, or one whose branch the extension did not name, is no target. The file goes in as a hash, so its
 * private path stays off the wire, and the branch beside it, as one file holds every branch.
 */
export function piBinding(pane: HerdrPane, target: Pin | undefined, lifetime: string | undefined): string | null {
  if (!target?.selection || !target.fileIdentity || pane.agent !== "pi") return null;
  const value = new Bun.CryptoHasher("sha256").update(JSON.stringify([target.path, target.fileIdentity])).digest("hex");
  return sessionBinding({ ...pane, agent_session: { agent: "pi", source: "ovis:pi", kind: "id", value, selection: target.selection } }, lifetime);
}

/**
 * The extension's live session and branch are the primary proof; herdr-core never reports a Pi session, so there they are
 * the only one. herdr's own report of the pinned file is evidence too, judged on the pane's log as each read is answered:
 * a loss found there after this send arrived holds it.
 */
export function checkPiTarget(pinned: PendingIdentity, { seen }: Pick<Look, "seen">): void {
  const pin = pinned.piSession;
  if (!pin || piPinLost(pinned) || !seen || seen.path !== pin.path || seen.selection !== pin.selection
    || (pin.fileIdentity !== null && seen.fileIdentity !== pin.fileIdentity) || seen.terminalId !== pinned.terminalId) {
    throw piChanged();
  }
}

/**
 * Pin what a send's own lookup confirmed (or `target`, what the message's admission confirmed), or check the lookup against
 * the pin already held. A new pin follows the pane from the send's arrival. False when the lookup confirmed no target.
 */
export function pinPiTarget(identity: PendingIdentity, look: Look, target = look.seen): boolean {
  // the send's pin is decided here: the moves its flight held are not needed past this
  try { return pinned(identity, look, target); } finally { releaseMoves(look.moves); }
}

function pinned(identity: PendingIdentity, look: Look, target: PiTarget | undefined): boolean {
  identity.piSince ??= look.since;
  if (!identity.piSession && target) {
    // checked before it is kept: a target in another terminal, or one this send's own lookup does not confirm, never is
    if (target.terminalId !== identity.terminalId || (look.seen && !sameTarget(target, look.seen))) throw piChanged();
    // a lookup herdr moved a pane across cannot tell where its pane is now: no pin is made from it (report-clock.ts moveReports)
    if (look.moves.movedAt !== undefined) throw piChanged();
    const { terminalId: _terminalId, ...pin } = target;
    identity.piSession = pin;
    follow(look.paneId, pin, look.since, look.moves);
  }
  if (!identity.piSession) return false;
  if (look.seen) checkPiTarget(identity, look);
  else if (piPinLost(identity)) throw piChanged();
  return look.seen !== undefined;
}

const sameTarget = (a: PiTarget, b: PiTarget): boolean => a.path === b.path && a.named === b.named && a.fileIdentity === b.fileIdentity
  && a.selection === b.selection && a.terminalId === b.terminalId;

/**
 * Pin a send's own submission lookup (pinPiTarget). A message admitted with no pin may carry what its admission's own lookup
 * confirmed (`piAdmission`: a first message listed before herdr's roster named Pi, pending.ts learn): that is its target,
 * which this send's lookup must confirm.
 */
export async function pinPiSubmitted(identity: PendingIdentity, looked: Promise<Look>): Promise<boolean> {
  const current = await looked;
  const admitted = identity.piSession ? undefined : identity.piAdmitted ?? await identity.piAdmission;
  return pinPiTarget(identity, current, admitted ?? current.seen);
}

/**
 * A send of the unpinned held message `identity` arrived (counted as it arrives, before it waits for the pane): what its lookup
 * (`target`) confirms becomes the message's (piAdmitted) when it resolves to a target while this is still the message's
 * latest send and nothing was confirmed before (by a send, or by a first message's admission).
 * A lookup of an earlier send that answers later, or one that confirms nothing, sets nothing; once set, it stays.
 */
export function admitFrom(identity: PendingIdentity, target: Promise<PiTarget | undefined>): void {
  if (identity.piSession) return;
  const attempt = identity.piAttempt = (identity.piAttempt ?? 0) + 1;
  void target.then(async (seen) => {
    // a first message's admission that confirmed a target stays the message's, whatever its sends confirm later
    if (!seen || await identity.piAdmission) return;
    if (identity.piAttempt === attempt && !identity.piSession) identity.piAdmitted ??= seen;
  });
}

/**
 * A saved copy sent again goes only where its held message was pinned: the check a steer of the held row makes
 * (pendingContext), the same agent, terminal, session and process with herdr's report kept, then the held Pi pin, which
 * the resend's own capture can only strengthen (pinPiTarget).
 */
export function adoptHeldPiPin(current: PendingIdentity, held: PendingIdentity): void {
  if (!samePendingIdentity(held, current) || (held.session != null && current.session == null)) throw piChanged();
  if (!held.piSession) {
    if (held.piAdmission) current.piAdmission = held.piAdmission;
    if (held.piAdmitted) current.piAdmitted = held.piAdmitted;
    return;
  }
  current.piSession = held.piSession;
  if (held.piSince !== undefined) current.piSince = held.piSince;
}

/**
 * A receipt lookup after the paste that cannot confirm the pinned target (no answer, another file, branch, agent,
 * terminal or report) marks the target changed, so the Enter is withheld even if all is back by the next check.
 */
async function receiptLookup(paneId: string, identity: PendingIdentity) {
  const looked = await piTarget(paneId);
  try { checkPiTarget(identity, looked); } catch {
    identity.piConflict = true;
    return null;
  }
  return looked.found;
}

/** The transcript position a pinned Pi message's receipt starts from, read after its paste; null leaves it unconfirmed. */
export async function piReceiptAnchor(paneId: string, identity: PendingIdentity): Promise<PiDeliveryAnchor | null> {
  const found = await receiptLookup(paneId, identity);
  if (found === null) return null;
  if (!("unwritten" in found)) return capturePiSelectedAnchor(paneId, found, identity);
  // Pi 1.3 names a prospective file `<UTC timestamp>_<session UUID>.jsonl`; its header
  // carries only that UUID. Anything outside the exact contract is confirmation-unavailable.
  const expected = piUnwrittenHeaderId(found.unwritten.path);
  return expected === null ? null : capturePiDeliveryAnchorRetrying(found.unwritten.path, true, expected);
}

/**
 * An append can land during capture backoff or after the offset was taken, so pair the offset
 * only with a leaf that was selected on both sides of it. Another branch (a new generation) is null.
 */
async function capturePiSelectedAnchor(paneId: string, found: Extract<NonNullable<Awaited<ReturnType<typeof piTranscriptPath>>>, { path: string }>, pinned: PendingIdentity): Promise<PiDeliveryAnchor | null> {
  let selection = found.selection;
  for (let attempt = 0; attempt < 3; attempt++) {
    const anchor = await capturePiDeliveryAnchorRetrying(found.path);
    if (!anchor || !selection) return anchor;
    const current = await receiptLookup(paneId, pinned);
    if (!current || !("path" in current) || !current.selection) return null;
    if (current.selection.leaf === selection.leaf) return { ...anchor, ...selection };
    selection = current.selection;
  }
  return null;
}

/** Keep the foreground evidence available while the slower branch check is still running. */
export function submittedPi(paneId: string, atArrival?: Promise<AgentInfo | null>) {
  let foreground = false, settled = false, openCode = false;
  let writer: PendingIdentity | undefined;
  const observed = () => {
    foreground = true;
    if (writer) writer.piConflict = true;
  };
  // the arrival record was asked for in the caller's turn, just before this: the send's arrival
  const since = reportClock(), moves = holdMoves(since);
  const looked = atArrival ? atArrival.then(agent => {
    openCode = agent?.agent === "opencode";
    if (openCode && writer && writer.agent !== "opencode") writer.piConflict = true;
    return look(paneId, { onForegroundPi: observed, agent }, since, moves);
  }) : look(paneId, { onForegroundPi: observed }, since, moves);
  void looked.then(({ seen }) => {
    if (seen) observed();
    settled = true;
  });
  return {
    paneId,
    looked,
    target: looked.then(({ seen }) => seen),
    /** When this send arrived: a loss found on the pin after that holds it (PendingIdentity.piSince). */
    since,
    watchNonPi(identity: PendingIdentity) {
      if (openCode && identity.agent !== "opencode") throw new HerdrError("pending_target_changed", "OpenCode was in front when the message was submitted.");
      if (foreground) throw new HerdrError("pending_target_changed", "Pi was in front when the message was submitted.");
      if (!settled) {
        writer = identity;
        // Finishing discovery later cannot excuse a lost foreground match between paste and Enter.
        writer.requireProgram = true;
      }
    },
  };
}
