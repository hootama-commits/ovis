import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { coreFolder, IsolatedCore, isolatedHcEnv, pidAlive, stoppedCleanly } from "../../../scripts/test-hc.ts";
import { CHOICE_FILE, probeCore, switchSession, type SwitchSteps } from "./coreSession.ts";

/**
 * The switch between the app's sessions against a real hc, each core in a folder of the test's own: the target is
 * probed with S3's own lock (`ovis-server core-free`, run here from source) before anything stops, and no core is ever
 * asked anything by the switch, the one it leaves included. Runs where OVIS_TEST_HC_BIN names an hc.
 */
const bin = process.env["OVIS_TEST_HC_BIN"];
const TEST_MS = 120_000;
const ROOT = join(import.meta.dir, "..", "..", "..");
const PROBE = [process.execPath, join(ROOT, "apps", "cli", "main.ts"), "core-free"];

describe.skipIf(!bin || process.platform !== "linux")("the switch between sessions, against a real hc", () => {
  const cores: IsolatedCore[] = [];
  const servers: Bun.Subprocess[] = [];
  const listeners: Server[] = [];
  /** folders a test made without a core whose stop removes them */
  const roots: string[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) { if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL"); await server.exited; }
    for (const listener of listeners.splice(0)) listener.close();
    const reports = [];
    for (const core of cores.splice(0)) reports.push(await core.stop());
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    expect(reports.filter((report) => !stoppedCleanly(report))).toEqual([]);
  }, TEST_MS);

  async function started(folder?: { root: string; env: Record<string, string> }): Promise<IsolatedCore> {
    const core = folder === undefined ? new IsolatedCore(bin!) : new IsolatedCore(bin!, folder);
    cores.push(core);
    await core.start();
    return core;
  }

  /**
   * A real Ovis server for `core` (apps/host/index.ts) in a state folder of its own: where to open it once it says it
   * listens, or what it said as it exited without listening, as S3's refusal.
   */
  async function attempt(core: IsolatedCore): Promise<{ origin: string } | { refused: string }> {
    const state = join(core.root, `ovis-state-${servers.length}`);
    mkdirSync(state, { mode: 0o700 });
    const child = Bun.spawn([process.execPath, join(ROOT, "apps", "host", "index.ts")], {
      cwd: core.root,
      env: { ...core.env, HOST: "127.0.0.1", PORT: "0", OVIS_STATE_DIR: state, OVIS_RUNTIME: "herdr-core", OVIS_HC_BIN: bin!, TMPDIR: core.root, HERDR_TEST_MODE: "unit" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    servers.push(child);
    const said = new Response(child.stderr).text();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      text += decoder.decode(chunk.value, { stream: true });
      const origin = /^Ovis listening on (http:\/\/\S+)\r?$/m.exec(text)?.[1];
      if (origin === undefined) continue;
      // read on to its end, so the server never blocks on a full pipe
      void (async () => { while (!(await reader.read()).done) { /* drained */ } })();
      return { origin };
    }
    return { refused: `${text}${await said}`.trim() || "the server exited before it listened" };
  }

  /** a launch or restore as the switch asks it: null once the server listens, else its refusal */
  const serve = async (core: IsolatedCore): Promise<string | null> => {
    const result = await attempt(core);
    return "origin" in result ? null : result.refused;
  };

  /** a real Ovis server that must listen for `core`: where to open it */
  async function serving(core: IsolatedCore): Promise<string> {
    const result = await attempt(core);
    if ("refused" in result) throw new Error(`the server exited before it listened:\n${result.refused}`);
    return result.origin;
  }

  /** the app's own session as an install from before has it: its choice, and a core with a terminal live in it */
  async function source() {
    const folder = coreFolder();
    mkdirSync(join(folder.root, "run", "herdr-core"), { mode: 0o700 });
    const core = await started({ root: folder.root, env: isolatedHcEnv(folder.root, { HC_SESSION: "ovis", HC_SOCKET: join(folder.root, "run", "herdr-core", "ovis.sock") }) });
    const data = join(folder.root, "data");
    mkdirSync(data);
    writeFileSync(join(data, CHOICE_FILE), "ovis\n");
    expect((await core.hc(["run", "--bg", "exec cat"])).exit).toBe(0);
    return { core, data };
  }

  /** the core answering, and how many terminals live in it */
  const live = async (core: IsolatedCore) => {
    const { pid, live: terminals } = JSON.parse((await core.hc(["server", "status", "--json"])).out) as { pid: number; live: number };
    return { pid, terminals };
  };

  /** steps whose probe is the real one on `target`'s environment, and which write down any stop or launch they are asked */
  function steps(target: Record<string, string>) {
    const asked: string[] = [];
    const given: SwitchSteps = {
      probe: () => probeCore(PROBE, target),
      stopServer: async () => { asked.push("stop server"); },
      launch: async (session) => { asked.push(`launch ${session}`); return null; },
      restore: async (session) => { asked.push(`launch ${session}`); return null; },
    };
    return { asked, given };
  }

  it("leaves the app's own session, its terminal, its server and its choice as they were where another Ovis serves the target, and gives S3's refusal", async () => {
    const own = await source();
    const before = await live(own.core);
    const target = await started();
    const holder = await serving(target);
    const { asked, given } = steps(target.env);

    const result = await switchSession(own.data, "ovis", "default", given);

    expect(result.switched).toBe(false);
    expect(result.switched ? "" : result.refusal).toContain("Another Ovis already serves this herdr-core");
    expect(result.switched ? "" : result.refusal).toContain(holder);
    expect({ asked, choice: readFileSync(join(own.data, CHOICE_FILE), "utf8"), source: await live(own.core), alive: pidAlive(before.pid) })
      .toEqual({ asked: [], choice: "ovis\n", source: before, alive: true });
  }, TEST_MS);

  it("switches once the target is free, and asks nothing of what listens on the session it leaves, a peer it never proved the app's", async () => {
    const folder = coreFolder();
    roots.push(folder.root);
    mkdirSync(join(folder.root, "run", "herdr-core"), { mode: 0o700 });
    const data = join(folder.root, "data");
    mkdirSync(data);
    writeFileSync(join(data, CHOICE_FILE), "ovis\n");
    // what Windows or macOS cannot tell for the app's: a listener at the app's own session's address, which counts every connection
    let connections = 0;
    const peer = createServer(() => { connections++; });
    listeners.push(peer);
    await new Promise<void>((resolve) => peer.listen(join(folder.root, "run", "herdr-core", "ovis.sock"), resolve));
    const target = await started();
    const { asked, given } = steps(target.env);

    expect(await switchSession(data, "ovis", "default", given)).toEqual({ switched: true });

    expect({ asked, connections, choice: readFileSync(join(data, CHOICE_FILE), "utf8") }).toEqual({ asked: ["stop server", "launch default"], connections: 0, choice: "default\novis\n" });
  }, TEST_MS);

  /** steps that launch and restore by starting real servers, the target's on `target` and the left session's on `left`; the probe said the target was free, as it was a moment before */
  function racing(target: IsolatedCore, left: IsolatedCore): SwitchSteps {
    return { probe: async () => ({ free: true }), stopServer: async () => {}, launch: () => serve(target), restore: () => serve(left) };
  }

  it("restores the session it left, proven by its own server listening there again, where another Ovis took the target after the probe", async () => {
    const own = await source();
    const target = await started();
    await serving(target);

    const result = await switchSession(own.data, "ovis", "default", racing(target, own.core));

    expect(result.switched).toBe(false);
    expect(result.switched ? null : { restored: result.restored, refusal: result.refusal.includes("Another Ovis already serves this herdr-core") }).toEqual({ restored: true, refusal: true });
    expect(readFileSync(join(own.data, CHOICE_FILE), "utf8")).toBe("ovis\n");
  }, TEST_MS);

  it("says neither session is served, with both refusals, where another Ovis took each", async () => {
    const own = await source();
    await serving(own.core);
    const target = await started();
    await serving(target);

    const result = await switchSession(own.data, "ovis", "default", racing(target, own.core));

    expect(result.switched || result.restored ? null : { refusal: result.refusal.includes("Another Ovis already serves"), restoreFailure: result.restoreFailure.includes("Another Ovis already serves") })
      .toEqual({ refusal: true, restoreFailure: true });
    expect(readFileSync(join(own.data, CHOICE_FILE), "utf8")).toBe("ovis\n");
  }, TEST_MS);
});
