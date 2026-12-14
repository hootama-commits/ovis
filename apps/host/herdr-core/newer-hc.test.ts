import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newerHcWaiting } from "./newer-hc.ts";

const dirs: string[] = [];
const listeners: Bun.Subprocess[] = [];
afterEach(() => {
  for (const listener of listeners.splice(0)) listener.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The desktop app's data folder, its hc-session naming ovis and its hc-current selecting an hc saying `next`, with a
 * process of session ovis listening at that session's own socket: the server's environment and hc's for it.
 * `redirect`: hc's config names a socket of its own.
 */
async function app(next: string, redirect = false): Promise<{ server: Record<string, string>; hc: Record<string, string> }> {
  const root = mkdtempSync(join(tmpdir(), "ovis-newer-hc-"));
  dirs.push(root);
  for (const sub of ["config/herdr-core", "run/herdr-core", "data/bin/hc-0.1.24-0a1b2c3d"]) mkdirSync(join(root, sub), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "data", "bin", "hc-0.1.24-0a1b2c3d", "herdr-core"), `#!/bin/sh\necho 'hc ${next}'\n`, { mode: 0o755 });
  writeFileSync(join(root, "data", "bin", "hc-current"), "hc-0.1.24-0a1b2c3d\n");
  writeFileSync(join(root, "data", "hc-session"), "ovis\n");
  if (redirect) writeFileSync(join(root, "config", "herdr-core", "config.toml"), `socket = "${join(root, "run", "herdr-core", "ovis.sock")}"\n`);
  const socket = join(root, "run", "herdr-core", "ovis.sock");
  const hc = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, HC_SESSION: "ovis", XDG_RUNTIME_DIR: join(root, "run"), XDG_CONFIG_HOME: join(root, "config") };
  const listener = Bun.spawn([process.execPath, "-e", `require("net").createServer().listen(process.env.HC_SOCKET, () => console.log("up"))`], { env: { ...hc, HC_SOCKET: socket }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  listeners.push(listener);
  expect(new TextDecoder().decode((await listener.stdout.getReader().read()).value)).toBe("up\n");
  return { server: { PATH: hc.PATH, OVIS_DESKTOP_APP: "1", OVIS_APP_SESSION_FILE: join(root, "data", "hc-session") }, hc };
}

it.skipIf(process.platform !== "linux")("says a newer hc waits where the app's next start of its own core runs a newer one than that core", async () => {
  const { server, hc } = await app("0.1.23");
  expect(await newerHcWaiting("0.1.18", server, hc)).toBe(true);
});

it.skipIf(process.platform !== "linux")("says none waits for the same or an older hc, a version not read whole, a core not known to be the app's, or a server not the app's", async () => {
  const own = await app("0.1.23");
  const redirected = await app("0.1.23", true);
  const { OVIS_DESKTOP_APP: _, ...plugin } = own.server;
  expect([
    await newerHcWaiting("0.1.23", own.server, own.hc),
    await newerHcWaiting("0.1.24", own.server, own.hc),
    await newerHcWaiting("unknown", own.server, own.hc),
    await newerHcWaiting("0.1", own.server, own.hc),
    await newerHcWaiting("0.1.18", redirected.server, redirected.hc),
    await newerHcWaiting("0.1.18", plugin, own.hc),
  ]).toEqual([false, false, false, false, false, false]);
});
