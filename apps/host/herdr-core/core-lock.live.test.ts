import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HcConnection } from "../../../packages/hc/connection.ts";
import { IsolatedCore, stoppedCleanly } from "../../../scripts/test-hc.ts";
import { spawnHcConnect } from "./hc-connect.ts";
import { adapterAddress } from "./pipe.ts";

/**
 * One Ovis server per herdr-core: real servers (apps/host/index.ts), each on a state folder of its own, on one real hc
 * of the test's own (IsolatedCore). Runs only where OVIS_TEST_HC_BIN names an hc.
 */
const bin = process.env["OVIS_TEST_HC_BIN"];
const TEST_MS = 120_000;
const REFUSED = "Another Ovis already serves this herdr-core";

interface Server {
  /** what the server said on stdout and stderr */
  said: () => string;
  /** its origin once it says it listens, or null when it exited first */
  listening: Promise<string | null>;
  exited: Promise<number>;
  kill: (signal: NodeJS.Signals) => Promise<number>;
}

describe.skipIf(!bin || process.platform === "win32")("one Ovis server per herdr-core", () => {
  let core: IsolatedCore;
  const started: Server[] = [];

  beforeEach(async () => {
    core = new IsolatedCore(bin!);
    await core.start();
  }, TEST_MS);

  afterEach(async () => {
    // every server this test started, by the handle it recorded, then the core
    for (const server of started.splice(0)) await server.kill("SIGKILL");
    expect(stoppedCleanly(await core.stop())).toBe(true);
  }, TEST_MS);

  function folder(...parts: string[]): string {
    const path = join(core.root, ...parts);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  }

  /** the real server on the test's core, its state folder `state` as OVIS_STATE_DIR names it, run in `cwd` */
  function serve(state: string, { cwd = core.root, port = "0", hc = bin! }: { cwd?: string; port?: string; hc?: string } = {}): Server {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "index.ts")], {
      cwd,
      env: { ...core.env, HOST: "127.0.0.1", PORT: port, OVIS_STATE_DIR: state, OVIS_RUNTIME: "herdr-core", OVIS_HC_BIN: hc, TMPDIR: core.root, HERDR_TEST_MODE: "unit" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    let text = "";
    const decoder = new TextDecoder();
    const read = async (stream: ReadableStream<Uint8Array>, onText?: () => boolean) => {
      for await (const chunk of stream) {
        text += decoder.decode(chunk, { stream: true });
        if (onText?.()) return;
      }
    };
    void read(child.stderr);
    const origin = () => /^Ovis listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?$/m.exec(text)?.[1];
    // stdout read to its end after the listening line too, so the server never blocks on a full pipe
    const listening = (async () => {
      await read(child.stdout, () => origin() !== undefined);
      const found = origin();
      if (found !== undefined) void read(child.stdout);
      return found ?? null;
    })();
    const server: Server = {
      said: () => text,
      listening,
      exited: child.exited,
      kill: async (signal) => {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
        return child.exited;
      },
    };
    started.push(server);
    return server;
  }

  /** a server that must listen: its origin */
  async function listens(server: Server): Promise<string> {
    const origin = await server.listening;
    if (origin === null) throw new Error(`the server exited (${await server.exited}) instead of listening:\n${server.said()}`);
    return origin;
  }

  /**
   * A server that must refuse: it exits 1 having served nothing of the core. It never said it listens nor which runtime
   * it serves (index.ts says both only once the runtime started), and no adapter of it answers at `state`'s address.
   */
  async function refuses(server: Server, state: string): Promise<string> {
    // one that listens fails here at once, rather than when the test's time runs out waiting for its exit
    expect(await server.listening).toBeNull();
    expect(await server.exited).toBe(1);
    expect(server.said()).not.toContain("Runtime: herdr-core");
    expect(existsSync(adapterAddress(state, "linux"))).toBe(false);
    return server.said();
  }

  async function serverDoc(): Promise<unknown> {
    const hc = new HcConnection(() => spawnHcConnect(bin!, core.env));
    try { return (await hc.call("doc.get", { name: "ovis-server" })).value; }
    finally { hc.close(); }
  }

  it("(a) refuses a second server on another state folder: it never runs `hc connect` (no line, so no adapter, no resume report, no core started), and names the one that serves the core", async () => {
    const first = await listens(serve(folder("first")));
    // the second server's hc: the real one, each run written down first
    const runs = join(folder("logged"), "runs");
    const logged = join(core.root, "logged", "hc");
    writeFileSync(logged, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${runs}'\nexec '${bin}' "$@"\n`, { mode: 0o700 });
    const second = folder("second");
    const said = await refuses(serve(second, { hc: logged }), second);
    expect(said).toContain(first);
    expect(readFileSync(runs, "utf8").split("\n").filter((run) => run !== "" && run !== "--version")).toEqual([]);
  }, TEST_MS);

  it("(b) refuses a second server whose state folder is spelled as the first one's but is another folder", async () => {
    folder("a", "state");
    folder("b", "state");
    await listens(serve("state", { cwd: join(core.root, "a") }));
    expect(await refuses(serve("state", { cwd: join(core.root, "b") }), join(core.root, "b", "state"))).toContain(REFUSED);
  }, TEST_MS);

  it("(c) lets another server start at once after the first one was killed with SIGKILL", async () => {
    const first = serve(folder("first"));
    await listens(first);
    await first.kill("SIGKILL");
    await listens(serve(folder("second")));
  }, TEST_MS);

  it("(d) leaves no record of itself on the core when it cannot listen", async () => {
    const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const server = serve(folder("first"), { port: String(taken.port) });
      expect(await server.listening).toBeNull();
      expect(await server.exited).toBe(1);
      expect(server.said()).toContain("cannot listen");
      expect(await serverDoc()).toBeNull();
    } finally { taken.stop(true); }
  }, TEST_MS);

  it("lets the next server start at once after the first one stopped, and clears its record", async () => {
    const first = serve(folder("first"));
    await listens(first);
    expect(await first.kill("SIGTERM")).toBe(0);
    expect(await serverDoc()).toBeNull();
    await listens(serve(folder("second")));
  }, TEST_MS);
});
