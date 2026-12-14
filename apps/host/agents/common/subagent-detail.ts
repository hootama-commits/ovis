import type { PaneBackgroundAgentDetail } from "../../../../packages/protocol/protocol.ts";

export interface TaskNotification {
  taskId: string;
  toolUseId: string | null;
  status: "completed" | "failed" | "cancelled";
  summary: string;
  result: string;
  /** whether it is a subagent's: a background command and a monitor use the same block */
  agent: boolean;
}

export interface SubagentDetail {
  title: string | null;
  agent: string | null;
}

export const DETAIL_LIMITS: PaneBackgroundAgentDetail["limits"] = Object.freeze({ max_read_bytes: 256 * 1024, max_output_bytes: 128 * 1024, max_events: 128 });

export type DetailRefusal = "not_found" | "unavailable";

export type DetailEvent = PaneBackgroundAgentDetail["events"][number];

function cut(text: string, max: number): string {
  return Buffer.from(text, "utf8").subarray(0, max).toString("utf8").replace(/\uFFFD+$/, "");
}

export function fitDetail(prompt: string | null, events: DetailEvent[], truncated: boolean): { prompt: string | null; events: DetailEvent[]; truncated: boolean } {
  if (events.length > DETAIL_LIMITS.max_events) { events = events.slice(-DETAIL_LIMITS.max_events); truncated = true; }
  let left = DETAIL_LIMITS.max_output_bytes;
  if (prompt !== null && Buffer.byteLength(prompt, "utf8") > left) { prompt = cut(prompt, left); truncated = true; }
  if (prompt !== null) left -= Buffer.byteLength(prompt, "utf8");
  let first = events.length;
  while (first > 0) {
    const bytes = Buffer.byteLength(events[first - 1]!.text, "utf8");
    if (bytes > left) break;
    left -= bytes;
    first -= 1;
  }
  if (first > 0) { events = events.slice(first); truncated = true; }
  return { prompt, events, truncated };
}
