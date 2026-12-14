import type { CommandEnd } from "./claude-command-history.ts";
import type { TaskNotification } from "../common/subagent-detail.ts";

/** an agent id is a file name's part: nothing that could leave the folder */
export const AGENT_ID = /^[A-Za-z0-9_-]+$/;

export type Row = Record<string, unknown>;
export const row = (value: unknown): Row | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : null;
export const stamp = (value: unknown): number | null => { const at = typeof value === "string" ? Date.parse(value) : NaN; return Number.isFinite(at) ? at : null; };

export function taskNotification(content: string): TaskNotification | null {
  const block = content.trim();
  if (!block.startsWith("<task-notification>") || !block.endsWith("</task-notification>")) return null;
  const tag = (name: string): string | null => block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? null;
  const taskId = tag("task-id");
  const raw = tag("status");
  const summary = tag("summary");
  if (taskId === null || !AGENT_ID.test(taskId) || raw === null || summary === null) return null;
  // the answer may quote the closing tag itself: it runs to the last one
  const from = block.indexOf("<result>");
  const to = block.lastIndexOf("</result>");
  return {
    taskId,
    toolUseId: tag("tool-use-id"),
    status: raw === "completed" ? "completed" : raw === "failed" || raw === "error" ? "failed" : "cancelled",
    summary,
    result: from !== -1 && to > from ? block.slice(from + "<result>".length, to).trim() : "",
    agent: summary.startsWith('Agent "'),
  };
}

export function blocksIn(entry: Row): string[] {
  if (entry["type"] === "queue-operation") return entry["operation"] === "enqueue" && typeof entry["content"] === "string" ? [entry["content"]] : [];
  if (entry["type"] === "attachment") {
    const attachment = row(entry["attachment"]);
    return attachment?.["commandMode"] === "task-notification" && typeof attachment["prompt"] === "string" ? [attachment["prompt"]] : [];
  }
  if (entry["type"] !== "user") return [];
  const content = row(entry["message"])?.["content"];
  if (typeof content === "string") return [content];
  // only what the person's side wrote as text: a tool result that quotes a block is not one
  return (Array.isArray(content) ? content : []).flatMap((value) => { const block = row(value); return block?.["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : []; });
}

export function commandEnds(result: Row | null, at: number, notices: readonly TaskNotification[]): CommandEnd[] {
  const ends: CommandEnd[] = [];
  const ids = new Set<string>();
  // TaskStop answers with the task it stopped, KillShell with the shell.
  const stopped = typeof result?.["task_type"] === "string" ? result["task_id"] : result?.["shell_id"];
  if (typeof stopped === "string") { ids.add(stopped); ends.push({ id: stopped, at, status: "cancelled", call: null }); }
  for (const notice of notices) if (!notice.agent && !ids.has(notice.taskId)) { ids.add(notice.taskId); ends.push({ id: notice.taskId, at, status: notice.status, call: notice.toolUseId }); }
  return ends;
}

/**
 * A row naming another session (`session`: the transcript's name) ends none of this one's commands;
 * Claude Code writes `sessionId` on its rows, and a row without one is taken as this session's.
 */
export function commandTerminals(line: string, session: string): CommandEnd[] {
  if (!line.includes("<task-notification>") && !line.includes('"task_id"') && !line.includes('"shell_id"')) return [];
  let entry: Row | null;
  try { entry = row(JSON.parse(line)); } catch { return []; }
  if (entry === null || ("sessionId" in entry && entry["sessionId"] !== session)) return [];
  const at = stamp(entry["timestamp"]);
  if (at === null) return [];
  const content = row(entry["message"])?.["content"];
  const failed = Array.isArray(content) && content.some((value) => { const block = row(value); return block?.["type"] === "tool_result" && block["is_error"] === true; });
  return commandEnds(failed ? null : row(entry["toolUseResult"]), at, blocksIn(entry).flatMap((block) => taskNotification(block) ?? [])).filter((end) => end.id.length <= 300);
}
