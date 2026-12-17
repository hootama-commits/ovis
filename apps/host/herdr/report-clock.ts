import type { SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import type { AgentSessionInfo } from "../../../packages/protocol/runtime-api.ts";

/**
 * One clock for every read of herdr's agent report for a pane: when this process asked, and when herdr's answer arrived.
 */
let clock = 0;
export const reportClock = (): number => ++clock;

/** One read of herdr's agent record for a pane: its report as herdr gave it, and when this process asked and had the answer. */
export type ReportRead = { readonly startedAt: number; readonly endedAt: number; readonly report: AgentSessionInfo | null };

type Follower = (read: ReportRead) => boolean;

/**
 * The owner of one pane's report evidence: every read of herdr's report for the pane, told the moment herdr answers it, in
 * that order, to everything that follows the pane. The latest reads stay for a follower that starts later (follow).
 */
type Pane = { reads: ReportRead[]; dropped?: ReportRead; followers: Set<Follower>; goneAt?: number; lastAt: number };
const panes = new Map<string, Pane>();
const KEPT_READS = 256;

const paneOf = (paneId: string): Pane => {
  let pane = panes.get(paneId);
  if (!pane) panes.set(paneId, pane = { reads: [], followers: new Set(), lastAt: 0 });
  return pane;
};

/** A read of herdr's report for the pane, told the moment its answer arrived. */
export function tellReport(paneId: string, read: ReportRead): void {
  const pane = paneOf(paneId);
  pane.lastAt = read.endedAt;
  pane.reads.push(read);
  const dropped = pane.reads.length > KEPT_READS ? pane.reads.shift() : undefined;
  if (dropped) pane.dropped = dropped;
  for (const follower of pane.followers) if (!follower(read)) pane.followers.delete(follower);
}

/**
 * herdr's snapshot, asked and answered on the report clock: each pane's report in it (or none) is a read of that pane's
 * report, told as the answer arrives, before any status processing that may outlast or drop it. A pane missing from the
 * answer, asked after anything the pane was last told, is gone: its kept reads go, and an ID herdr gives again starts anew
 * (paneGoneAt).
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
    pane.reads = [];
    delete pane.dropped;
    pane.goneAt = startedAt;
  }
  return snapshot;
}

/**
 * Follows the pane from `since`: the kept reads asked at or after it, in order, then every read as it comes. `gap` is told a
 * read asked after `since` that is no longer kept (its answer time), which the follower cannot judge.
 */
export function followReports(paneId: string, since: number, follower: Follower, gap: (answeredAt: number) => void): void {
  const pane = paneOf(paneId);
  if (pane.dropped && pane.dropped.startedAt >= since) gap(pane.dropped.endedAt);
  for (const read of pane.reads) if (read.startedAt >= since && !follower(read)) return;
  pane.followers.add(follower);
}

/** When herdr's latest snapshot that showed this pane ID gone was asked: what was read before is another pane's. */
export const paneGoneAt = (paneId: string): number => panes.get(paneId)?.goneAt ?? -Infinity;

/** herdr moved the pane under a new ID: what follows it follows the new one. */
export function moveReports(from: string, to: string): void {
  const pane = panes.get(from);
  if (!pane || from === to) return;
  panes.delete(from);
  const target = paneOf(to);
  for (const follower of pane.followers) target.followers.add(follower);
}
