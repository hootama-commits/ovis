import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Delivered } from "../../../../packages/fap-link/link.ts";
import { type ChildPipe, spawnLinkServe } from "./link-serve.ts";
import { LinkError, pipeLink } from "./pipe-link.ts";

const fake = fileURLToPath(new URL("./link-serve.fake.ts", import.meta.url));
const UUID = "00000000-0000-7000-8000-0000000000c1";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function start(argv: readonly string[] = [process.execPath, fake], env: Record<string, string> = {}): ChildPipe & { sent(): unknown[] } {
  const dir = mkdtempSync(join(tmpdir(), "fap-pipe-"));
  const record = join(dir, "record.ndjson");
  const child = spawnLinkServe(argv, { env: { ...process.env, FAKE_RECORD: record, ...env }, cwd: dir });
  if ("reason" in child) throw new Error(child.detail);
  dirs.push(dir);
  const sent = () => readFileSync(record, "utf8").trimEnd().split("\n").slice(1).map((line) => JSON.parse(line) as unknown);
  return Object.assign(child, { sent });
}

/** A pipe held in memory: the test sends the host's lines and reads what the link wrote, each write as it happens. */
function memoryPipe() {
  const written: Record<string, unknown>[] = [];
  const writeWaiters: (() => void)[] = [];
  const feed: string[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let killed = false;
  const lines: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        const line = feed.shift();
        if (line !== undefined) { yield line; continue; }
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
  };
  return {
    pipe: {
      async write(line: string) { for (const one of line.split("\n")) written.push(JSON.parse(one) as Record<string, unknown>); for (const resolve of writeWaiters.splice(0)) resolve(); },
      lines,
      async close() { ended = true; wake?.(); },
      kill() { killed = true; ended = true; wake?.(); },
    },
    written,
    /** Resolves once the link has written `count` frames in all. */
    wrote: (count: number) => written.length >= count ? Promise.resolve() : new Promise<void>((resolve) => { const check = () => { if (written.length >= count) resolve(); else writeWaiters.push(check); }; writeWaiters.push(check); }),
    send(frame: unknown) { feed.push(JSON.stringify(frame)); wake?.(); },
    killed: () => killed,
  };
}
const HELLO = { link: 1, ops: ["thread_list", "thread_send"], access: "operate", preset_ceiling: "auto" };

describe("the Link over a pipe held in memory", () => {
  it("writes nothing for a call stopped while hello was pending, and answers it aborted, not reached", async () => {
    const m = memoryPipe();
    const link = pipeLink(m.pipe);
    const stop = new AbortController();
    const answer = link.call("thread_send", { thread: UUID, message: "hi" }, { signal: stop.signal });
    await m.wrote(1);
    stop.abort();
    m.send({ jsonrpc: "2.0", id: 1, result: HELLO });
    expect(await answer).toMatchObject({ kind: "error", error: { details: { reason: "aborted", link: { phase: "not_reached" } } } });
    expect(m.written.map((frame) => frame["method"])).toEqual(["hello"]);
  });

  it("ends the pipe on a call result the spec does not know", async () => {
    const m = memoryPipe();
    const link = pipeLink(m.pipe);
    const answer = link.call("thread_list", {});
    await m.wrote(1);
    m.send({ jsonrpc: "2.0", id: 1, result: HELLO });
    await m.wrote(2);
    m.send({ jsonrpc: "2.0", id: 2, result: {} });
    expect(await answer).toMatchObject({ kind: "error", error: { details: { reason: "link_lost" } } });
    expect(m.killed()).toBe(true);
  });

  it("answers a write the agent host failed after taking it as may-have-run, and a failed read as host_error", async () => {
    const m = memoryPipe();
    const link = pipeLink(m.pipe);
    const write = link.call("thread_send", { thread: UUID, message: "hi" });
    await m.wrote(1);
    m.send({ jsonrpc: "2.0", id: 1, result: HELLO });
    await m.wrote(2);
    m.send({ jsonrpc: "2.0", id: 2, error: { code: 1, message: "turn failed" } });
    expect(await write).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "delivery_unknown", prior_effect: true, output: "turn failed", link: { phase: "unanswered" } } },
    });
    const read = link.call("thread_list", {});
    await m.wrote(3);
    m.send({ jsonrpc: "2.0", id: 3, error: { code: 1, message: "list failed" } });
    const readAnswer = await read;
    expect(readAnswer).toMatchObject({ kind: "error", error: { details: { reason: "host_error", output: "list failed" } } });
    expect(JSON.stringify(readAnswer)).not.toContain("prior_effect");
  });

  it("answers every request on a stalled pipe at once, a write as delivery_unknown", async () => {
    const m = memoryPipe();
    const link = pipeLink(m.pipe, { callMs: 100 });
    const ready = link.hello();
    await m.wrote(1);
    m.send({ jsonrpc: "2.0", id: 1, result: HELLO });
    await ready;
    const write = link.call("thread_send", { thread: UUID, message: "hi", wait_ms: 600_000 });
    const read = link.call("thread_list", {});
    expect(await read).toMatchObject({ kind: "error", error: { details: { reason: "link_lost" } } });
    expect(await write).toMatchObject({ kind: "error", error: { details: { reason: "delivery_unknown", prior_effect: true } } });
    expect(m.killed()).toBe(true);
  });

  it("hands request_answer's digest to link serve unchanged, which refuses a mismatch, and passes its refusal back", async () => {
    const m = memoryPipe();
    const link = pipeLink(m.pipe);
    const answer = link.call("request_answer", { thread: UUID, request_id: "req-1", option_id: "allow_once", digest: "sha256:shown-card" });
    await m.wrote(1);
    m.send({ jsonrpc: "2.0", id: 1, result: { ...HELLO, ops: [...HELLO.ops, "request_answer"] } });
    await m.wrote(2);
    expect(m.written[1]).toMatchObject({
      method: "call",
      params: { op: "request_answer", params: { request_id: "req-1", option_id: "allow_once", digest: "sha256:shown-card" } },
    });
    // the FAP host's check (spec: requests.mdx, request_digest_mismatch) reaches the caller as it said it
    m.send({ jsonrpc: "2.0", id: 2, result: { kind: "error", error: { code: "invalid_arguments", message: "digest", details: { reason: "request_digest_mismatch" } } } });
    expect(await answer).toMatchObject({ kind: "error", error: { code: "invalid_arguments", details: { reason: "request_digest_mismatch" } } });
  });
});

describe("the Link over a link serve child", () => {
  it("round-trips hello, calls and a stream through a child process, and the child ends on close", async () => {
    const child = start();
    const link = pipeLink(child);

    expect(await link.hello()).toMatchObject({ link: 1, ops: ["thread_create", "thread_list", "thread_send"], access: "operate", skill_head: "fake" });
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "ok", threads: [{ thread: UUID, name: "codex-c1" }] });
    // the fake refuses a thread op sent without its selector or env_given, as a host does
    expect(await link.call("thread_send", { thread: UUID, message: "hi" })).toEqual({ kind: "ok", thread: UUID, turn_id: "t0002", status: "queued" });

    const seen: Delivered[] = [];
    for await (const event of link.subscribe({ thread: UUID, replay: true })) seen.push(event);
    expect(seen.map((event) => event.kind)).toEqual(["cursor", "turn_started", "assistant", "turn_ended"]);
    expect(seen[2]).toMatchObject({ seq: 2, text: "héllo 🌍" });

    await link.close();
    expect(await child.exited).toBe(0);
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "error", error: { code: "device_unavailable", details: { reason: "link_closed", link: { phase: "not_reached" } } } });
  });

  it("writes close {} on close, before it ends the pipe", async () => {
    const child = start();
    const link = pipeLink(child);
    await link.hello();
    const sent = child.sent();
    await link.close();
    expect(await child.exited).toBe(0);
    expect(child.sent().slice(sent.length)).toEqual([{ jsonrpc: "2.0", id: 2, method: "close", params: {} }]);
  });

  it("grants 64 right after subscribe, tops up to 64 once 32 are left, and cancels on return()", async () => {
    const child = start();
    const link = pipeLink(child);
    const values = link.subscribe({ thread: "many", replay: true })[Symbol.asyncIterator]();
    for (let read = 0; read < 33; read += 1) expect((await values.next()).done).toBe(false);
    await values.return?.();
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "ok" });
    const frames = child.sent();
    const methods = frames as { method?: string; params?: { n?: number } }[];
    const subscribe = methods.findIndex((frame) => frame.method === "subscribe");
    expect(frames[subscribe]).toEqual({ jsonrpc: "2.0", id: 2, method: "subscribe", params: { thread: "many", replay: true, selector: "bare" } });
    expect(frames[subscribe + 1]).toEqual({ jsonrpc: "2.0", method: "credit", params: { sub: 2, n: 64 } });
    expect(methods.filter((frame) => frame.method === "credit").map((frame) => frame.params?.n)).toEqual([64, 32]);
    expect(frames).toContainEqual({ jsonrpc: "2.0", method: "cancel", params: { id: 2 } });
    await link.close();
  });

  it("keeps a second stream flowing while the first one is not read", async () => {
    const child = start();
    const link = pipeLink(child);
    const paused = link.subscribe({ thread: "many", replay: true })[Symbol.asyncIterator]();
    expect(await paused.next()).toMatchObject({ done: false, value: { kind: "cursor" } });
    const kinds: string[] = [];
    for await (const event of link.subscribe({ thread: UUID, replay: true })) kinds.push(event.kind);
    expect(kinds).toEqual(["cursor", "turn_started", "assistant", "turn_ended"]);
    await paused.return?.();
    await link.close();
  });

  it("answers two next() calls that wait at once, and opens nothing for a signal already aborted", async () => {
    const child = start();
    const link = pipeLink(child);
    const values = link.subscribe({ thread: UUID, replay: true })[Symbol.asyncIterator]();
    const [first, second] = await Promise.all([values.next(), values.next()]);
    expect([first.value?.kind, second.value?.kind]).toEqual(["cursor", "turn_started"]);
    await values.return?.();
    const stop = new AbortController();
    stop.abort();
    expect(await link.subscribe({ thread: "many", signal: stop.signal })[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "ok" });
    expect((child.sent() as { method?: string }[]).filter((frame) => frame.method === "subscribe")).toHaveLength(1);
    await link.close();
  });

  it("ends a stream whose pipe was lost after it opened with link_lost", async () => {
    const child = start();
    const link = pipeLink(child);
    const values = link.subscribe({ thread: "many", replay: true })[Symbol.asyncIterator]();
    expect(await values.next()).toMatchObject({ done: false, value: { kind: "cursor" } });
    child.kill();
    let thrown: unknown;
    try {
      while (!(await values.next()).done) { /* the events already sent are still read */ }
    } catch (error) {
      thrown = error;
    }
    expect((thrown as LinkError).error).toMatchObject({ code: "device_unavailable", details: { reason: "link_lost" } });
    await link.close();
  });

  it("refuses an op the host did not list, naming the host's revision, and keeps serving", async () => {
    const child = start();
    const link = pipeLink(child);
    expect(await link.call("install", { ref: "main" })).toEqual({
      kind: "error", error: { code: "unsupported", message: "The agent host does not answer install.", details: { op: "install", host_revision: "fake" } },
    });
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "ok" });
    await link.close();
    expect(await child.exited).toBe(0);
  });

  it("refuses params that are not an object before anything is sent", async () => {
    const child = start();
    const link = pipeLink(child);
    expect(await link.call("thread_list", [1, 2])).toMatchObject({ kind: "error", error: { code: "invalid_arguments", details: { reason: "params_not_object" } } });
    await link.close();
    expect(await child.exited).toBe(0);
  });

  it("refuses a wait_ms it cannot honour, before anything is sent, and the pipe goes on serving", async () => {
    const child = start();
    const link = pipeLink(child);
    for (const wait_ms of [-1, 1.5, 2 ** 40, "10"]) {
      expect(await link.call("thread_list", { wait_ms })).toMatchObject({ kind: "error", error: { code: "invalid_arguments", details: { field: "wait_ms" } } });
    }
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "ok" });
    expect((child.sent() as { method?: string }[]).filter((frame) => frame.method === "call")).toHaveLength(1);
    await link.close();
  });

  it("answers hello_failed, not reached, when the child ends without a hello", async () => {
    const child = start([process.execPath, "-e", "process.exit(2)"]);
    const link = pipeLink(child);
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "error", error: { code: "device_unavailable", details: { reason: "hello_failed", link: { phase: "not_reached", route: "pipe" } } } });
    await expect(link.hello()).rejects.toBeInstanceOf(LinkError);
    expect(await child.exited).toBe(2);
    await link.close();
  });

  it("refuses a stream asked for on a pipe that already ended, cursor unknown", async () => {
    const child = start();
    const link = pipeLink(child);
    await link.hello();
    child.kill();
    await link.ended;
    let thrown: unknown;
    try {
      for await (const event of link.subscribe({ thread: UUID })) expect(event.kind).toBeString();
    } catch (error) {
      thrown = error;
    }
    expect((thrown as LinkError).error).toMatchObject({ code: "device_unavailable", details: { reason: "cursor_unknown" } });
    await link.close();
  });

  it("takes a pipe that sent nothing back for a call's whole deadline for stalled, and ends it", async () => {
    const child = start([process.execPath, fake], { FAKE_MODE: "stall" });
    const link = pipeLink(child, { callMs: 300 });
    await link.hello();
    expect(await link.call("thread_list", {})).toMatchObject({ kind: "error", error: { details: { reason: "link_lost", link: { phase: "unanswered" } } } });
    await link.ended;
    expect(await link.call("thread_send", { thread: UUID, message: "x" })).toMatchObject({ kind: "error", error: { details: { reason: "not_sent", link: { phase: "not_reached" } } } });
    expect(await child.exited).not.toBe(0);
    await link.close();
  });
});
