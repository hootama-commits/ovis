import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSavedRuntime, type SavedRuntime } from "./runtime-file.ts";

/**
 * The real server started with OVIS_FIRST_RUNTIME, as install.sh's own first start runs it: it saves Settings' choice
 * in the state folder it resolves itself, for the port it serves on. An isolated PC under /tmp (as
 * startup-state-folder.test.ts sets one up): no herdr, no hc, nothing of the machine's PATH but bun.
 */

const started: { kill: () => Promise<void> }[] = [];
let cleanup = () => {};
afterEach(async () => {
  for (const child of started.splice(0)) await child.kill();
  cleanup();
  cleanup = () => {};
});

function pc() {
  const dir = mkdtempSync("/tmp/ovis-first-runtime-");
  cleanup = () => rmSync(dir, { recursive: true, force: true });
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  for (const folder of [bin, home, join(dir, "run")]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(bin, "bun"));
  const port = 20_000 + Math.floor(Math.random() * 40_000);
  const env: Record<string, string> = {
    PATH: bin, HOME: home, SHELL: "/bin/sh", LANG: "C.UTF-8", XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_RUNTIME_DIR: join(dir, "run"), OVIS_HC_BIN: join(bin, "hc"), HOST: "127.0.0.1", PORT: String(port), OVIS_FIRST_RUNTIME: "herdr-core",
  };
  return { dir, home, port, env };
}

/** the server, run until it says it listens or exits, then stopped by its own handle */
async function serve(env: Record<string, string>): Promise<void> {
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "..", "index.ts")], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 60_000 });
  started.push({ kill: async () => { server.kill(); await server.exited; } });
  let said = "";
  const listening = (async () => {
    for await (const chunk of server.stdout) {
      said += new TextDecoder().decode(chunk);
      if (said.includes("Ovis listening on ")) return true;
    }
    return false;
  })();
  await Promise.race([listening, server.exited]);
}

const CHOICE: SavedRuntime = { runtime: "herdr-core", previous: null };

it.skipIf(process.platform === "win32")("saves the choice in the server's own state folder, ~/.config/ovis on a fresh PC, for its port", async () => {
  const { home, port, env } = pc();
  await serve(env);
  expect(readSavedRuntime(join(home, ".config", "ovis"), port)).toEqual(CHOICE);
  expect(existsSync(join(home, ".config", "ovis", "runtime-7317.json"))).toBe(false);
}, 90_000);

it.skipIf(process.platform === "win32")("saves it in the folder from before the rename where that one holds its own state", async () => {
  const { home, port, env } = pc();
  const legacy = join(home, ".config", "herdr-web-ui");
  mkdirSync(legacy, { recursive: true, mode: 0o700 });
  writeFileSync(join(legacy, "token"), "kept\n", { mode: 0o600 });
  await serve(env);
  expect(readSavedRuntime(legacy, port)).toEqual(CHOICE);
  expect(readSavedRuntime(join(home, ".config", "ovis"), port)).toBeNull();
}, 90_000);

it.skipIf(process.platform === "win32")("saves it in OVIS_STATE_DIR when that names the folder", async () => {
  const { dir, port, env } = pc();
  const state = join(dir, "state");
  await serve({ ...env, OVIS_STATE_DIR: state });
  expect(readSavedRuntime(state, port)).toEqual(CHOICE);
}, 90_000);
