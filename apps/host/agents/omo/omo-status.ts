/**
 * herdr reports nothing for an OmO pane: OmO runs its claude child without the user's settings, so
 * herdr's hook never runs in it, and the pane reads `claude/idle` through a whole turn with no
 * status event (#286: three panes watched for three minutes, no frame).
 *
 * OmO appends to the session file of the session the pane holds (omo.ts finds it) as a turn
 * goes: a turn is running after a user message, a tool result, an assistant message that
 * stopped for a tool, or one of the runtime's own messages that start a turn (a finished
 * background task, a monitor, a goal continuation); it is over after an assistant message that
 * stopped for good. Measured over 40 session files: each of 492 such runtime messages written at
 * rest was followed by an assistant message, a median of 5 s later, so the message itself is the
 * start. An answer that ended in an error ends the turn too: OmO may retry (the next
 * answer followed 2, 4, 8 and 16 s later), but nothing it writes tells a retry from giving up.
 * Its `senpi.hooks.stop-state` record follows 2 ms after an error either way (350 of them were
 * followed by a retry), and is held back while a background task runs, so waiting for it kept a
 * pane at RUN for good.
 *
 * A question OmO asks the user (omo-ask.ts) holds the pane at INPUT while it is open, whatever the
 * turn does: one that waits for its answer stopped the turn for a tool (RUN until now), and one
 * that does not wait lets the turn go on or end (RUN or DONE until now) with the question still
 * open over the input box.
 *
 * An OmO Ovis started tells, through its extension (approvals/omo.ts), when a run began and when it
 * ended for good, which is how a failure OmO retries is told from one it gave up on: while a run it
 * told began has not ended, the file's rest is not the turn's end. Only the rest is held, and for at
 * most a minute of it (RUN_HOLD_MS), so a run whose end is never told (the relay failed, OmO was
 * killed) is still over by the file's word: the file stays the status's source.
 *
 * The status replaces herdr's for the pane before CompletionTracker sees it, in status events and
 * in snapshots alike, under the one identity `omo`: herdr has named such a pane `pi` and `claude`
 * by turns, and a finish is matched by identity.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { OmoLine } from "../common/omo-records.ts";
export { readOmoLines as readLines, type OmoLine } from "../common/omo-records.ts";

import { OmoStatus, type OmoStatusDeps, type OmoTurn } from "../common/line-status.ts";
import { omoAsksAfter } from "../common/omo-ask.ts";
import { omoDetachedAfter } from "../common/omo-detached.ts";
import { omoJobsAfter } from "../common/omo-jobs.ts";
import { OMO_RUNNING, omoStateDir, type OmoStateOptions } from "./omo-state-dir.ts";
import { processAlive } from "../../platform/process-start.ts";
export { processAlive };
export type { OmoRest, OmoStatus } from "../common/line-status.ts";

const TURN_STARTS = new Set([
  "goal-continuation", "omo-senpi:wake", "senpi-monitor:notification", "senpi-terminal:notification",
  "senpi-codemode:notification", "senpi.todo-owed", "omo-init-deep-advisor:run", "omo-onboarding:bootstrap", "ttsr-injection",
]);

/** what herdr has called an OmO pane: by its engine, or by the claude child it runs */
export const OMO_ALIASES: readonly string[] = ["claude", "pi"];

export function omoTurnAfter(turn: OmoTurn, line: OmoLine): OmoTurn {
  if (!("text" in line) && line.record !== undefined) return omoTurnAfter(turn, { text: line.record });
  const head = "text" in line ? line.text : line.head;
  if ("text" in line && head.startsWith('{"type":"custom"') && head.includes('"customType":"ask-user:settlement"')) {
    try { return { ...turn, asks: omoAsksAfter(turn.asks, JSON.parse(line.text)) }; } catch { return turn; }
  }
  const custom = head.startsWith('{"type":"custom_message"');
  if (!custom && !head.startsWith('{"type":"message"')) return turn;
  let role: unknown, stopReason: unknown, customType: unknown, timestamp: unknown;
  let asks = turn.asks;
  let detached = turn.detached;
  let jobs = turn.jobs;
  if ("text" in line) {
    try {
      const entry = JSON.parse(line.text) as { customType?: unknown; timestamp?: unknown; message?: { role?: unknown; stopReason?: unknown } };
      ({ customType, timestamp } = entry);
      role = entry.message?.role;
      stopReason = entry.message?.stopReason;
      asks = omoAsksAfter(asks, entry);
      detached = omoDetachedAfter(detached ?? [], entry);
      jobs = omoJobsAfter(jobs ?? { running: [], ended: [] }, entry);
    } catch { return turn; }
  } else {
    role = line.head.match(/"role":"(\w+)"/)?.[1];
    stopReason = (line.tail.match(/"stopReason":"(\w+)"/g)?.at(-1) ?? line.head.match(/"stopReason":"(\w+)"/)?.[0])?.match(/:"(\w+)"/)?.[1];
    customType = line.head.match(/"customType":"([^"]+)"/)?.[1];
    timestamp = line.head.match(/"timestamp":"([^"]+)"/)?.[1];
  }
  const parsed = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  const at = Number.isFinite(parsed) ? parsed : turn.at;
  if (custom) return typeof customType === "string" && TURN_STARTS.has(customType) ? { status: "working", at, asks, detached, jobs } : { ...turn, jobs };
  if (role === "assistant") return stopReason === "toolUse" ? { status: "working", at, asks, detached, jobs } : { status: "idle", ...(stopReason === "error" ? { failed: true } : {}), at, asks, detached, jobs };
  return role === "user" || role === "toolResult" ? { status: "working", at, asks, detached, jobs } : { ...turn, asks, detached, jobs };
}

export function omoBackgroundTasks(cwd: string, alive: (pid: number) => boolean = processAlive, options: OmoStateOptions = {}): Map<string, number> {
  const running = new Map<string, number>();
  let dir: string;
  let names: string[];
  // a folder that cannot be resolved (permissions) counts nothing, and picks no other store
  try { dir = join(omoStateDir(cwd, options), "tasks"); names = readdirSync(dir); } catch { return running; }
  for (const name of names.slice(0, 2048)) {
    if (!name.startsWith("st_") || !name.endsWith(".json")) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as { status?: unknown; parent_session_id?: unknown; host_pid?: unknown };
      if (typeof record.status !== "string" || !OMO_RUNNING.has(record.status) || typeof record.parent_session_id !== "string") continue;
      if (typeof record.host_pid === "number" && !alive(record.host_pid)) continue;
      running.set(record.parent_session_id, (running.get(record.parent_session_id) ?? 0) + 1);
    } catch { /* being written, or not a record */ }
  }
  return running;
}

type OmoOwn = "agent" | "aliases" | "turnAfter" | "background";

/**
 * The tracker's OmO composition: the `omo` identity and the names herdr has called its panes by, this file's reducer, and
 * OmO's background-task records, each unless the caller hands in its own.
 */
export function createOmoStatus(deps: Omit<OmoStatusDeps, OmoOwn> & Partial<Pick<OmoStatusDeps, OmoOwn>>): OmoStatus {
  return new OmoStatus({
    ...deps,
    agent: deps.agent ?? "omo",
    aliases: deps.aliases ?? OMO_ALIASES,
    turnAfter: deps.turnAfter ?? omoTurnAfter,
    background: deps.background ?? omoBackgroundTasks,
  });
}
