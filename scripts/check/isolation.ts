// The herdr of scripts/check.ts's own run: its isolated folder and environment, the temp-folder room it needs, and its teardown.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DISPOSABLE_CONFIG_ENV, DISPOSABLE_CONFIG_FILE } from "../disposable-config.ts";
import { testShellEnv } from "../test-shell.ts";
import { errorText } from "./process-groups.ts";

/** A unix socket's path holds about 104 bytes on macOS and 108 on Linux. */
export const SOCKET_PATH_MAX = 100;

/**
 * What a shell inside a herdr pane carries of that herdr, and what names the user's own herdr
 * config: nothing in a run may reach either by these.
 */
const LIVE_HERDR = ["HERDR_SOCKET", "HERDR_SOCKET_PATH", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_CONFIG_PATH"];

export interface Isolation {
  env: Record<string, string>;
  dir: string;
  sessions: string;
  remove: () => void;
}

/** Worst-case relative path under an isolated run's parent directory, used to check socket-path room before creating it. */
const ISOLATE_SOCKET_SUFFIX = join("hwc-000000", "config", "herdr", "sessions", "check-000000-9", "herdr.sock");

/**
 * Where `isolate()` creates its temporary run directory when no `CHECK_DIR` is set: `base.TMPDIR`
 * when it is an existing directory short enough for the herdr unix socket, else `/tmp` (short on
 * macOS, where launchd's default TMPDIR under `/var/folders/...` exceeds SOCKET_PATH_MAX), else `fallback`.
 */
export function isolateParent(base: Record<string, string | undefined>, hasTmp: boolean = existsSync("/tmp"), fallback: string = tmpdir()): string {
  const configured = base["TMPDIR"]?.trim();
  if (configured) {
    const candidate = resolve(configured);
    if (join(candidate, ISOLATE_SOCKET_SUFFIX).length <= SOCKET_PATH_MAX) {
      try { if (statSync(candidate).isDirectory()) return candidate; } catch { /* fall through */ }
    }
  }
  return hasTmp ? "/tmp" : fallback;
}

/**
 * The temp folders a run will write into: `temp` (`tmpdir()`) and, when a herdr-backed run creates
 * an implicit isolated folder (no `CHECK_DIR`), the parent folder `isolate()` will use.
 */
export function tempFolders(
  env: Record<string, string | undefined>,
  needsHerdr: boolean,
  temp: string = tmpdir(),
  hasTmp: boolean = existsSync("/tmp"),
): string[] {
  const dirs = [resolve(temp)];
  if (needsHerdr && !env["CHECK_DIR"]) {
    const isolated = resolve(isolateParent(env, hasTmp, temp));
    if (!dirs.includes(isolated)) dirs.push(isolated);
  }
  return dirs;
}

/**
 * A herdr of the run's own: the environment that points herdr, its plugins and the web UI at one
 * directory, and a session name no other run has.
 */
export function isolate(base: Record<string, string | undefined>, kept: string | undefined = base["CHECK_DIR"]): Isolation {
  if (base["HERDR_TEST_LIVE"] === "1") throw new Error("HERDR_TEST_LIVE=1 runs tests in the herdr you work in; unset it for `bun run check`");
  // short on purpose: the session's socket path has to fit a unix socket address
  const dir = kept ? resolve(kept) : mkdtempSync(join(isolateParent(base), "hwc-"));
  const session = `check-${randomBytes(3).toString("hex")}`;
  const config = join(dir, "config");
  for (const path of [config, join(dir, "state"), join(dir, "web-state")]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`isolated state path is not a real directory: ${path}`);
    if (process.platform !== "win32") chmodSync(path, 0o700);
  }
  // what lets a test write to herdr's per-user plugin registry: this one is the run's own
  writeFileSync(join(config, DISPOSABLE_CONFIG_FILE), "", { mode: 0o600 });
  const sessions = join(config, "herdr", "sessions");
  const socket = join(sessions, `${session}-9`, "herdr.sock");
  if (socket.length > SOCKET_PATH_MAX) {
    if (!kept) rmSync(dir, { recursive: true, force: true });
    throw new Error(`${socket} is too long for a unix socket (${socket.length} > ${SOCKET_PATH_MAX}); set CHECK_DIR to a shorter path`);
  }
  const env: Record<string, string> = {};
  // not what names the herdr this was started from (a pane of the user's): its socket, its pane,
  // and the user's own herdr config
  for (const [name, value] of Object.entries(base)) if (value !== undefined && !LIVE_HERDR.includes(name)) env[name] = value;
  Object.assign(env, {
    ...testShellEnv(dir),
    // the browser scripts assert the English copy, and headless Chromium takes its locale from
    // LANGUAGE first: a desktop set to another language would draw the app in that one
    LANGUAGE: "en_US:en",
    XDG_CONFIG_HOME: config,
    [DISPOSABLE_CONFIG_ENV]: config,
    // the run's own session (where scripts/test-herdr.ts starts it), so a server started by hand
    // inside `check run` never falls back to the herdr the user works in
    HERDR_SOCKET: join(sessions, session, "herdr.sock"),
    XDG_STATE_HOME: join(dir, "state"),
    OVIS_STATE_DIR: join(dir, "web-state"),
    HERDR_TEST_SESSION: session,
    // One integration file at a time: four at once made the timing-bound contract tests fail in
    // turn on CI's four cores. HERDR_TEST_SHARDS raises it (scripts/ci-tests.ts).
    HERDR_TEST_SHARDS: base["HERDR_TEST_SHARDS"] || "1",
  });
  return { env, dir, sessions, remove: () => { if (!kept) rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * Stops every herdr server the run's sessions directory holds, trying each one even after another
 * failed, and throws what failed. A crash or SIGKILL can leave a stale socket behind: after a
 * failed stop, only a missing socket or a refused connection proves the session stopped.
 */
export async function stopSessions(
  sessions: string,
  stop: (session: string) => { error?: Error; status: number | null; signal: NodeJS.Signals | null; stderr?: string | null },
  probe: (socket: string) => Promise<void> = (socket) => new Promise((resolve, reject) => {
    const client = connect(socket);
    client.once("connect", () => { client.destroy(); resolve(); });
    client.once("error", reject);
    client.setTimeout(2_000, () => client.destroy(new Error("session socket probe timed out")));
  }),
): Promise<void> {
  const failed: string[] = [];
  for (const session of existsSync(sessions) ? readdirSync(sessions).sort() : []) {
    const socket = join(sessions, session, "herdr.sock");
    if (!existsSync(socket)) continue;
    const result = stop(session);
    if (!result.error && !result.signal && result.status === 0) continue;
    try { await probe(socket); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ECONNREFUSED" || code === "ENOENT") continue;
      failed.push(`${session} (stop failed and socket state is unproven: ${errorText(error)})`);
      continue;
    }
    const said = result.stderr?.trim().replace(/\s+/g, " ").slice(0, 200);
    if (result.error) failed.push(`${session} (${result.error.message})`);
    else if (result.signal) failed.push(`${session} (herdr server stop was terminated by ${result.signal})`);
    else if (result.status !== 0) failed.push(`${session} (herdr server stop exited with code ${result.status}${said ? `: ${said}` : ""})`);
  }
  if (failed.length > 0) throw new Error(`could not stop herdr session ${failed.join(", ")}`);
}

export interface Teardown { failures: string[]; retained: string | null }

export async function teardown(stops: readonly (() => void | Promise<void>)[], isolation: Pick<Isolation, "dir" | "remove"> | null, earlier: readonly string[] = []): Promise<Teardown> {
  const failures: string[] = [];
  for (const stop of stops) {
    try { await stop(); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
  }
  if (!isolation) return { failures, retained: null };
  if (earlier.length > 0 || failures.length > 0) return { failures, retained: isolation.dir };
  try { isolation.remove(); } catch (error) {
    failures.push(`could not remove ${isolation.dir}: ${error instanceof Error ? error.message : String(error)}`);
    return { failures, retained: isolation.dir };
  }
  return { failures, retained: null };
}

/** Below this many free files (inodes) a run's clones, builds and state folders can use the temp folder up midway. */
export const TEMP_FREE_FILES_MIN = 50_000;

/**
 * Why the temp folder cannot hold a run, or null. A tmpfs /tmp has a file count of its own, so it
 * fills while `df -h` still shows room, and the run then fails somewhere unrelated with ENOSPC.
 * A filesystem that reports no file count (btrfs, Windows) is not judged.
 */
export function tempShortage(dir: string, stat: { files: number | bigint; ffree: number | bigint } | null): string | null {
  if (stat === null || Number(stat.files) === 0 || Number(stat.ffree) >= TEMP_FREE_FILES_MIN) return null;
  return `${dir} has ${Number(stat.ffree)} free files (inodes) left of ${Number(stat.files)}, fewer than the ${TEMP_FREE_FILES_MIN} a run may need: set TMPDIR to a short folder on a disk with room (or CHECK_DIR for isolated herdr state; mkdir -p "$HOME/.cache/ovis-tmp/<name>" first, delete it when done)`;
}
