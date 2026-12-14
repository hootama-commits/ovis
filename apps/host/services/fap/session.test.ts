import { describe, expect, it } from "bun:test";
import type { Delivered, Hello, Json, Link, Result, SubscribeParams } from "../../../../packages/fap-link/link.ts";
import { LinkError } from "./pipe-link.ts";
import { createSession, type OwnedSocket } from "./session.ts";

const HELLO: Hello = { link: 1, ops: ["thread_list", "thread_send", "install", "session_delete"], access: "full", preset_ceiling: "auto", skill_head: "fake" };

/** A Link held in memory: calls are recorded and answered at once, a stream yields what the test pushes. */
function memoryLink(hello: () => Promise<Hello> = async () => HELLO) {
  const calls: { op: string; params: Json }[] = [];
  const pushed: Delivered[] = [];
  let wake: (() => void) | undefined;
  let pulls = 0;
  let opened = 0;
  const link: Link = {
    hello,
    async call(op, params): Promise<Result> {
      calls.push({ op, params });
      return { kind: "ok", op };
    },
    subscribe(params: SubscribeParams): AsyncIterable<Delivered> {
      opened += 1;
      return {
        [Symbol.asyncIterator]: () => ({
          async next() {
            pulls += 1;
            while (pushed.length === 0) {
              if (params.signal?.aborted) return { done: true, value: undefined };
              await new Promise<void>((resolve) => { wake = resolve; params.signal?.addEventListener("abort", () => resolve(), { once: true }); });
            }
            return { done: false, value: pushed.shift() as Delivered };
          },
        }),
      };
    },
    async close() {},
  };
  return { link, calls, push: (event: Delivered) => { pushed.push(event); wake?.(); }, pulls: () => pulls, opened: () => opened };
}

/** A socket that records what is sent and how it closed; `next()` waits for the next frame sent. */
function memorySocket() {
  const frames: Record<string, unknown>[] = [];
  const waiters: ((frame: Record<string, unknown>) => void)[] = [];
  let closed: { code?: number | undefined; reason?: string | undefined } | undefined;
  const closing: ((value: { code?: number | undefined; reason?: string | undefined }) => void)[] = [];
  const socket: OwnedSocket = {
    send(raw) {
      const frame = JSON.parse(raw) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(frame); else frames.push(frame);
      return raw.length;
    },
    getBufferedAmount: () => 0,
    close(code, reason) { closed = { code, reason }; for (const resolve of closing.splice(0)) resolve(closed); },
  };
  return {
    socket,
    next: () => frames.length > 0 ? Promise.resolve(frames.shift() as Record<string, unknown>) : new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve)),
    closed: () => closed !== undefined ? Promise.resolve(closed) : new Promise<{ code?: number | undefined; reason?: string | undefined }>((resolve) => closing.push(resolve)),
    pending: () => frames.length,
  };
}

const frame = (value: unknown) => JSON.stringify(value);

function open(link = memoryLink(), limits: Parameters<typeof createSession>[1] = {}, wire = memorySocket()) {
  const session = createSession(link.link, limits);
  session.bind(wire.socket);
  return { ...link, ...wire, session };
}

async function greeted(link = memoryLink(), limits: Parameters<typeof createSession>[1] = {}, wire = memorySocket()) {
  const opened = open(link, limits, wire);
  opened.session.message(frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }));
  return { ...opened, hello: await opened.next() };
}

describe("an agent link socket session", () => {
  it("answers hello with the child's hello cut to the offered ops, at most operate, wire 1", async () => {
    const { hello } = await greeted();
    expect(hello).toEqual({ jsonrpc: "2.0", id: 1, result: { ...HELLO, ops: ["thread_list", "thread_send"], access: "operate", wire: 1 } });
  });

  it("answers 101 with the reason when the host has no link, and closes 1000", async () => {
    const { hello, closed } = await greeted(memoryLink(async () => { throw new LinkError({ code: "device_unavailable", message: "x", details: { reason: "not_installed", detail: "/home/u/cli.ts" } }); }));
    expect(hello).toMatchObject({ id: 1, error: { code: 101, data: { reason: "not_installed", detail: "/home/u/cli.ts" } } });
    expect(await closed()).toMatchObject({ code: 1000 });
  });

  it("answers 3 for no shared link version, and closes 1000", async () => {
    const { session, next, closed } = open();
    session.message(frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [2] } }));
    expect(await next()).toMatchObject({ id: 1, error: { code: 3, data: { versions: [1] } } });
    expect(await closed()).toMatchObject({ code: 1000 });
  });

  it("refuses env and env_given with 102 and forwards nothing", async () => {
    const { session, next, calls } = await greeted();
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: {}, env: { A: "b" } } }));
    expect(await next()).toMatchObject({ id: 2, error: { code: 102, data: { field: "env" } } });
    session.message(frame({ jsonrpc: "2.0", id: 3, method: "call", params: { op: "thread_list", params: {}, env_given: true } }));
    expect(await next()).toMatchObject({ id: 3, error: { code: 102, data: { field: "env_given" } } });
    expect(calls).toEqual([]);
  });

  it("refuses an op that is not offered, even one the child lists, and answers an offered one", async () => {
    const { session, next, calls } = await greeted();
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "install", params: {} } }));
    expect(await next()).toMatchObject({ id: 2, error: { code: 102, data: { op: "install" } } });
    session.message(frame({ jsonrpc: "2.0", id: 4, method: "call", params: { op: "session_delete", params: {} } }));
    expect(await next()).toMatchObject({ id: 4, error: { code: 102, data: { op: "session_delete" } } });
    session.message(frame({ jsonrpc: "2.0", id: 5, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await next()).toEqual({ jsonrpc: "2.0", id: 5, result: { kind: "ok", op: "thread_list" } });
    expect(calls).toEqual([{ op: "thread_list", params: {} }]);
  });

  it("answers a write whose link threw as may-have-run, and a read as link_lost", async () => {
    const base = memoryLink();
    const throwing = {
      ...base,
      link: {
        ...base.link,
        async call(op: string, params: Json): Promise<Result> {
          base.calls.push({ op, params });
          throw new Error("link broke after the write went out");
        },
      },
    };
    const { session, next, calls } = await greeted(throwing);
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_send", params: { thread: "t", message: "hi" } } }));
    expect(await next()).toMatchObject({
      id: 2,
      result: { kind: "error", error: { code: "device_unavailable", details: { reason: "delivery_unknown", prior_effect: true, link: { phase: "unanswered" } } } },
    });
    session.message(frame({ jsonrpc: "2.0", id: 3, method: "call", params: { op: "thread_list", params: {} } }));
    const read = await next();
    expect(read).toMatchObject({ id: 3, result: { kind: "error", error: { details: { reason: "link_lost" } } } });
    expect(JSON.stringify(read)).not.toContain("prior_effect");
    expect(calls.map((call) => call.op)).toEqual(["thread_send", "thread_list"]);
  });

  it("closes 1002 on a frame before hello, a second hello, an id that does not increase, an extra key, close, or a binary message", async () => {
    const broken: (string | Buffer)[][] = [
      [frame({ jsonrpc: "2.0", id: 1, method: "call", params: { op: "thread_list", params: {} } })],
      [frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }), frame({ jsonrpc: "2.0", id: 2, method: "hello", params: { versions: [1] } })],
      [frame({ jsonrpc: "2.0", id: 2, method: "hello", params: { versions: [1] } }), frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: {} } })],
      [frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] }, extra: 1 })],
      [frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }), frame({ jsonrpc: "2.0", id: 2, method: "close", params: {} })],
      [frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }), frame({ jsonrpc: "2.0", id: 2, method: "subscribe", params: { thread: "t", selector: "bare" } })],
      [Buffer.from(frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }))],
    ];
    for (const messages of broken) {
      const { session, closed } = open();
      for (const message of messages) session.message(message);
      expect(await closed()).toMatchObject({ code: 1002 });
    }
  });

  it("closes a socket that sends a request before hello is answered, and never lets that request reach the link", async () => {
    let answer: (hello: Hello) => void = () => undefined;
    const slow = memoryLink(() => new Promise<Hello>((resolve) => { answer = resolve; }));
    const { session, closed, calls, pending } = open(slow);
    session.message(frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }));
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await closed()).toMatchObject({ code: 1002 });
    answer(HELLO);
    expect(await slow.link.call("probe", {})).toMatchObject({ kind: "ok" });
    expect(calls).toEqual([{ op: "probe", params: {} }]);
    expect(pending()).toBe(0);
  });

  it("holds a cancelled call's slot until the link lets it go, and does not answer it", async () => {
    let release: (result: Result) => void = () => undefined;
    let answered: Promise<Result> = Promise.resolve({ kind: "ok" });
    const held = memoryLink();
    held.link.call = () => { answered = new Promise<Result>((resolve) => { release = resolve; }); return answered; };
    const { session, next, pending } = await greeted(held);
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: {} } }));
    session.message(frame({ jsonrpc: "2.0", method: "cancel", params: { id: 2 } }));
    held.link.call = () => new Promise<Result>(() => undefined);
    for (let id = 3; id < 66; id += 1) session.message(frame({ jsonrpc: "2.0", id, method: "call", params: { op: "thread_list", params: {} } }));
    session.message(frame({ jsonrpc: "2.0", id: 66, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await next()).toMatchObject({ id: 66, error: { code: 103 } });
    release({ kind: "ok" });
    // the session awaited this answer before the test did, so its own continuation (which lets the slot go) runs first
    await answered;
    session.message(frame({ jsonrpc: "2.0", id: 67, method: "call", params: { op: "thread_list", params: {} } }));
    session.message(frame({ jsonrpc: "2.0", id: 68, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await next()).toMatchObject({ id: 68, error: { code: 103 } });
    expect(pending()).toBe(0);
  });

  it("sends nothing and calls nothing when the socket is closed (a revoke) while hello waits", async () => {
    let answer: (hello: Hello) => void = () => undefined;
    const slow = memoryLink(() => new Promise<Hello>((resolve) => { answer = resolve; }));
    const { session, closed, calls, pending } = open(slow);
    session.message(frame({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }));
    session.close(1008, "Device access revoked");
    expect(await closed()).toMatchObject({ code: 1008 });
    answer(HELLO);
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await slow.link.call("probe", {})).toMatchObject({ kind: "ok" });
    expect(calls).toEqual([{ op: "probe", params: {} }]);
    expect(pending()).toBe(0);
  });

  it("answers 103 past 64 calls waiting", async () => {
    const stuck = memoryLink();
    stuck.link.call = () => new Promise<Result>(() => undefined);
    const { session, next } = await greeted(stuck);
    for (let id = 2; id < 66; id += 1) session.message(frame({ jsonrpc: "2.0", id, method: "call", params: { op: "thread_list", params: {} } }));
    session.message(frame({ jsonrpc: "2.0", id: 66, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await next()).toMatchObject({ id: 66, error: { code: 103, data: { limit: "pending" } } });
  });

  it("closes 1002 on params nested deeper than the socket takes, after hello", async () => {
    const { session, closed, calls } = await greeted();
    const deep = JSON.parse("{\"a\":".repeat(40) + "1" + "}".repeat(40)) as Json;
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: deep } }));
    expect(await closed()).toMatchObject({ code: 1002 });
    expect(calls).toEqual([]);
  });

  it("takes a socket that lets more than queuedBytes wait for stalled, and closes it 4008", async () => {
    let full = false;
    const wire = memorySocket();
    const backedUp = { ...wire, socket: { ...wire.socket, getBufferedAmount: () => full ? Number.MAX_SAFE_INTEGER : 0 } };
    const { session, closed } = await greeted(memoryLink(), { queuedBytes: 4096, stallMs: 60_000 }, backedUp);
    full = true;
    for (let id = 2; id < 80; id += 1) session.message(frame({ jsonrpc: "2.0", id, method: "subscribe", params: { thread: `t${id}` } }));
    expect(await closed()).toMatchObject({ code: 4008 });
  });

  it("sends a stream's events only as the browser grants credit, and nothing after cancel", async () => {
    const { session, next, push, pulls, pending, opened } = await greeted();
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "subscribe", params: { thread: "t", replay: true } }));
    expect(await next()).toEqual({ jsonrpc: "2.0", id: 2, result: { sub: 2 } });
    push({ kind: "cursor", seq: 0 });
    push({ kind: "assistant", seq: 1, turn_id: "t1", at: "2026-01-01T00:00:00Z", text: "a" });
    // no credit yet: the upstream stream is not even opened, so it holds nothing on the host
    expect([opened(), pulls()]).toEqual([0, 0]);
    session.message(frame({ jsonrpc: "2.0", method: "credit", params: { sub: 2, n: 1 } }));
    expect(await next()).toEqual({ jsonrpc: "2.0", method: "event", params: { sub: 2, event: { kind: "cursor", seq: 0 } } });
    session.message(frame({ jsonrpc: "2.0", method: "credit", params: { sub: 2, n: 5 } }));
    expect(await next()).toMatchObject({ method: "event", params: { sub: 2, event: { seq: 1 } } });
    session.message(frame({ jsonrpc: "2.0", method: "cancel", params: { id: 2 } }));
    push({ kind: "assistant", seq: 2, turn_id: "t1", at: "2026-01-01T00:00:01Z", text: "b" });
    session.message(frame({ jsonrpc: "2.0", id: 3, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await next()).toMatchObject({ id: 3, result: { kind: "ok" } });
    expect(pending()).toBe(0);
  });

  it("answers 103 past 64 streams", async () => {
    const { session, next } = await greeted();
    for (let id = 2; id < 66; id += 1) {
      session.message(frame({ jsonrpc: "2.0", id, method: "subscribe", params: { thread: `t${id}` } }));
      expect(await next()).toEqual({ jsonrpc: "2.0", id, result: { sub: id } });
    }
    session.message(frame({ jsonrpc: "2.0", id: 66, method: "subscribe", params: { thread: "t66" } }));
    expect(await next()).toMatchObject({ id: 66, error: { code: 103, data: { limit: "subscriptions" } } });
  });

  it("ends a stream with busy past the host's limit of upstream streams, opened only on credit", async () => {
    const { session, next, opened } = await greeted(memoryLink(), { hostStreams: 1 });
    for (const id of [2, 3]) {
      session.message(frame({ jsonrpc: "2.0", id, method: "subscribe", params: { thread: `t${id}` } }));
      expect(await next()).toEqual({ jsonrpc: "2.0", id, result: { sub: id } });
    }
    expect(opened()).toBe(0);
    session.message(frame({ jsonrpc: "2.0", method: "credit", params: { sub: 2, n: 1 } }));
    session.message(frame({ jsonrpc: "2.0", method: "credit", params: { sub: 3, n: 1 } }));
    expect(await next()).toMatchObject({ method: "end", params: { sub: 3, error: { details: { reason: "busy", limit: "host_streams" } } } });
    expect(opened()).toBe(1);
  });

  it("answers 104 for an answer larger than a frame may be, and goes on answering", async () => {
    const big = memoryLink();
    big.link.call = async (op) => ({ kind: "ok", op, text: "x".repeat(600_000) });
    const { session, next } = await greeted(big);
    session.message(frame({ jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await next()).toMatchObject({ id: 2, error: { code: 104, data: { limit: "bytes" } } });
    big.link.call = async (op) => ({ kind: "ok", op });
    session.message(frame({ jsonrpc: "2.0", id: 3, method: "call", params: { op: "thread_list", params: {} } }));
    expect(await next()).toMatchObject({ id: 3, result: { kind: "ok" } });
  });

  it("caps hello to access read and READ_OFFERED in read mode, refusing write and non-passive ops before link.call", async () => {
    const richHello: Hello = {
      link: 1,
      ops: ["thread_list", "thread_read", "harnesses", "models", "sessions", "thread_config_get", "thread_create", "thread_send", "install", "session_delete"],
      access: "full",
      preset_ceiling: "auto",
      skill_head: "fake",
    };
    const { session, next, hello, calls, push } = await greeted(memoryLink(async () => richHello), { mode: "read" });
    expect(hello).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { ...richHello, ops: ["thread_list", "thread_read", "harnesses"], access: "read", wire: 1 },
    });

    let id = 2;
    for (const op of ["thread_create", "thread_send", "models", "sessions", "thread_config_get", "install", "session_delete"]) {
      session.message(frame({ jsonrpc: "2.0", id, method: "call", params: { op, params: {} } }));
      expect(await next()).toMatchObject({ id, error: { code: 102, data: { op } } });
      id += 1;
    }
    expect(calls).toEqual([]);

    for (const [op, params] of [["thread_list", {}], ["thread_read", { thread: "t1" }], ["harnesses", {}]] as const) {
      session.message(frame({ jsonrpc: "2.0", id, method: "call", params: { op, params } }));
      expect(await next()).toEqual({ jsonrpc: "2.0", id, result: { kind: "ok", op } });
      id += 1;
    }
    expect(calls).toEqual([
      { op: "thread_list", params: {} },
      { op: "thread_read", params: { thread: "t1" } },
      { op: "harnesses", params: {} },
    ]);

    // subscribe stays allowed in read mode (fixed key list, no all_scope)
    session.message(frame({ jsonrpc: "2.0", id, method: "subscribe", params: { thread: "t1", replay: true } }));
    expect(await next()).toEqual({ jsonrpc: "2.0", id, result: { sub: id } });
    push({ kind: "cursor", seq: 0 });
    session.message(frame({ jsonrpc: "2.0", method: "credit", params: { sub: id, n: 1 } }));
    expect(await next()).toEqual({ jsonrpc: "2.0", method: "event", params: { sub: id, event: { kind: "cursor", seq: 0 } } });
  });

  it("refuses all_scope expansion in read mode before link.call while allowing explicit all_scope: false", async () => {
    const richHello: Hello = {
      link: 1,
      ops: ["thread_list", "thread_read", "harnesses"],
      access: "operate",
      preset_ceiling: "auto",
    };
    const { session, next, calls } = await greeted(memoryLink(async () => richHello), { mode: "read" });
    let id = 2;
    for (const [op, badParams] of [
      ["thread_list", { all_scope: true }],
      ["thread_read", { thread: "t1", all_scope: true }],
      ["thread_list", { all_scope: 1 }],
      ["thread_read", { thread: "t1", all_scope: "yes" }],
      ["thread_list", { all_scope: null }],
    ] as const) {
      session.message(frame({ jsonrpc: "2.0", id, method: "call", params: { op, params: badParams } }));
      expect(await next()).toMatchObject({ id, error: { code: 102, data: { field: "all_scope" } } });
      id += 1;
    }
    expect(calls).toEqual([]);

    session.message(frame({ jsonrpc: "2.0", id, method: "call", params: { op: "thread_list", params: { all_scope: false } } }));
    expect(await next()).toEqual({ jsonrpc: "2.0", id, result: { kind: "ok", op: "thread_list" } });
    expect(calls).toEqual([{ op: "thread_list", params: { all_scope: false } }]);
  });
});
