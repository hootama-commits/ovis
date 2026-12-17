import { capturePiDeliveryAnchorRetrying, type PiDeliveryAnchor } from "../agents/pi/pi-delivery.ts";
import { piTranscriptPath, piUnwrittenHeaderId, type PiTranscriptOptions } from "../agents/pi/pi.ts";
import { sessionBinding } from "../../../packages/protocol/live-session.ts";
import type { HerdrPane } from "../../../packages/protocol/protocol.ts";
import type { AgentInfo, AgentSessionInfo } from "../../../packages/protocol/runtime-api.ts";
import { HerdrError } from "../herdr/client.ts";
import { followReports, paneGoneAt, reportClock, tellReport, type ReportRead } from "../herdr/report-clock.ts";
import { samePendingIdentity, type PendingIdentity } from "../panes/pending-input.ts";

type Pin = NonNullable<PendingIdentity["piSession"]>;
/** The target one confirmed lookup names, and the terminal of the herdr record it went by. */
type Seen = Pick<Pin, "path" | "named" | "fileIdentity" | "selection"> & { readonly terminalId: string };
/** One confirmed lookup of a pane: what piTranscriptPath found, the target it confirmed, and when it was asked (report-clock.ts). */
type Look = { readonly found: Awaited<ReturnType<typeof piTranscriptPath>>; readonly seen: Seen | undefined; readonly paneId: string; readonly since: number };

const piChanged = () => new HerdrError("pending_target_changed", "Pi changed conversations. Review the message before sending it again.");

/** herdr's own report of the pinned file: its Pi path report of the file the extension named, as Pi wrote it. */
const namesPin = (report: AgentSessionInfo, named: string): boolean =>
  report.agent === "pi" && report.source === "herdr:pi" && report.kind === "path" && report.value === named;

type Evidence = { readonly named: string; seenAt?: number; missedAt?: number };
/**
 * herdr's report as evidence for a Pi pin: the one rule every read of herdr's record goes through, each read once, in the
 * order herdr answered them (report-clock.ts). A read names the pinned file, names nothing, or names something else. It
 * holds the target when it names something else, or names nothing and was asked after the earliest read that named the
 * file was answered (`seenAt`). A miss asked before that answer is never judged against it, so a report that appears is
 * no loss. `missedAt`: when the latest read that named nothing was asked.
 */
function judge(evidence: Evidence, { startedAt, endedAt, report }: ReportRead): boolean {
  if (report === null) {
    evidence.missedAt = Math.max(evidence.missedAt ?? startedAt, startedAt);
    return evidence.seenAt !== undefined && startedAt > evidence.seenAt;
  }
  if (!namesPin(report, evidence.named)) return true;
  evidence.seenAt = Math.min(evidence.seenAt ?? endedAt, endedAt);
  return false;
}

/**
 * A new pin follows its pane from its send's arrival: every read of the pane's report asked since, as herdr answered it,
 * whichever send, lookup or snapshot made it. A read that holds stamps the loss at its answer (`lostAt`), which holds every
 * send of the message that arrived before it (piPinLost). The pane holds the pin weakly: a message gone takes it along.
 */
function follow(paneId: string, pin: Pin, since: number): void {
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
  }, lose);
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
async function look(paneId: string, options: PiTranscriptOptions = {}, since = reportClock()): Promise<Look> {
  const reads: ReportRead[] = [];
  let terminalId: string | undefined, roundAt = since;
  const found = await piTranscriptPath(paneId, undefined, { confirmExtensionSession: true, requireBranch: true, ...options,
    onRound: () => { roundAt = reportClock(); },
    onAgent: (agent) => {
      terminalId ??= agent.terminal_id;
      const read = { startedAt: reads.length === 0 ? since : roundAt, endedAt: reportClock(), report: agent.agent_session ?? null };
      reads.push(read);
      tellReport(paneId, read);
    } }).catch(() => null);
  if (!found || !("path" in found) || found.named === undefined || terminalId === undefined) return { found, seen: undefined, paneId, since };
  const seen: Seen = { path: found.path, named: found.named, fileIdentity: found.identity, selection: found.selection?.generation, terminalId };
  // its own reads, judged on their own (piTranscriptPath already refuses those that would hold here)
  const own: Evidence = { named: seen.named };
  return { found, seen: reads.some((read) => judge(own, read)) ? undefined : seen, paneId, since };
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
  identity.piSince ??= look.since;
  if (!identity.piSession && target) {
    const { terminalId: _terminalId, ...pin } = target;
    identity.piSession = pin;
    follow(look.paneId, identity.piSession, look.since);
  }
  if (!identity.piSession) return false;
  if (look.seen) checkPiTarget(identity, look);
  else if (piPinLost(identity)) throw piChanged();
  return look.seen !== undefined;
}

/** The submission lookups of each pane, by when they were asked: what a first message's admission confirmed (pinPiSubmitted). */
const submissions = new Map<string, Array<{ since: number; looked: Promise<Look> }>>();
const KEPT_SUBMISSIONS = 8;

/**
 * Pin a send's own submission lookup (pinPiTarget). A first message listed before herdr's roster named Pi is admitted with
 * no pin (pending.ts queueFirstMessage) but stamped when it was listed (`piFirst`, pending-launch.ts learn): the lookups of
 * its pane asked before then, and since herdr last showed the pane ID gone, name what its admission confirmed, which this
 * send must confirm too. Lookups that confirmed different targets hold it.
 */
export async function pinPiSubmitted(identity: PendingIdentity, looked: Promise<Look>): Promise<boolean> {
  const current = await looked;
  if (identity.piSession || identity.piFirst === undefined) return pinPiTarget(identity, current);
  const gone = paneGoneAt(current.paneId), first = identity.piFirst;
  const admitted = (await Promise.all((submissions.get(current.paneId) ?? [])
    .filter(({ since }) => since > gone && since < first).map(({ looked }) => looked)))
    .flatMap(({ seen }) => seen ? [seen] : []);
  const [target, ...rest] = admitted;
  if (target && rest.some((other) => other.path !== target.path || other.named !== target.named || other.fileIdentity !== target.fileIdentity
    || other.selection !== target.selection || other.terminalId !== target.terminalId)) throw piChanged();
  return pinPiTarget(identity, current, target ?? current.seen);
}

/**
 * A saved copy sent again goes only where its held message was pinned: the check a steer of the held row makes
 * (pendingContext), the same agent, terminal, session and process with herdr's report kept, then the held Pi pin, which
 * the resend's own capture can only strengthen (pinPiTarget).
 */
export function adoptHeldPiPin(current: PendingIdentity, held: PendingIdentity): void {
  if (!samePendingIdentity(held, current) || (held.session != null && current.session == null)) throw piChanged();
  if (!held.piSession) return;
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
  const since = reportClock();
  const looked = atArrival ? atArrival.then(agent => {
    openCode = agent?.agent === "opencode";
    if (openCode && writer && writer.agent !== "opencode") writer.piConflict = true;
    return look(paneId, { onForegroundPi: observed, agent }, since);
  }) : look(paneId, { onForegroundPi: observed }, since);
  void looked.then(({ seen }) => {
    if (seen) observed();
    settled = true;
  });
  const gone = paneGoneAt(paneId);
  const kept = [...(submissions.get(paneId) ?? []).filter((entry) => entry.since > gone), { since, looked }].slice(-KEPT_SUBMISSIONS);
  submissions.set(paneId, kept);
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
