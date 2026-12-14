/** How a Codex rollout's last turn ended, read from its records. */
import { open } from "node:fs/promises";
import { record, string } from "./codex-transcript-parser.ts";

export type CodexTurnEnd = "failed" | "answered" | "running" | null;

/**
 * How a rollout's last turn stands: `failed` when Codex recorded an error on its end (task_complete), `running` when a
 * turn began after the last end (task_started: a retry whose end is not written yet). An end that names another turn
 * than the one begun last (a sub-agent's) is not this turn's, as the chat reads it (createCodexTranscriptParser).
 */
export function codexTurnEnd(rollout: string): CodexTurnEnd {
  let end: CodexTurnEnd = null;
  let active: string | undefined;
  for (const line of rollout.split("\n")) {
    if (!line.includes('"task_started"') && !line.includes('"task_complete"') && !line.includes('"turn_complete"') && !line.includes('"turn_aborted"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
      const type = entry.payload?.["type"];
      if (entry.type !== "event_msg") continue;
      const turn = string(entry.payload?.["turn_id"]) || undefined;
      if (type === "task_started") { active = turn; end = "running"; continue; }
      if (type !== "task_complete" && type !== "turn_complete" && type !== "turn_aborted") continue;
      const root = string(entry.payload?.["root_turn_id"]) || undefined;
      if (active !== undefined ? turn !== undefined && turn !== active : turn !== undefined && root !== undefined && turn !== root) continue;
      end = type === "task_complete" && string(record(entry.payload?.["error"]).message) !== "" ? "failed" : "answered";
    } catch {}
  }
  return end;
}

export async function codexLastTurnEnd(path: string, tailBytes = 256 * 1024): Promise<CodexTurnEnd> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - tailBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    return codexTurnEnd(buffer.toString("utf8"));
  } finally {
    await handle.close();
  }
}
