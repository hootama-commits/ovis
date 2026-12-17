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
/** Panes herdr told ended or closed, and when (the latest few): an answer to a read asked before that rebuilds no log. */
const closed = new Map<string, number>();
const KEPT_CLOSED = 256;
/**
 * What every ended pane the log no longer keeps had dropped, as one span: a pane's evidence can leave this file, never the
 * knowledge that it went. A pin made later for a pane with no log is judged against it, so a send under way then holds.
 */
let beyond: Dropped | undefined;
/** A move herdr made. */
type Move = { readonly from: string; readonly to: string; readonly at: number };
/**
 * What is in flight across herdr's moves: a lookup whose send may still pin from its arrival (`since`), or a snapshot asked
 * and not answered yet. It keeps the moves made while it is held, and only those; released (or collected), it keeps none.
 * No move is kept anywhere else.
 */
export type Flight = { readonly since: number; readonly moves: Move[]; readonly ref: WeakRef<Flight> };
const flights = new Set<WeakRef<Flight>>();
const collected = new FinalizationRegistry<WeakRef<Flight>>((ref) => flights.delete(ref));
const KEPT_READS = 256, KEPT_ENDED = 64;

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

/**
 * Where the pane that had `paneId` at `after` is now, by the moves `flight` saw (in the order made, so a pane moved away and
 * back lands where it is now).
 */
function moved(paneId: string, after: number, flight: Flight | undefined): string {
  let pane = paneId;
  for (const move of flight?.moves ?? []) if (move.at > after && move.from === pane) pane = move.to;
  return pane;
}

/**
 * Every pane ID an answer to a read of `paneId` asked at `after` may be about: the ID itself and each one its pane moved
 * through; `touched` when a move `flight` saw since then left or entered any of them.
 */
function candidates(paneId: string, after: number, flight: Flight | undefined): { readonly ids: ReadonlySet<string>; readonly touched: boolean } {
  const ids = new Set([paneId]);
  let pane = paneId;
  const since = (flight?.moves ?? []).filter((move) => move.at > after);
  for (const move of since) if (move.from === pane) ids.add(pane = move.to);
  return { ids, touched: since.some((move) => ids.has(move.from) || ids.has(move.to)) };
}

/** Holds the moves herdr makes from now, for what arrived at `since` (a send's lookup, a snapshot) until released or collected. */
export function holdMoves(since: number): Flight {
  const flight: Flight = { since, moves: [], ref: undefined as unknown as WeakRef<Flight> };
  (flight as { ref: WeakRef<Flight> }).ref = new WeakRef(flight);
  flights.add(flight.ref);
  // one never released (its send refused before a pin) lets go of its place as it is collected
  collected.register(flight, flight.ref, flight.ref);
  return flight;
}

/** What `flight` held is done with (its pin made, its snapshot answered): the moves it kept go with it. */
export function releaseMoves(flight: Flight): void {
  flights.delete(flight.ref);
  collected.unregister(flight.ref);
  flight.moves.length = 0;
}

/**
 * `asked`: the read asked for this pane ID (an answer to it asked before herdr told the pane ended is of that pane, and rebuilds
 * no log); else it is of a pane that moved here since, whatever ended here before.
 */
function told(paneId: string, read: ReportRead, asked: boolean): void {
  if (asked && (closed.get(paneId) ?? -Infinity) > read.startedAt) return;
  const pane = paneOf(paneId);
  pane.lastAt = Math.max(pane.lastAt, read.endedAt);
  keep(pane, read);
  // a read asked before a follower's send arrived is not judged for it, live as in replay
  for (const follower of pane.followers) if (read.startedAt >= follower.since && !follower.read(read)) pane.followers.delete(follower);
}

/**
 * A read of herdr's report for the pane ID, told the moment its answer arrived. One whose IDs a move touched while it was out
 * (`flight`, held while it was asked) may be of the pane that moved or of whatever is in an ID now: it counts for every ID it
 * may be about, and no close drops it, so whatever it shows holds every pin it may be about. Only an answer no move touched
 * is the asked pane's alone, dropped once herdr told that pane closed.
 */
export function tellReport(paneId: string, read: ReportRead, flight?: Flight): void {
  const { ids, touched } = candidates(paneId, read.startedAt, flight);
  if (!touched) return told(paneId, read, true);
  for (const id of ids) told(id, read, false);
}

/**
 * herdr's snapshot, asked and answered on the report clock: each pane's report in it (or none) is a read of that pane's
 * report, told as the answer arrives, before any status processing that may outlast or drop it. A pane missing from the
 * answer, asked after anything the pane was last told, is gone: its log ends (what it kept counts as dropped for a send
 * already under way), and an ID herdr gives again starts anew.
 */
export async function answerSnapshot(ask: () => Promise<SessionSnapshot>): Promise<SessionSnapshot> {
  const startedAt = reportClock(), flight = holdMoves(startedAt);
  let snapshot: SessionSnapshot;
  try { snapshot = await ask(); } catch (error) { releaseMoves(flight); throw error; }
  const endedAt = reportClock();
  const shown = new Set<string>();
  for (const pane of snapshot.panes) {
    shown.add(pane.pane_id);
    tellReport(pane.pane_id, { startedAt, endedAt, report: pane.agent_session ?? null }, flight);
  }
  releaseMoves(flight);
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
export function followReports(paneId: string, since: number, read: Follower["read"], gap: Follower["gap"], flight?: Flight): void {
  // a pane herdr moved since this send arrived (`flight`, held from then) is followed under its new ID, every read of it judged
  const pane = paneOf(moved(paneId, since, flight)), follower = { since, read, gap };
  if (replay(follower, pane.reads, pane.dropped)) pane.followers.add(follower);
}

/**
 * herdr moved the pane under a new ID: one terminal, two logs. What follows either is told what the other's reads showed
 * since it started, and follows the new ID from then on, with both logs' reads kept there.
 */
export function moveReports(from: string, to: string): void {
  if (from === to) return;
  const live = panes.get(from), source = live ?? ended.get(from);
  const made: Move = { from, to, at: reportClock() };
  // what is in flight keeps it; a flight collected unreleased is dropped here
  for (const ref of flights) {
    const flight = ref.deref();
    if (flight) flight.moves.push(made); else flights.delete(ref);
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
  // a snapshot asked before the move, that cannot show the new ID yet, does not end it
  target.lastAt = Math.max(target.lastAt, live?.lastAt ?? 0, made.at);
}

/**
 * herdr told the pane ended or closed: its log goes now, whatever later snapshots say. What it kept counts as dropped for a
 * send under way that pins it later (as for an ended pane the log no longer keeps), and what followed it holds from now on.
 */
export function forgetReports(paneId: string): void {
  closed.delete(paneId);
  closed.set(paneId, reportClock());
  if (closed.size > KEPT_CLOSED) closed.delete(closed.keys().next().value!);
  const live = panes.get(paneId), gone = live ?? ended.get(paneId);
  if (!gone) return;
  if (live) drop(live, live.reads);
  panes.delete(paneId);
  ended.delete(paneId);
  if (gone.dropped) beyond = wider(beyond, gone.dropped.askedAt, gone.dropped.answeredAt);
  for (const follower of gone.followers) follower.gap(Infinity);
}

/** How many panes' logs are kept, live and recently ended (bounded by the panes herdr shows, and KEPT_ENDED). */
export const reportLogsKept = (): number => panes.size + ended.size;

/** How many moves anything in flight keeps (nothing does once all is released). */
export const movesKept = (): number => {
  let kept = 0;
  for (const ref of flights) kept += ref.deref()?.moves.length ?? 0;
  return kept;
};
