import type { SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import type { AgentSessionInfo } from "../../../packages/protocol/runtime-api.ts";

/**
 * One clock for every read of herdr's agent report for a pane: when this process asked, and when herdr's answer arrived.
 */
let clock = 0;
export const reportClock = (): number => ++clock;

/** One read of herdr's agent record for a pane: its report as herdr gave it, and when this process asked and had the answer. */
export type ReportRead = { readonly startedAt: number; readonly endedAt: number; readonly report: AgentSessionInfo | null };

/**
 * What follows a pane from `since`: told each read as herdr answers it (false stops following), and `gap` when a read it
 * could not judge went by (when it was answered; Infinity: the pane's log ended while it still followed).
 */
type Follower = { readonly since: number; readonly read: (read: ReportRead) => boolean; readonly gap: (answeredAt: number) => void };
/**
 * Reports the log no longer keeps: when the latest-asked of them was asked, and when the latest was answered. Only a report
 * can be evidence a later pin misses (a read naming nothing is judged against an earlier sighting, which it would hold too).
 */
type Dropped = { readonly askedAt: number; readonly answeredAt: number };
/**
 * The owner of one pane's report evidence: every read of herdr's report for the pane, told the moment herdr answers it, in
 * that order, to everything that follows the pane. The latest reads stay for a follower that starts later (followReports).
 */
type Pane = { reads: ReportRead[]; dropped?: Dropped; followers: Set<Follower>; lastAt: number };
const panes = new Map<string, Pane>();
/** Panes herdr showed gone, kept a while for sends already under way that pin them later; the oldest go first. */
const ended = new Map<string, Pick<Pane, "dropped" | "followers">>();
/**
 * What every ended pane the log no longer keeps had dropped, as one span: a pane's evidence can leave this file, never the
 * knowledge that it went. A pin made later for a pane with no log is judged against it, so a send under way then holds.
 */
let beyond: Dropped | undefined;
/** Panes herdr moved, and when: a send that arrived before a move follows the pane under its new ID (followReports). */
const moves = new Map<string, { readonly to: string; readonly at: number }>();
/** When the latest move the log no longer knows was made (pushed out, or overwritten by a later move of the same ID). */
let movesLostAt = -Infinity;
const KEPT_READS = 256, KEPT_ENDED = 64, KEPT_MOVES = 64;

const wider = (span: Dropped | undefined, askedAt: number, answeredAt: number): Dropped =>
  ({ askedAt: Math.max(span?.askedAt ?? askedAt, askedAt), answeredAt: Math.max(span?.answeredAt ?? answeredAt, answeredAt) });

function widen(pane: Pick<Pane, "dropped">, askedAt: number, answeredAt: number): void {
  pane.dropped = wider(pane.dropped, askedAt, answeredAt);
}

function drop(pane: Pick<Pane, "dropped">, reads: readonly ReportRead[]): void {
  for (const { startedAt, endedAt, report } of reads) if (report !== null) widen(pane, startedAt, endedAt);
}

function paneOf(paneId: string): Pane {
  let pane = panes.get(paneId);
  if (pane) return pane;
  const gone = ended.get(paneId), dropped = gone ? gone.dropped : beyond;
  ended.delete(paneId);
  pane = { reads: [], followers: gone?.followers ?? new Set(), lastAt: 0, ...(dropped ? { dropped } : {}) };
  panes.set(paneId, pane);
  return pane;
}

function keep(pane: Pane, read: ReportRead): void {
  pane.reads.push(read);
  if (pane.reads.length > KEPT_READS) drop(pane, pane.reads.splice(0, pane.reads.length - KEPT_READS));
}

/** Replays `reads` asked at or after the follower's `since`, and what `dropped` it cannot judge. False: it stopped following. */
function replay(follower: Follower, reads: readonly ReportRead[], dropped: Dropped | undefined): boolean {
  if (dropped && dropped.askedAt >= follower.since) follower.gap(dropped.answeredAt);
  for (const read of reads) if (read.startedAt >= follower.since && !follower.read(read)) return false;
  return true;
}

/** A read of herdr's report for the pane, told the moment its answer arrived. */
export function tellReport(paneId: string, read: ReportRead): void {
  const pane = paneOf(paneId);
  pane.lastAt = read.endedAt;
  keep(pane, read);
  // a read asked before a follower's send arrived is not judged for it, live as in replay
  for (const follower of pane.followers) if (read.startedAt >= follower.since && !follower.read(read)) pane.followers.delete(follower);
}

/**
 * herdr's snapshot, asked and answered on the report clock: each pane's report in it (or none) is a read of that pane's
 * report, told as the answer arrives, before any status processing that may outlast or drop it. A pane missing from the
 * answer, asked after anything the pane was last told, is gone: its log ends (what it kept counts as dropped for a send
 * already under way), and an ID herdr gives again starts anew.
 */
export async function answerSnapshot(ask: () => Promise<SessionSnapshot>): Promise<SessionSnapshot> {
  const startedAt = reportClock();
  const snapshot = await ask();
  const endedAt = reportClock();
  const shown = new Set<string>();
  for (const pane of snapshot.panes) {
    shown.add(pane.pane_id);
    tellReport(pane.pane_id, { startedAt, endedAt, report: pane.agent_session ?? null });
  }
  for (const [paneId, pane] of panes) {
    if (shown.has(paneId) || pane.lastAt > startedAt) continue;
    drop(pane, pane.reads);
    panes.delete(paneId);
    ended.set(paneId, { followers: pane.followers, ...(pane.dropped ? { dropped: pane.dropped } : {}) });
  }
  for (const [paneId, gone] of ended) {
    if (ended.size <= KEPT_ENDED) break;
    ended.delete(paneId);
    // what still followed it can judge nothing of that pane from now on
    for (const follower of gone.followers) follower.gap(Infinity);
    if (gone.dropped) beyond = wider(beyond, gone.dropped.askedAt, gone.dropped.answeredAt);
  }
  return snapshot;
}

/**
 * Follows the pane from `since`: the kept reads asked at or after it, in order, then every read as it comes. `gap` is told
 * when a report asked after `since` is no longer kept, which the follower cannot judge.
 */
export function followReports(paneId: string, since: number, read: Follower["read"], gap: Follower["gap"]): void {
  // each hop is a move made after the one before it: the walk ends, and lands where the pane is now
  let current = paneId, after = since;
  for (let move = moves.get(current); move && move.at > after; move = moves.get(current)) {
    after = move.at;
    current = move.to;
  }
  const pane = paneOf(current), follower = { since, read, gap };
  // a move this send may have crossed that the log no longer knows: where the pane went is not known, so what follows from
  // here can never be judged for it, and it holds from now on (as when an ended pane's log goes)
  if (movesLostAt > since) gap(Infinity);
  if (replay(follower, pane.reads, pane.dropped)) pane.followers.add(follower);
}

/**
 * herdr moved the pane under a new ID: one terminal, two logs. What follows either is told what the other's reads showed
 * since it started, and follows the new ID from then on, with both logs' reads kept there.
 */
export function moveReports(from: string, to: string): void {
  const live = panes.get(from), source = live ?? ended.get(from);
  if (from === to) return;
  const lose = (move: { readonly at: number } | undefined): void => { if (move) movesLostAt = Math.max(movesLostAt, move.at); };
  lose(moves.get(from));
  moves.delete(from);
  moves.set(from, { to, at: reportClock() });
  for (const [id, move] of moves) {
    if (moves.size <= KEPT_MOVES) break;
    moves.delete(id);
    lose(move);
  }
  if (!source) return;
  panes.delete(from);
  ended.delete(from);
  const target = paneOf(to), reads = live?.reads ?? [];
  const moving = [...source.followers].filter((follower) => replay(follower, target.reads, target.dropped));
  for (const follower of target.followers) if (!replay(follower, reads, source.dropped)) target.followers.delete(follower);
  for (const follower of moving) target.followers.add(follower);
  if (source.dropped) widen(target, source.dropped.askedAt, source.dropped.answeredAt);
  const merged = [...target.reads, ...reads].sort((a, b) => a.endedAt - b.endedAt);
  target.reads = [];
  for (const read of merged) keep(target, read);
  target.lastAt = Math.max(target.lastAt, live?.lastAt ?? 0);
}

/** How many panes' logs are kept, live and recently ended (bounded by the panes herdr shows, and KEPT_ENDED). */
export const reportLogsKept = (): number => panes.size + ended.size;
