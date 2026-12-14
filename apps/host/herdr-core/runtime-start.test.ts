import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CoreStartFailed, NoHerdrCoreError, runtime, type RuntimeAgents, setRuntime, startRuntime } from "./runtime.ts";
import { StateFolderRefusal } from "../platform/state-folder.ts";
import type { RuntimeChoice } from "./runtime-choice.ts";
import { startChosenRuntime } from "./runtime-start.ts";

let cleanup = () => {};
afterEach(() => {
  cleanup();
  cleanup = () => {};
  setRuntime(null);
});

const core = (source: RuntimeChoice["source"]): RuntimeChoice => ({ runtime: "herdr-core", source, reason: "test", detected: "herdr-core" });
const failing = (error: Error) => () => Promise.reject(error);
/** the real start, on a stand-in hc and no login shell, so nothing of the developer's own is read or run */
const noAgents: RuntimeAgents = { adapter: { opencodeTitled: () => [], opencodeRoots: () => [] }, resumeReports: () => null };
const standIn = async () => ({ bin: "/nonexistent/hc", version: "0.1.23" });
const noLogin = async () => ({});
const realStart = (stateDir: string, agents = noAgents, find: () => Promise<{ bin: string; version: string } | null> = standIn) => () => startRuntime(stateDir, agents, find, noLogin);
/** a scratch folder; one whose hc discovery runs goes under /tmp, as discovery runs an hc only where every folder above it is safe, which a shared TMPDIR need not be */
const scratch = (base = tmpdir()) => {
  const dir = mkdtempSync(join(base, "ovis-runtime-start-"));
  cleanup = () => rmSync(dir, { recursive: true, force: true });
  return dir;
};
const rejection = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);

it("serves herdr when a herdr-core found on the PC cannot start", async () => {
  const started = await startChosenRuntime(core("detected"), failing(new CoreStartFailed("hc connect closed")));
  expect(started).toEqual({ choice: { ...core("detected"), runtime: "herdr" }, served: null, fallback: "herdr_core_failed" });
  expect(runtime()).toBe("herdr");
});

it("keeps a saved herdr-core with no hc falling back as no_herdr_core", async () => {
  const started = await startChosenRuntime(core("saved"), failing(new NoHerdrCoreError("no herdr-core found")));
  expect(started).toEqual({ choice: { ...core("saved"), runtime: "herdr" }, served: null, fallback: "no_herdr_core" });
  expect(runtime()).toBe("herdr");
});

it("serves herdr when a saved herdr-core is there but cannot start", async () => {
  const started = await startChosenRuntime(core("saved"), failing(new CoreStartFailed("hc connect closed")));
  expect(started.fallback).toBe("herdr_core_failed");
  expect(runtime()).toBe("herdr");
});

it("stops on any other start error, whatever chose herdr-core", async () => {
  for (const source of ["detected", "saved"] as const) {
    const error = new Error("something else went wrong");
    await expect(startChosenRuntime(core(source), failing(error))).rejects.toBe(error);
  }
});

it("stops when OVIS_RUNTIME named herdr-core and it cannot start", async () => {
  const error = new NoHerdrCoreError("no herdr-core found");
  await expect(startChosenRuntime(core("env"), failing(error))).rejects.toBe(error);
  expect(runtime()).toBe("herdr-core");
});

it.skipIf(process.platform === "win32")("serves herdr when the core found on the PC is gone by the real start", async () => {
  const dir = scratch();
  for (const [source, fallback] of [["detected", "herdr_core_failed"], ["saved", "no_herdr_core"]] as const) {
    const started = await startChosenRuntime(core(source), realStart(dir, noAgents, async () => null));
    expect(started).toEqual({ choice: { ...core(source), runtime: "herdr" }, served: null, fallback });
  }
});

it.skipIf(process.platform === "win32")("stops on a state folder that is a link, and writes nothing where it points", async () => {
  const dir = scratch();
  const target = join(dir, "target");
  mkdirSync(target);
  symlinkSync(target, join(dir, "state"));
  for (const source of ["detected", "saved"] as const) {
    await expect(startChosenRuntime(core(source), realStart(join(dir, "state")))).rejects.toBeInstanceOf(StateFolderRefusal);
  }
  expect(readdirSync(target)).toEqual([]);
});

it.skipIf(process.platform === "win32")("stops when another Ovis still serves herdr-core from the state folder", async () => {
  const dir = scratch();
  const other = Bun.listen({ unix: join(dir, "herdr-core.sock"), socket: { data() {} } });
  try {
    await expect(startChosenRuntime(core("detected"), realStart(dir))).rejects.toBeInstanceOf(StateFolderRefusal);
  } finally { other.stop(true); }
});

it.skipIf(process.platform === "win32")("stops when the adapter's address is taken after the first look", async () => {
  const dir = scratch();
  let other: ReturnType<typeof Bun.listen> | undefined;
  // read as the start builds its answers: after the address was first found free, before the presence is held there
  const agents: RuntimeAgents = {
    get adapter() {
      other ??= Bun.listen({ unix: join(dir, "herdr-core.sock"), socket: { data() {} } });
      return noAgents.adapter;
    },
    resumeReports: () => null,
  };
  try {
    const error = await rejection(startChosenRuntime(core("detected"), realStart(dir, agents)));
    expect(other).toBeDefined();
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CoreStartFailed);
  } finally { other?.stop(true); }
});

it.skipIf(process.platform === "win32")("exits on a linked state folder when the core found on the PC is gone by the start, and writes nothing through the link", async () => {
  const dir = scratch("/tmp");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const target = join(dir, "target");
  for (const folder of [bin, join(home, ".local", "share", "herdr-app"), join(dir, "run"), target]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  symlinkSync(target, join(dir, "state"));
  // answers the first --version (the server's choice), then is gone (the start's own look)
  const asked = join(dir, "asked");
  writeFileSync(join(bin, "hc"), `#!/bin/sh\nif [ "$1" = --version ] && [ ! -e '${asked}' ]; then : > '${asked}'; echo 'hc 0.1.23'; exit 0; fi\nexit 1\n`, { mode: 0o700 });
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "..", "index.ts")], {
    env: { PATH: `${bin}:${dirname(process.execPath)}`, HOME: home, SHELL: "/bin/sh", LANG: "C.UTF-8", XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_RUNTIME_DIR: join(dir, "run"), OVIS_STATE_DIR: join(dir, "state"), OVIS_HC_BIN: join(bin, "hc"), HOST: "127.0.0.1", PORT: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000,
  });
  const [code, stderr] = await Promise.all([server.exited, new Response(server.stderr).text()]);
  expect({ code, entries: readdirSync(target) }).toEqual({ code: 1, entries: [] });
  expect(stderr).toContain("Ovis cannot start");
}, 90_000);
