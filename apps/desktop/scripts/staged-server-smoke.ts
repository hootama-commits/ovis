// Run after `bun run stage` or `bun run dist`: use the desktop launcher, not the build tree's server.
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { coreEnv, installCore, layout, openLog, serverEnv, startCore, startServer, stopServer, type RunningServer } from "../src/children.ts";

const programs = layout(resolve(process.argv[2] ?? join(import.meta.dir, "../stage")));
const home = mkdtempSync(join(tmpdir(), "ovis-stage-"));
const session = `smoke-${process.pid}`;
const env = coreEnv({
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"),
  XDG_RUNTIME_DIR: join(home, "run"), HC_SESSION: session, PATH: process.env.PATH, SHELL: "/bin/sh",
}, session);
mkdirSync(join(home, "run"), { mode: 0o700 });
const logPath = join(home, "desktop.log");
const log = openLog(logPath);
let core: string | undefined;
let server: RunningServer | undefined;
try {
  core = await installCore(programs.hc, join(home, "bin"), env, log);
  await startCore(core, env, log, 30_000, home);
  server = await startServer(programs, await serverEnv(env, { hc: core, stateDir: join(home, "ovis"), port: 0, session }), log);
  const health = await fetch(`${server.url}/api/health`, { signal: AbortSignal.timeout(10_000) });
  const body = await health.json() as { ok?: boolean };
  const bridge = await fetch(`${server.url}/api/health?scope=bridge`, { signal: AbortSignal.timeout(10_000) });
  const { runtime } = await bridge.json() as { runtime?: string };
  if (health.status !== 200 || !body.ok || bridge.status !== 200 || runtime !== "herdr-core") throw new Error(`unexpected health: ${health.status} ${JSON.stringify(body)}`);
  const page = await fetch(server.url, { signal: AbortSignal.timeout(10_000) });
  if (page.status !== 200 || !(await page.text()).includes("<html")) throw new Error(`staged client did not load: ${page.status}`);
  console.log(`STAGED_DESKTOP ${programs.serverBinary} cwd=${programs.server} /api/health=${health.status} runtime=${runtime} /=${page.status}`);
} catch (error) {
  console.error(readFileSync(logPath, "utf8").slice(-5000));
  throw error;
} finally {
  try {
    if (server) await stopServer(server);
    if (core) {
      const stop = Bun.spawnSync([core, "server", "stop"], { env, timeout: 30_000 });
      if (stop.exitCode !== 0) throw new Error(`isolated hc stop: ${stop.stderr.toString()}`);
    }
  } finally {
    await new Promise<void>((done) => log.end(done));
    rmSync(home, { recursive: true, force: true });
  }
}
