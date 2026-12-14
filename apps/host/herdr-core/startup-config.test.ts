import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeHcCore } from "../../../packages/hc/core.fake.ts";
import { type RuntimeAgents, startCoreConfig, startRuntime } from "./runtime.ts";

/** this PC's agents are not read here: herdr-core starts without them */
const noAgents: RuntimeAgents = { adapter: { opencodeTitled: () => [], opencodeRoots: () => [] }, resumeReports: () => null };
const noLogin = async () => ({});

const NAMES = ["OVIS_RUNTIME", "HERDR_SOCKET", "HC_SOCKET", "HC_SESSION", "OVIS_HC_ENV", "OVIS_DESKTOP_APP", "OVIS_APP_SESSION_FILE"] as const;
const previous = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

/**
 * The desktop app's server started on hc session `session` against a core that says it is hc 0.1.23 (which takes
 * `restore_screen`), the person's saved choice being to keep the last screen, and the app's record naming `recorded`
 * at `at`: the core's own socket, or that session's own address under the runtime folder. `config` is hc's settings
 * file before the start (null: none); `redirect` adds a `socket` line naming the core's socket, as a person's config
 * may. Gives the file as it was before the start and once the start's own writes are done (null: none).
 */
async function afterStart(options: { session: string; recorded: string; at: "served" | "own"; config: string | null; redirect: boolean; unredirect?: true }): Promise<{ before: string | null; after: string | null }> {
  const dir = mkdtempSync(join(tmpdir(), "ovis-hc-startup-config-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, "hc.sock");
  const core = await new FakeHcCore({ version: "0.1.23" }).listen(socket);
  cleanups.push(() => core.close());
  // an hc whose `connect` is a line to the fake core's socket, wherever the environment would name one
  writeFileSync(join(dir, "bridge.ts"), `const socket = await Bun.connect({ unix: ${JSON.stringify(socket)}, socket: { data(_, bytes) { process.stdout.write(bytes); }, close() { process.exit(0); } } });\nfor await (const chunk of Bun.stdin.stream()) socket.write(chunk);\nsocket.end();\n`);
  const bin = join(dir, "hc");
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'hc 0.1.23'; exit 0; fi\nexec '${process.execPath}' '${join(dir, "bridge.ts")}'\n`, { mode: 0o755 });
  const file = join(dir, "config", "herdr-core", "config.toml");
  const text = `${options.redirect ? `socket = ${JSON.stringify(socket)}\n` : ""}${options.config ?? ""}`;
  if (options.config !== null || options.redirect) {
    mkdirSync(join(dir, "config", "herdr-core"), { recursive: true });
    writeFileSync(file, text);
  }
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  const own = join(dir, "run", "herdr-core", `${options.recorded}.sock`);
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, "data", "hc-session"), `${options.recorded}\n${options.at === "served" ? socket : own}\n`);
  process.env["OVIS_RUNTIME"] = "herdr-core";
  delete process.env["HC_SOCKET"];
  process.env["HC_SESSION"] = options.session;
  process.env["OVIS_HC_ENV"] = JSON.stringify({ XDG_CONFIG_HOME: join(dir, "config"), XDG_RUNTIME_DIR: join(dir, "run"), HC_SESSION: options.session, ...(options.redirect ? {} : { HC_SOCKET: socket }) });
  process.env["OVIS_DESKTOP_APP"] = "1";
  process.env["OVIS_APP_SESSION_FILE"] = join(dir, "data", "hc-session");
  const adapter = await startRuntime(join(dir, "state"), noAgents, async () => ({ bin, version: "0.1.23" }), noLogin);
  if (!adapter) throw new Error("runtime did not start");
  // the redirect taken away once the server holds the core it sent it to, before the start's own writes: hc would now name another socket
  if (options.unredirect) writeFileSync(file, options.config ?? "");
  const atCheck = existsSync(file) ? readFileSync(file, "utf8") : null;
  try {
    await startCoreConfig(true);
    return { before: options.unredirect ? atCheck : before, after: existsSync(file) ? readFileSync(file, "utf8") : null };
  } finally {
    await adapter.stop();
  }
}

it.skipIf(process.platform === "win32")("writes nothing into hc's settings file by itself for the desktop app on the shared session, whether it has one or not", async () => {
  expect(await afterStart({ session: "default", recorded: "default", at: "served", config: null, redirect: false })).toEqual({ before: null, after: null });
  const theirs = await afterStart({ session: "default", recorded: "default", at: "served", config: "# mine\nrestore_screen = false\n", redirect: false });
  expect(theirs.after).toBe(theirs.before);
});

it.skipIf(process.platform === "win32")("writes nothing where hc's config sends the app's session to another socket than the one the app recorded for it", async () => {
  const redirected = await afterStart({ session: "ovis", recorded: "ovis", at: "own", config: "restore_screen = false\n", redirect: true });
  expect(redirected.after).toBe(redirected.before);
});

it.skipIf(process.platform === "win32")("writes nothing where the redirect is gone by the check, the server still serving the core it locked and not the one the app recorded", async () => {
  const moved = await afterStart({ session: "ovis", recorded: "ovis", at: "own", config: "restore_screen = false\n", redirect: true, unredirect: true });
  expect(moved.after).toBe(moved.before);
});

it.skipIf(process.platform === "win32")("writes history_mb and the saved restore_screen on the app's own core, where the address it recorded is the one served", async () => {
  const { after } = await afterStart({ session: "ovis", recorded: "ovis", at: "served", config: "restore_screen = false\n", redirect: true });
  expect(after).toContain("history_mb = 10");
  expect(after).toContain("restore_screen = true");
});
