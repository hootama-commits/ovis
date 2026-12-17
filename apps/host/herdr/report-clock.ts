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
type Pane = { reads: ReportRead[]; dropped?: Dropped; followers: Set<Follower>; lastAt: number; terminals?: Terminals };
/**
 * The terminals herdr's reads of a pane ID named, each with when the latest read naming it was asked and, as one answer
 * names every pane at one ask, the report clock as it was told (so no two are ever ordered the same). A few, the latest;
 * `partial`: older ones were let go, or an answer that could not be told for certain was counted here, so who was in the
 * pane ID is not known.
 */
type Named = { readonly askedAt: number; readonly seq: number };
type Terminals = { readonly named: ReadonlyMap<string, Named>; readonly partial: boolean };
const later = (a: Named, b: Named): boolean => a.askedAt > b.askedAt || (a.askedAt === b.askedAt && a.seq > b.seq);
const KEPT_TERMINALS = 8;
const panes = new Map<string, Pane>();
/** Panes herdr showed gone, kept a while for sends already under way that pin them later; the oldest go first. */
const ended = new Map<string, Pick<Pane, "dropped" | "followers" | "terminals">>();
/** Panes herdr told ended or closed, and when (the latest few): an answer to a read asked before that rebuilds no log. */
const closed = new Map<string, number>();
const KEPT_CLOSED = 256;
/**
 * What every ended pane the log no longer keeps had dropped, as one span: a pane's evidence can leave this file, never the
 * knowledge that it went. A pin made later for a pane with no log is judged against it, so a send under way then holds.
 */
let beyond: Dropped | undefined;
/** A move herdr made, with the terminals the reads of `from` had named by then (who left, for an answer that comes later). */
type Move = { readonly from: string; readonly to: string; readonly at: number; readonly terminals: Terminals | undefined };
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
  pane = { reads: [], followers: gone?.followers ?? new Set(), lastAt: 0, ...(dropped ? { dropped } : {}), ...(gone?.terminals ? { terminals: gone.terminals } : {}) };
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
 * back lands where it is now), and the terminal it was in as it first left.
 */
function moved(paneId: string, after: number, flight: Flight | undefined): { readonly pane: string; readonly first: Move | undefined } {
  let pane = paneId, first: Move | undefined;
  for (const move of flight?.moves ?? []) {
    if (move.at <= after || move.from !== pane) continue;
    first ??= move;
    pane = move.to;
  }
  return { pane, first };
}

/**
 * The one terminal that was in the pane ID at `askedAt` and stayed there until the move: what the latest read asked by then
 * named, with no other named by a read asked after it. None when that is not certain (nothing named, the reads let go of
 * older names, or a roster showed another terminal there before herdr told the move).
 */
function stayedFrom(terminals: Terminals | undefined, askedAt: number): string | undefined {
  if (!terminals || terminals.partial) return undefined;
  let before: [string, Named] | undefined;
  const after = new Set<string>();
  for (const [id, at] of terminals.named) {
    if (at.askedAt > askedAt) after.add(id);
    else if (!before || later(at, before[1])) before = [id, at];
  }
  if (!before) return undefined;
  return after.size === 0 || (after.size === 1 && after.has(before[0])) ? before[0] : undefined;
}

function named(terminals: Terminals | undefined, id: string, askedAt: number): Terminals {
  const all = new Map(terminals?.named ?? []), now = { askedAt, seq: reportClock() }, was = all.get(id);
  all.set(id, was && later(was, now) ? was : now);
  if (all.size <= KEPT_TERMINALS) return { named: all, partial: terminals?.partial ?? false };
  const latest = [...all].sort((a, b) => (later(a[1], b[1]) ? -1 : 1)).slice(0, KEPT_TERMINALS);
  return { named: new Map(latest), partial: true };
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
 * no log); else it is of a pane that moved here since, whatever ended here before. `certain`: who the answer is about is
 * known, so its terminal is this pane ID's; one that is not marks the ID's names unknown.
 */
function told(paneId: string, read: ReportRead, terminal: string | undefined, asked: boolean, certain: boolean): void {
  if (asked && (closed.get(paneId) ?? -Infinity) > read.startedAt) return;
  const pane = paneOf(paneId);
  if (!certain) pane.terminals = { named: pane.terminals?.named ?? new Map(), partial: true };
  else if (terminal) pane.terminals = named(pane.terminals, terminal, read.startedAt);
  pane.lastAt = Math.max(pane.lastAt, read.endedAt);
  keep(pane, read);
  // a read asked before a follower's send arrived is not judged for it, live as in replay
  for (const follower of pane.followers) if (read.startedAt >= follower.since && !follower.read(read)) pane.followers.delete(follower);
}

/**
 * A read of herdr's report for the pane ID, told the moment its answer arrived; `terminal`, the terminal herdr's answer
 * names. One asked before herdr moved the pane (`flight`, held while it was asked) goes by the terminal it names only when
 * who left is certain (stayedFrom) and the answer names a terminal: the leaver's to the new ID, another's to the old. Any
 * other goes to both, so whatever it shows counts for every pin it may be about.
 */
export function tellReport(paneId: string, read: ReportRead, terminal?: string | null, flight?: Flight): void {
  const id = typeof terminal === "string" && terminal !== "" ? terminal : undefined;
  const hop = moved(paneId, read.startedAt, flight);
  if (!hop.first) return told(paneId, read, id, true, true);
  const leaver = stayedFrom(hop.first.terminals, read.startedAt);
  const certain = id !== undefined && leaver !== undefined;
  if (!certain || id === leaver) told(hop.pane, read, id, false, certain);
  if (!certain || id !== leaver) told(paneId, read, id, true, certain);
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
    tellReport(pane.pane_id, { startedAt, endedAt, report: pane.agent_session ?? null }, pane.terminal_id, flight);
  }
  releaseMoves(flight);
  for (const [paneId, pane] of panes) {
    if (shown.has(paneId) || pane.lastAt > startedAt) continue;
    drop(pane, pane.reads);
    panes.delete(paneId);
    ended.set(paneId, { followers: pane.followers, ...(pane.dropped ? { dropped: pane.dropped } : {}), ...(pane.terminals ? { terminals: pane.terminals } : {}) });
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
  const pane = paneOf(moved(paneId, since, flight).pane), follower = { since, read, gap };
  if (replay(follower, pane.reads, pane.dropped)) pane.followers.add(follower);
}

/**
 * herdr moved the pane under a new ID: one terminal, two logs. What follows either is told what the other's reads showed
 * since it started, and follows the new ID from then on, with both logs' reads kept there.
 */
export function moveReports(from: string, to: string): void {
  if (from === to) return;
  const live = panes.get(from), source = live ?? ended.get(from);
  const made: Move = { from, to, at: reportClock(), terminals: source?.terminals };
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
  // the pane ID holds the pane that moved in, named only when every name either ID's reads gave is one terminal: a roster
  // ahead of herdr's move notice (the mover shown here already, a replacement shown at the old ID) names more than one, and
  // then who is here is not known, so a late answer here counts for every pin it may be about
  const names = new Set([...source.terminals?.named.keys() ?? [], ...target.terminals?.named.keys() ?? []]);
  if (source.terminals?.partial || target.terminals?.partial || names.size > 1 || (names.size === 1 && !source.terminals?.named.size)) {
    target.terminals = { named: new Map(), partial: true };
  } else if (source.terminals) target.terminals = source.terminals;
  else delete target.terminals;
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
