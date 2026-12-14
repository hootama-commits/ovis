import type { Delivered, FapError, JsonObject, Link } from "../../../../packages/fap-link/link.ts";
import type { HostSocketFrame, SocketErrorCode, SocketErrorData, SocketHello, Unavailable } from "../../../../packages/fap-link/socket.ts";
import { OFFERED, READ_OFFERED, RETRY } from "./ops.ts";
import { LinkError } from "./pipe-link.ts";

/** What the core hands a socket's owner: the socket, seen through these four. */
export interface OwnedSocket {
  send(raw: string): number;
  getBufferedAmount(): number;
  close(code?: number, reason?: string): void;
}

export const LIMITS = {
  /** one frame from the browser, the mux's default message size */
  inBytes: 1_048_576,
  /** one frame to the browser: half the socket's hard budget, so one frame behind a full backlog still fits */
  outBytes: 524_288,
  /** a frame waits while the socket holds this much unsent */
  backlogBytes: 262_144,
  /** how long a frame may wait for room before the socket is taken for stalled (4008) */
  stallMs: 30_000,
  pending: 64,
  subscriptions: 64,
  /** credit a browser may hold for one stream */
  creditCap: 1024,
  /** bytes waiting to be sent past which the socket is taken for stalled (4008) */
  queuedBytes: 2 * 1_048_576,
  /** how deeply a frame's params may nest */
  depth: 32,
  /**
   * upstream streams open at once on this host, across its sockets: each holds up to the spec's credit window (64
   * events) of what the browser has not read yet, so their number bounds that memory
   */
  hostStreams: 64,
} as const;

/** Upstream streams open now on this host (LIMITS.hostStreams). */
let hostStreams = 0;

const UNAVAILABLE: ReadonlySet<string> = new Set<Unavailable>(["bad_command", "not_installed", "runtime_missing", "start_failed", "link_serve_missing", "hello_failed", "link_version"]);
const SUBSCRIBE_KEYS = new Set(["thread", "from_seq", "from_turn", "replay", "until_idle", "vocabulary"]);
const PROTOCOL_ERROR = 1002;
const STALLED = 4008;

type Frame = { jsonrpc: "2.0"; id?: number; method: string; params: Record<string, unknown> };

const isInteger = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function depthOf(value: unknown, limit: number): number {
  if (typeof value !== "object" || value === null) return 0;
  if (limit <= 0) return Infinity;
  let deepest = 0;
  for (const inner of Object.values(value)) deepest = Math.max(deepest, depthOf(inner, limit - 1));
  return deepest + 1;
}

/** A frame of the subset with exactly its keys and their types, or undefined: anything else is a protocol error. */
function readFrame(raw: string | Buffer): Frame | undefined {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > LIMITS.inBytes) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(value) || value["jsonrpc"] !== "2.0" || typeof value["method"] !== "string" || !isObject(value["params"])) return undefined;
  if (depthOf(value["params"], LIMITS.depth) > LIMITS.depth) return undefined;
  const keys = Object.keys(value);
  const params = value["params"];
  const method = value["method"];
  const notification = method === "credit" || method === "cancel";
  if (keys.some((key) => key !== "jsonrpc" && key !== "method" && key !== "params" && (notification || key !== "id"))) return undefined;
  if (!notification && !isInteger(value["id"], 1)) return undefined;
  const only = (...allowed: string[]) => Object.keys(params).every((key) => allowed.includes(key));
  switch (method) {
    case "hello":
      if (!only("versions") || !Array.isArray(params["versions"]) || params["versions"].length === 0 || !params["versions"].every((v) => isInteger(v, 1))) return undefined;
      break;
    case "call":
      if (!only("op", "params", "env", "env_given") || typeof params["op"] !== "string" || params["op"] === "" || params["op"].length > 128 || !isObject(params["params"])) return undefined;
      break;
    case "subscribe":
      if (!Object.keys(params).every((key) => SUBSCRIBE_KEYS.has(key)) || typeof params["thread"] !== "string" || params["thread"] === "") return undefined;
      if (params["from_seq"] !== undefined && !isInteger(params["from_seq"], 0)) return undefined;
      if (params["from_turn"] !== undefined && typeof params["from_turn"] !== "string") return undefined;
      if (params["replay"] !== undefined && typeof params["replay"] !== "boolean") return undefined;
      if (params["until_idle"] !== undefined && typeof params["until_idle"] !== "boolean") return undefined;
      if (params["vocabulary"] !== undefined && params["vocabulary"] !== 1 && params["vocabulary"] !== 2) return undefined;
      break;
    case "credit":
      if (!only("sub", "n") || !isInteger(params["sub"], 1) || !isInteger(params["n"], 1)) return undefined;
      break;
    case "cancel":
      if (!only("id") || !isInteger(params["id"], 1)) return undefined;
      break;
    default:
      return undefined;
  }
  return value as Frame;
}

interface Stream {
  readonly stop: AbortController;
  credit: number;
  wake?: (() => void) | undefined;
  /** cancelled by the browser: nothing more is sent for it, but its slot is held until the link has let it go */
  cancelled?: true;
}

interface Call {
  readonly stop: AbortController;
  cancelled?: true;
}

export type SessionMode = "operate" | "read";
export type SessionLimits = Partial<Record<keyof typeof LIMITS, number>>;
export interface SessionOptions {
  readonly limits?: SessionLimits;
  readonly mode?: SessionMode;
}

function isSessionOptions(value: SessionLimits | SessionOptions | undefined): value is SessionOptions {
  return value !== undefined && ("limits" in value || "mode" in value);
}

/**
 * One /ws/fap socket in front of the host's Link. It takes the frames of the subset and nothing else (a frame out of
 * grammar, out of order or too large closes the socket 1002), refuses what a browser may not ask (102: env, an op that
 * is not offered, or `all_scope` expansion in read mode), answers each call with what the Link answered, and pulls a
 * stream's next event only while the browser has credit and the socket has room. Closing it stops every call's wait and
 * every stream; the work a call started goes on in the child, as the spec's cancel says.
 */
export function createSession(link: Link, limitsOrOptions?: SessionLimits | SessionOptions): { bind(socket: OwnedSocket): void; message(raw: string | Buffer): void; close(code?: number, reason?: string): void } {
  const options: SessionOptions = isSessionOptions(limitsOrOptions) ? limitsOrOptions : (limitsOrOptions === undefined ? {} : { limits: limitsOrOptions });
  const bound = { ...LIMITS, ...options.limits };
  const mode: SessionMode = options.mode ?? "operate";
  const allowedOps = mode === "read" ? READ_OFFERED : OFFERED;
  let socket: OwnedSocket | undefined;
  let closed = false;
  let lastId = 0;
  let offered: SocketHello | undefined;
  let greeting: Promise<void> | undefined;
  const calls = new Map<number, Call>();
  const streams = new Map<number, Stream>();
  let sending: Promise<void> = Promise.resolve();
  let queued = 0;

  const close = (code = 1000, reason = "Closed") => {
    if (closed) return;
    closed = true;
    for (const call of calls.values()) call.stop.abort();
    calls.clear();
    for (const stream of streams.values()) { stream.stop.abort(); stream.wake?.(); }
    streams.clear();
    socket?.close(code, reason);
  };

  /** Sends frames in order, each once the socket holds less than the backlog bound; one that waits past stallMs ends the socket. */
  const send = (frame: HostSocketFrame) => {
    if (closed) return;
    const raw = JSON.stringify(frame);
    const bytes = Buffer.byteLength(raw);
    queued += bytes;
    if (queued > bound.queuedBytes) { close(STALLED, "agent link output stalled"); return; }
    sending = sending.then(async () => {
      try {
        if (closed || socket === undefined) return;
        const started = Date.now();
        while (socket.getBufferedAmount() > bound.backlogBytes) {
          if (closed) return;
          if (Date.now() - started > bound.stallMs) { close(STALLED, "agent link output stalled"); return; }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!closed && socket.send(raw) === 0) close(STALLED, "agent link output delivery failed");
      } finally {
        queued -= bytes;
      }
    });
  };

  const refuse = (id: number, code: SocketErrorCode, message: string, data?: SocketErrorData) =>
    send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });

  const answer = (id: number, result: JsonObject) => {
    const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (bytes > bound.outBytes) refuse(id, 104, "The answer is larger than one frame may be: ask for less.", { limit: "bytes", bytes });
    else send({ jsonrpc: "2.0", id, result: result as never });
  };

  const hello = async (id: number, versions: number[]) => {
    if (!versions.includes(1)) {
      refuse(id, 3, "This host speaks link version 1 only.", { versions: [1] });
      await sending;
      close(1000, "No shared link version");
      return;
    }
    try {
      const host = await link.hello();
      if ("legacy" in host) throw new LinkError({ code: "unsupported", message: "The agent host is too old.", details: { reason: "hello_failed" } });
      const access: SocketHello["access"] = mode === "read" ? "read" : (host.access === "full" ? "operate" : host.access);
      offered = { ...host, ops: host.ops.filter((op) => allowedOps.has(op)), access, wire: 1 };
      answer(id, offered as unknown as JsonObject);
    } catch (error) {
      const said = error instanceof LinkError ? error.error.details?.["reason"] : undefined;
      const reason = (typeof said === "string" && UNAVAILABLE.has(said) ? said : "hello_failed") as Unavailable;
      const detail = error instanceof LinkError ? error.error.details?.["detail"] : undefined;
      refuse(id, 101, "This PC has no agent link to offer right now.", { reason, ...(typeof detail === "string" ? { detail: detail.slice(0, 512) } : {}) });
      await sending;
      close(1000, "No agent link");
    }
  };

  const call = async (id: number, params: Record<string, unknown>) => {
    for (const field of ["env", "env_given"] as const) {
      if (field in params) { refuse(id, 102, `This socket hands no environment to the agent host: leave ${field} out.`, { field }); return; }
    }
    const op = params["op"] as string;
    if (!allowedOps.has(op) || !(offered?.ops.includes(op) ?? false)) { refuse(id, 102, `${op} is not offered on this socket.`, { op }); return; }
    const callParams = params["params"] as JsonObject;
    if (mode === "read" && Object.hasOwn(callParams, "all_scope") && callParams["all_scope"] !== false) {
      refuse(id, 102, "Read-only mode is limited to workspace scope: leave all_scope out.", { field: "all_scope" });
      return;
    }
    if (calls.size >= bound.pending) { refuse(id, 103, "Too many calls are waiting on this socket.", { limit: "pending" }); return; }
    if (closed) return;
    const call: Call = { stop: new AbortController() };
    calls.set(id, call);
    let result: unknown;
    try {
      result = await link.call(op, callParams, { signal: call.stop.signal });
    } catch {
      // a link that throws gives no proof the call was never sent: a write may have run
      result = RETRY[op] === "read"
        ? { kind: "error", error: { code: "device_unavailable", message: "The agent link failed this call.", details: { reason: "link_lost" } } }
        : {
            kind: "error",
            error: {
              code: "device_unavailable",
              message: "The agent link failed this call after it may have run: read the thread before calling again.",
              details: { reason: "delivery_unknown", prior_effect: true, link: { phase: "unanswered" } },
            },
          };
    } finally {
      // the slot is free only once the link has let the call go, cancelled or not
      if (calls.get(id) === call) calls.delete(id);
    }
    if (call.cancelled || closed) return;
    answer(id, result as JsonObject);
  };

  const subscribe = async (id: number, params: Record<string, unknown>) => {
    if (closed) return;
    if (streams.size >= bound.subscriptions) { refuse(id, 103, "Too many streams are open on this socket.", { limit: "subscriptions" }); return; }
    const stream: Stream = { stop: new AbortController(), credit: 0 };
    streams.set(id, stream);
    send({ jsonrpc: "2.0", id, result: { sub: id } });
    let ended = false;
    const end = (error?: FapError) => {
      if (ended || stream.cancelled) return;
      ended = true;
      send({ jsonrpc: "2.0", method: "end", params: { sub: id, ...(error === undefined ? {} : { error }) } });
    };
    // the upstream stream opens only once the browser has granted credit: one it never reads holds nothing on the host
    let values: AsyncIterator<Delivered> | undefined;
    let counted = false;
    try {
      while (!stream.cancelled && !ended && !closed) {
        if (queued > bound.backlogBytes) {
          await sending;
          continue;
        }
        if (stream.credit === 0) {
          await new Promise<void>((resolve) => { stream.wake = resolve; });
          stream.wake = undefined;
          continue;
        }
        if (values === undefined) {
          if (hostStreams >= bound.hostStreams) {
            end({ code: "device_unavailable", message: "Too many agent streams are open on this PC: close one and subscribe again.", details: { reason: "busy", limit: "host_streams" } });
            break;
          }
          hostStreams += 1;
          counted = true;
          values = link.subscribe({ ...(params as { thread: string }), signal: stream.stop.signal })[Symbol.asyncIterator]();
        }
        const next = await values.next();
        if (stream.cancelled || closed) break;
        // streams that pulled at once wait here for the queue to drain, so together they cannot pass its byte cap
        while (queued > bound.backlogBytes && !closed) await sending;
        if (stream.cancelled || closed) break;
        if (next.done) { end(); break; }
        const event: Delivered = next.value;
        const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { sub: id, event } }));
        if (bytes > bound.outBytes) {
          end({ code: "device_unavailable", message: "One event of this stream is larger than a frame may be: read that turn with thread_read.", details: { reason: "too_large", seq: "seq" in event && typeof event.seq === "number" ? event.seq : null } });
          break;
        }
        stream.credit -= 1;
        send({ jsonrpc: "2.0", method: "event", params: { sub: id, event } });
      }
    } catch (error) {
      end(error instanceof LinkError ? error.error : { code: "device_unavailable", message: "The link to the agent host was lost.", details: { reason: "link_lost" } });
    } finally {
      await values?.return?.();
      if (counted) hostStreams -= 1;
      // the slot is free only once the link has let the stream go
      if (streams.get(id) === stream) streams.delete(id);
    }
  };

  return {
    bind(owned) {
      socket = owned;
      if (closed) owned.close(1000, "Closed");
    },

    message(raw) {
      if (closed) return;
      const frame = readFrame(raw);
      const isRequest = frame !== undefined && frame.method !== "credit" && frame.method !== "cancel";
      // a request goes only after hello is answered: one sent before that (or before hello) is out of order, so nothing a
      // socket sends can reach the link before it has been let in and the link has answered it
      const outOfOrder = frame !== undefined && (frame.method === "hello" ? greeting !== undefined : offered === undefined);
      if (frame === undefined || outOfOrder || (isRequest && (frame.id as number) <= lastId)) {
        close(PROTOCOL_ERROR, "Not a frame of the agent link");
        return;
      }
      if (isRequest) lastId = frame.id as number;
      const { params } = frame;
      switch (frame.method) {
        case "hello":
          greeting = hello(frame.id as number, params["versions"] as number[]);
          return;
        // hello is answered by now (the order check above), so a request starts at once and a cancel right after it finds it
        case "call":
          void call(frame.id as number, params);
          return;
        case "subscribe":
          void subscribe(frame.id as number, params);
          return;
        case "credit": {
          const stream = streams.get(params["sub"] as number);
          if (stream === undefined) return;
          stream.credit = Math.min(bound.creditCap, stream.credit + (params["n"] as number));
          stream.wake?.();
          return;
        }
        case "cancel": {
          const id = params["id"] as number;
          const waiting = calls.get(id);
          if (waiting !== undefined) { waiting.cancelled = true; waiting.stop.abort(); return; }
          const stream = streams.get(id);
          if (stream !== undefined) { stream.cancelled = true; stream.stop.abort(); stream.wake?.(); }
          return;
        }
      }
    },

    close,
  };
}
