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
  // a send's own flight lasts until its check of its pin (pinPiSubmitted); a lookup's own, while it reads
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
  if (!pin || piPinLost(pinned) || !seen || !confirms(pin, seen) || seen.terminalId !== pinned.terminalId) throw piChanged();
}

/** `seen` is the pinned target: its file, branch and terminal (a pin made before the file was written takes any identity it gets). */
const confirms = (pin: Pin, seen: PiTarget): boolean => seen.path === pin.path && seen.selection === pin.selection
  && seen.terminalId === pin.terminalId && (pin.fileIdentity === null || seen.fileIdentity === pin.fileIdentity);

type Submission = ReturnType<typeof submittedPi>;
/** The Pi message each send's submission lookup is for (ownPiSend). */
const messageOf = new WeakMap<Submission, PendingIdentity>();

/**
 * What a Pi message's owner heard before any lookup of it confirmed a target, in short: by each report herdr gave, the
 * earliest answer naming it (`seenAt`), the latest (`at`), and the latest answer of a read naming nothing asked after
 * `seenAt` (`missAt`: whatever order those answers came in); the latest-asked read naming nothing (`missedAt`); and the latest
 * loss with no target to judge it against (a move, a read the log let go: `lostAt`).
 */
type Heard = { readonly reports: Map<string, { seenAt: number; at: number; missAt?: number; readonly report: AgentSessionInfo }>; missedAt?: number; lostAt?: number };
/** What a send heard from its arrival (hearPane), and the message it is the owner of once a message adopted it (ownPiSend). */
export type Hearing = { message?: PendingIdentity; readonly kept: Heard };
const owners = new WeakMap<PendingIdentity, Hearing>();
const reportKey = (report: AgentSessionInfo): string => JSON.stringify([report.agent, report.source, report.kind, report.value]);

const lose = (pin: Pin, at: number): void => { pin.lostAt = Math.max(pin.lostAt ?? at, at); };

/**
 * A send hears herdr from its arrival on, on its pane (under its new ID once herdr moves it): every read of the pane's report
 * as herdr answers it, and every pane move (report-clock.ts moveReports), a loss for every send under way. The first send of
 * a message is its owner (ownPiSend): before a pin exists it keeps what it heard (Heard); from then on it judges each read on
 * the pin (judge). The pane holds the hearing weakly: a send or message gone takes it along.
 */
export function hearPane(paneId: string, since: number): Hearing {
  const hearing: Hearing = { kept: { reports: new Map() } }, kept = hearing.kept;
  const ref = new WeakRef(hearing);
  followReports(paneId, since, (read) => {
    const held = ref.deref();
    if (!held) return false;
    const pin = held.message?.piSession;
    if (pin) {
      if (judge(pin, read)) lose(pin, read.endedAt);
    } else if (read.report === null) {
      kept.missedAt = Math.max(kept.missedAt ?? read.startedAt, read.startedAt);
      // a read naming nothing asked after a report was first answered: herdr stopped naming it, as of this answer. Every
      // sighting of a report that could come later is answered after this one was asked, so this is judged once, here.
      for (const entry of kept.reports.values()) if (read.startedAt > entry.seenAt) entry.missAt = Math.max(entry.missAt ?? read.endedAt, read.endedAt);
    } else {
      const key = reportKey(read.report), was = kept.reports.get(key);
      kept.reports.set(key, { ...was, seenAt: Math.min(was?.seenAt ?? read.endedAt, read.endedAt), at: Math.max(was?.at ?? read.endedAt, read.endedAt), report: read.report });
    }
    return true;
  }, (at) => {
    const pin = ref.deref()?.message?.piSession;
    if (pin) lose(pin, at);
    else kept.lostAt = Math.max(kept.lostAt ?? at, at);
  });
  return hearing;
}

/** The first pin of `message`, judged on what its owner heard before (the same rule as judge, on each read once). */
function pinHeard(message: PendingIdentity, pin: Pin): void {
  const kept = owners.get(message)?.kept;
  if (!kept) return;
  if (kept.lostAt !== undefined) lose(pin, kept.lostAt);
  for (const { seenAt, at, missAt, report } of kept.reports.values()) {
    if (!namesPin(report, pin.named)) { lose(pin, at); continue; }
    pin.seenAt = Math.min(pin.seenAt ?? seenAt, seenAt);
    if (missAt !== undefined) lose(pin, missAt);
  }
  if (kept.missedAt !== undefined) pin.missedAt = Math.max(pin.missedAt ?? kept.missedAt, kept.missedAt);
}

/**
 * The one owner of a Pi message's pin. Every confirmed lookup of any send of the message (its first message's admission,
 * Send now, a saved copy, the queue, a duplicate of a send, one that answers late) is judged here once, as it answers, in
 * that order: the first target becomes its pin, in whichever terminal it was (one other than the message's never goes:
 * checkPiTarget), made once and never replaced, and judged on everything its owner heard since the message's first send
 * (hearPane). One that differs from it is a loss stamped as it answered (`lostAt`), which holds every send of the message that
 * arrived before (piPinLost). A lookup that confirmed no target decides nothing.
 */
function setOrCheck(message: PendingIdentity, look: Look): void {
  const { seen } = look;
  if (!seen) return;
  const pin = message.piSession;
  if (!pin) {
    const made: Pin = { ...seen };
    pinHeard(message, made);
    message.piSession = made;
  } else if (!confirms(pin, seen)) lose(pin, reportClock());
}

/**
 * A send of the Pi `message` arrived with `submitted` as its lookup: what it confirms goes to the message's owner (setOrCheck).
 * The message's first send is its owner, hearing herdr since that send arrived (hearPane), so no pin is ever made that missed
 * a read or a move since.
 */
export function ownPiSend(message: PendingIdentity, submitted: Submission): void {
  if (messageOf.has(submitted)) return;
  messageOf.set(submitted, message);
  if (!owners.has(message)) {
    owners.set(message, submitted.hearing);
    submitted.hearing.message = message;
  }
  void submitted.looked.then((look) => setOrCheck(message, look));
}

/**
 * A send's check of its own submission lookup against its message's pin (setOrCheck judged the lookup first): this send's
 * copy reads the message's pin, and goes only when its lookup confirms it with no loss since it arrived. A send of no held
 * message is its own message. False when no lookup of the message confirmed a target yet.
 */
export async function pinPiSubmitted(identity: PendingIdentity, submitted: Submission): Promise<boolean> {
  ownPiSend(identity, submitted);
  const message = messageOf.get(submitted)!;
  const look = await submitted.looked;
  try {
    identity.piSince ??= look.since;
    // a send herdr moved a pane across cannot tell where its pane is now (report-clock.ts moveReports)
    if (look.moves.movedAt !== undefined || (look.seen && look.seen.terminalId !== identity.terminalId)) throw piChanged();
    const pin = message.piSession;
    if (!pin) return false;
    identity.piSession = pin;
    if (look.seen) checkPiTarget(identity, look);
    else if (piPinLost(identity)) throw piChanged();
    return look.seen !== undefined;
  } finally { releaseMoves(look.moves); }
}

/**
 * A saved copy sent again goes only where its held message was pinned: the check a steer of the held row makes
 * (pendingContext), the same agent, terminal, session and process with herdr's report kept, and the message's own pin
 * (pinPiSubmitted), judged from the arrival of this send.
 */
export function matchHeldPi(current: PendingIdentity, held: PendingIdentity): void {
  if (!samePendingIdentity(held, current) || (held.session != null && current.session == null)) throw piChanged();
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
  const since = reportClock(), moves = holdMoves(since), hearing = hearPane(paneId, since);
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
    /** what this send heard of herdr since it arrived: its message's owner if it is that message's first send (ownPiSend) */
    hearing,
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
