// A stand-in for `link serve`, written from the public FAP spec (sisyphuslabs/fap at 4a91ea6: docs/protocol/link.mdx
// "Pipe frames" and "Versioning and compatibility", schema/ops.json), run as a child by the bridge tests. It refuses
// what a host refuses: a line that is no frame, a key no frame lists, an id that does not increase, a frame before
// hello or a second hello close the pipe; a call without the selector or env_given its op needs is answered
// invalid_arguments. Environment, read once at start:
//   FAKE_RECORD  a file each line read is appended to, after a first line with the start count and env keys seen
//   FAKE_STATE   a file counting starts; FAKE_FIRST applies on the first start only, FAKE_MODE on every start
//   FAKE_FIRST / FAKE_MODE: "goodbye" answers every call with error 2; "stall" answers no call; "exit_after_call"
//   answers one call and exits 0; "mute" answers nothing, hello included; "linger" ignores SIGTERM and the end of its
//   input, so only SIGKILL ends it; "stall_linger" is both "stall" and "linger"
// A subscription to the thread "many" holds 200 events, sent as credit allows; a cancel drops what is left of one.
// thread_send to the thread "says-not-sent" is answered by the host itself with details.reason "not_sent".
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { HostFrame, JsonObject } from "../../../../packages/fap-link/link.ts";

const record = process.env["FAKE_RECORD"];
const stateFile = process.env["FAKE_STATE"];
const starts = stateFile !== undefined && existsSync(stateFile) ? Number(readFileSync(stateFile, "utf8")) + 1 : 1;
if (stateFile !== undefined) writeFileSync(stateFile, String(starts));
const mode = (starts === 1 ? process.env["FAKE_FIRST"] : undefined) ?? process.env["FAKE_MODE"] ?? "serve";
if (record !== undefined) appendFileSync(record, `${JSON.stringify({ start: starts, env: Object.keys(process.env).sort() })}\n`);

const lingers = mode === "linger" || mode === "stall_linger";
if (lingers) process.on("SIGTERM", () => undefined);

const DEFAULT_OPS = ["thread_create", "thread_list", "thread_send"];
const OPS = process.env["FAKE_OPS"] ? (JSON.parse(process.env["FAKE_OPS"]) as string[]) : DEFAULT_OPS;
const ENV_GIVEN = new Set(["thread_create", "thread_send", "harnesses", "models"]);
const FRAME_KEYS: Record<string, readonly string[]> = {
  hello: ["versions"], call: ["op", "params", "env_given", "env", "selector"], close: [],
  subscribe: ["thread", "from_seq", "from_turn", "replay", "until_idle", "vocabulary", "all_scope", "selector"],
  credit: ["sub", "n"], cancel: ["id"],
};

let lastId = 0;
let greeted = false;
const credit = new Map<number, number>();
const backlog = new Map<number, JsonObject[]>();

const write = (frame: HostFrame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const reply = (id: number, result: JsonObject) => write({ jsonrpc: "2.0", id, result } as HostFrame);
const refuse = (id: number, field: string, reason: string) =>
  reply(id, { kind: "error", error: { code: "invalid_arguments", message: `${field} is ${reason === "missing_field" ? "missing" : "not taken by this op"}`, details: { reason, field } } });

function flush(sub: number): void {
  const queue = backlog.get(sub) ?? [];
  while (queue.length > 0 && (credit.get(sub) ?? 0) > 0) {
    credit.set(sub, (credit.get(sub) ?? 0) - 1);
    const event = queue.shift();
    if (event !== undefined) write({ jsonrpc: "2.0", method: "event", params: { sub, event: event as never } });
  }
  if (queue.length === 0 && backlog.has(sub)) {
    backlog.delete(sub);
    write({ jsonrpc: "2.0", method: "end", params: { sub } });
  }
}

/** Serves one frame; false ends the pipe. */
function serve(line: string): boolean {
  let frame: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  try {
    frame = JSON.parse(line) as typeof frame;
  } catch {
    return false;
  }
  const method = typeof frame.method === "string" ? frame.method : "";
  const keys = FRAME_KEYS[method];
  const params = frame.params as Record<string, unknown> | undefined;
  if (frame.jsonrpc !== "2.0" || keys === undefined || typeof params !== "object" || params === null) return false;
  if (Object.keys(params).some((key) => !keys.includes(key))) return false;
  const isRequest = method !== "credit" && method !== "cancel";
  if (isRequest) {
    if (typeof frame.id !== "number" || !Number.isInteger(frame.id) || frame.id <= lastId) return false;
    lastId = frame.id;
  }
  if (!greeted && method !== "hello") return false;
  if (mode === "mute") return true;
  const id = frame.id as number;
  switch (method) {
    case "hello":
      if (greeted) return false;
      greeted = true;
      if (!Array.isArray(params["versions"]) || !params["versions"].includes(1)) {
        write({ jsonrpc: "2.0", id, error: { code: 3, message: "No shared link version.", data: { versions: [1] } } });
        return false;
      }
      reply(id, { link: 1, ops: OPS, access: "operate", preset_ceiling: "auto", host_id: "00000000-0000-4000-8000-00000000fa11", skill_head: "fake" });
      return true;
    case "call": {
      if (mode === "stall" || mode === "stall_linger") return true;
      if (mode === "goodbye") {
        write({ jsonrpc: "2.0", id, error: { code: 2, message: "The host had said goodbye and ran none of this request: send it on a fresh pipe." } });
        return true;
      }
      const op = String(params["op"]);
      const args = (params["params"] ?? {}) as JsonObject;
      const threadOp = op === "thread_create" || typeof args["thread"] === "string";
      if (ENV_GIVEN.has(op) && params["env_given"] === undefined) refuse(id, "env_given", "missing_field");
      else if (!ENV_GIVEN.has(op) && params["env_given"] !== undefined) refuse(id, "env_given", "unknown_field");
      else if (threadOp && params["selector"] === undefined) refuse(id, "selector", "missing_field");
      else if (!threadOp && params["selector"] !== undefined) refuse(id, "selector", "unknown_field");
      else if (op === "thread_list") reply(id, { kind: "ok", threads: [{ thread: "00000000-0000-7000-8000-0000000000c1", name: "codex-c1" }], start: starts });
      else if (op === "thread_read") reply(id, { kind: "ok", thread: { thread: args["thread"] ?? "00000000-0000-7000-8000-0000000000c1", name: "codex-c1" }, start: starts });
      else if (op === "harnesses") reply(id, { kind: "ok", harnesses: [{ id: "codex" }], start: starts });
      else if (op === "models") reply(id, { kind: "ok", models: [{ id: "gpt-5" }], start: starts });
      else if (op === "sessions") reply(id, { kind: "ok", sessions: [], start: starts });
      else if (op === "thread_config_get") reply(id, { kind: "ok", config: {}, start: starts });
      else if (op === "thread_create") reply(id, { kind: "ok", thread: { thread: "00000000-0000-7000-8000-0000000000c2", name: "codex-c2", status: "running" }, prompt: { turn_id: "t0001", delivery: "new_turn" } });
      else if (op === "thread_send" && args["thread"] === "says-not-sent") reply(id, { kind: "error", error: { code: "device_unavailable", message: "a host's own answer", details: { reason: "not_sent" } } });
      else if (op === "thread_send") reply(id, { kind: "ok", thread: args["thread"] ?? null, turn_id: "t0002", status: "queued" });
      else reply(id, { kind: "error", error: { code: "unsupported", message: `Unknown call "${op}".`, details: { op } } });
      if (mode === "exit_after_call") process.exit(0);
      return true;
    }
    case "subscribe": {
      reply(id, { sub: id });
      if (params["thread"] === "many") {
        backlog.set(id, [{ kind: "cursor", seq: 0 }, ...Array.from({ length: 199 }, (_, i) => ({ kind: "assistant", seq: i + 1, turn_id: "t0001", at: "2026-12-10T00:00:00.000Z", text: `e${i + 1}` }))]);
        credit.set(id, 0);
        return true;
      }
      backlog.set(id, [
        { kind: "cursor", seq: 0 },
        { kind: "turn_started", seq: 1, turn_id: "t0001", at: "2026-12-10T00:00:00.000Z", model: "fake" },
        { kind: "assistant", seq: 2, turn_id: "t0001", at: "2026-12-10T00:00:01.000Z", text: "héllo 🌍" },
        { kind: "turn_ended", seq: 3, turn_id: "t0001", at: "2026-12-10T00:00:02.000Z", status: "success", response: "done" },
      ]);
      credit.set(id, 0);
      return true;
    }
    case "credit": {
      const sub = Number(params["sub"]);
      credit.set(sub, (credit.get(sub) ?? 0) + Number(params["n"]));
      flush(sub);
      return true;
    }
    case "cancel":
      backlog.delete(Number(params["id"]));
      return true;
    case "close":
      reply(id, {});
      return lingers;
    default:
      return false;
  }
}

let rest = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  rest += decoder.decode(chunk, { stream: true });
  let newline: number;
  while ((newline = rest.indexOf("\n")) !== -1) {
    const line = rest.slice(0, newline);
    rest = rest.slice(newline + 1);
    if (record !== undefined) appendFileSync(record, `${line}\n`);
    if (!serve(line)) process.exit(0);
  }
}
if (lingers) setInterval(() => undefined, 1 << 30);
