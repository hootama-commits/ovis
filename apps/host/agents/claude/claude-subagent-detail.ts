import { closeSync } from "node:fs";
import { basename } from "node:path";
import { AGENT_ID, row, stamp, type Row } from "./claude-command-ends.ts";
import { MAX_META_BYTES, iso, text } from "./claude-subagents.ts";
import type { PaneBackgroundAgentDetail } from "../../../../packages/protocol/protocol.ts";
import { DETAIL_LIMITS, fitDetail, type DetailEvent, type DetailRefusal } from "../common/subagent-detail.ts";
import { intact, openIn, plain, readAt, sessionFolder, stillThere } from "./claude-subagent-files.ts";

/**
 * GET /api/pane/background-agent: what one subagent's own transcript holds, for a reader who opens
 * it while it runs (packages/protocol/protocol.ts PaneBackgroundAgentDetail). A read of its own, apart from
 * the scanner (claude-subagents.ts): the scanner keeps counts and status for every agent of every Claude pane and
 * carries no prompt or tool argument; this reads one agent's two files once, on request, and
 * keeps nothing. Bounded: the meta file at MAX_META_BYTES, the transcript at
 * DETAIL_LIMITS.max_read_bytes in all, in two reads that never overlap (its first
 * DETAIL_HEAD_BYTES, where the dispatch prompt is, and its last DETAIL_TAIL_BYTES, the recent
 * activity, the byte before which says whether the window starts a record), a record at
 * DETAIL_RECORD_BYTES, the answer at DETAIL_LIMITS.max_events events and max_output_bytes of text.
 * A record a window cuts, one over its size and a line that is no record are skipped and said
 * (`incomplete`), never guessed at: a dispatch that cannot be read is no prompt, and a later
 * instruction is not taken for it. What the windows left out, the events dropped for the cap and
 * the text left out for its budget are said (`truncated`). Only the prompt the agent was
 * dispatched with, its prose and its tool calls (name and arguments) are read: no tool result,
 * no thinking, no image, nothing from a screen.
 *
 * The files are `<store>/<session>/subagents/agent-<id>.meta.json` and `agent-<id>.jsonl`, the
 * store being the real folder of the session's own transcript. The id is a plain word of at most
 * DETAIL_ID_LENGTH, so it names nothing outside that folder. Each folder on the way is a folder
 * and no link, looked at before the files are opened and again after they are read, and must be
 * the same folder both times. Where the kernel names an open descriptor's file (Linux's
 * /proc/self/fd), the subagents folder is opened itself and the files are opened inside that open
 * folder, and each descriptor's own path must be the one expected: a folder on the way swapped for
 * a link, or moved away, between the look and the read, is refused, whatever was opened. Elsewhere
 * the looks before and after stand for it. A file is opened only as a plain file that is no link,
 * and the descriptor read is checked to be the file that was looked at.
 *
 * A file there is the agent's only when it says so: its meta file names an agent type, and every
 * record of its transcript is a sidechain's of this session and of this agent (Claude Code writes
 * `isSidechain`, `sessionId` and `agentId` on each). A file that says otherwise is no agent of the
 * session's; nothing of it is answered.
 */
const DETAIL_HEAD_BYTES = 64 * 1024;
const DETAIL_TAIL_BYTES = DETAIL_LIMITS.max_read_bytes - DETAIL_HEAD_BYTES;
const DETAIL_RECORD_BYTES = 64 * 1024;
const DETAIL_ID_LENGTH = 128;

/** Whether `id` can name a subagent's files: the scanner's word, and no longer than DETAIL_ID_LENGTH. */
export const validDetailId = (id: string): boolean => id.length > 0 && id.length <= DETAIL_ID_LENGTH && AGENT_ID.test(id);

function userText(entry: Row): string | null {
  const content = row(entry["message"])?.["content"];
  if (typeof content === "string") return content.trim().length > 0 ? content : null;
  if (!Array.isArray(content) || content.some((block) => row(block)?.["type"] === "tool_result")) return null;
  const parts = content.flatMap((block) => { const part = row(block); return part?.["type"] === "text" && typeof part["text"] === "string" ? [part["text"]] : []; });
  const joined = parts.join("\n");
  return joined.trim().length > 0 ? joined : null;
}

/**
 * `foreign`: a record says it is another session's or another agent's,
 * or no sidechain's; then the file is not this agent's, and nothing of it may be answered.
 */
function readDetailRecords(fd: number, size: number, sessionId: string, agentId: string): { prompt: string | null; events: DetailEvent[]; truncated: boolean; incomplete: boolean; foreign: boolean } {
  const gap = size > DETAIL_LIMITS.max_read_bytes;
  let incomplete = false;
  let foreign = false;
  let prompt: string | null = null;
  let dispatchOpen = true;
  const events: DetailEvent[] = [];
  const skipped = (promptable: boolean): void => {
    incomplete = true;
    if (promptable) dispatchOpen = false;
  };
  const take = (chunk: Buffer, from: number, to: number, promptable: boolean): void => {
    for (const line of chunk.subarray(from, to).toString("utf8").split("\n")) {
      if (line.length === 0) continue;
      if (Buffer.byteLength(line, "utf8") > DETAIL_RECORD_BYTES) { skipped(promptable); continue; }
      let entry: Row | null;
      try { entry = row(JSON.parse(line)); } catch { skipped(promptable); continue; }
      if (entry === null) { skipped(promptable); continue; }
      const content = entry["type"] === "user" || entry["type"] === "assistant";
      // Claude Code marks every record of a subagent's file as the sidechain of its session and agent
      const declared = entry["isSidechain"] === false || ("sessionId" in entry && entry["sessionId"] !== sessionId) || ("agentId" in entry && entry["agentId"] !== agentId);
      if (declared || (content && (entry["isSidechain"] !== true || entry["sessionId"] !== sessionId || entry["agentId"] !== agentId))) { foreign = true; return; }
      const at = iso(stamp(entry["timestamp"]));
      if (entry["type"] === "user") {
        if (promptable && dispatchOpen && entry["isMeta"] !== true && entry["isCompactSummary"] !== true) { prompt = userText(entry); dispatchOpen = false; }
        continue;
      }
      if (entry["type"] !== "assistant") continue;
      const blocks = row(entry["message"])?.["content"];
      for (const value of Array.isArray(blocks) ? blocks : []) {
        const block = row(value);
        if (block === null) continue;
        if (block["type"] === "text" && typeof block["text"] === "string" && block["text"].trim().length > 0) events.push({ kind: "text", text: block["text"], at });
        else if (block["type"] === "tool_use" && typeof block["name"] === "string" && block["name"].length > 0) {
          const input = block["input"];
          events.push({ kind: "tool", text: `${block["name"].trim()} ${input === undefined ? "{}" : JSON.stringify(input)}`, at });
        }
      }
    }
  };
  const complete = (chunk: Buffer, start: number, promptable: boolean): void => {
    const end = chunk.lastIndexOf(0x0a) + 1;
    if (end > start && !foreign) take(chunk, start, end, promptable);
    if (end < chunk.length) skipped(promptable);
  };
  if (!gap) complete(readAt(fd, 0, size), 0, true);
  else {
    complete(readAt(fd, 0, DETAIL_HEAD_BYTES), 0, true);
    const from = size - DETAIL_TAIL_BYTES;
    const tail = readAt(fd, from, DETAIL_TAIL_BYTES);
    let start = 1;
    if (tail[0] !== 0x0a) {
      const newline = tail.indexOf(0x0a);
      incomplete = true;
      start = newline === -1 ? tail.length : newline + 1;
    }
    if (!foreign) complete(tail, start, false);
  }
  return { prompt, events, truncated: gap, incomplete, foreign };
}

export function backgroundAgentDetail(parentPath: string, agentId: string): { detail: Omit<PaneBackgroundAgentDetail, "server_time"> } | { refusal: DetailRefusal } {
  if (!validDetailId(agentId) || plain(parentPath) === null) return { refusal: "unavailable" };
  const sessionId = basename(parentPath, ".jsonl");
  const folder = sessionFolder(parentPath);
  if (typeof folder === "string") return { refusal: folder };
  try {
    const meta = openIn(folder, `agent-${agentId}.meta.json`, MAX_META_BYTES);
    if (typeof meta === "string") return { refusal: meta };
    // a read that fails, or a file moved or replaced while it was read, is a store not readable now; a meta file
    // being written says nothing of the agent yet, and one that names no agent type is no subagent's
    let bytes: Buffer;
    try { bytes = readAt(meta.fd, 0, meta.size); if (!stillThere(meta)) return { refusal: "unavailable" }; } catch { return { refusal: "unavailable" }; } finally { closeSync(meta.fd); }
    let record: Row | null;
    try { record = row(JSON.parse(bytes.toString("utf8"))); } catch { record = null; }
    if (record === null || text(record["agentType"]) === null) return { refusal: "not_found" };
    const file = openIn(folder, `agent-${agentId}.jsonl`);
    if (typeof file === "string") return { refusal: file };
    let read: ReturnType<typeof readDetailRecords>;
    try {
      read = readDetailRecords(file.fd, file.size, sessionId, agentId);
      if (!stillThere(file)) return { refusal: "unavailable" };
    } catch { return { refusal: "unavailable" }; } finally { closeSync(file.fd); }
    // a folder on the way replaced while it was read: what was read may be another folder's
    if (!intact(folder)) return { refusal: "unavailable" };
    if (read.foreign) return { refusal: "not_found" };
    const { prompt, events, truncated } = fitDetail(read.prompt, read.events, read.truncated);
    return {
      detail: {
        agent_id: agentId,
        session_id: sessionId,
        title: text(record["description"]) ?? text(record["name"]),
        agent: text(record["agentType"]),
        prompt,
        events,
        truncated,
        incomplete: read.incomplete,
        limits: DETAIL_LIMITS,
      },
    };
  } finally { if (folder.fd !== null) closeSync(folder.fd); }
}
