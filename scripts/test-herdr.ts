/**
 * Tests talk to their own herdr: a headless server for the named session
 * `ovis-test` (HERDR_TEST_SESSION overrides), started on first use and left
 * running for the next run. The workspaces, panes and agents the tests create never
 * show in the herdr the user works in.
 *
 * HERDR_TEST_LIVE=1 keeps the old behaviour: tests use HERDR_SOCKET, else the default
 * session.
 * HERDR_TEST_MODE=unit points HERDR_SOCKET at a socket that does not exist, so a test that
 * reaches for herdr in a unit run fails instead of working in the user's herdr.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { HerdrError, herdrRpc, ping, sessionSnapshot, workspaceClose, workspaceCreate } from "../apps/host/herdr/client.ts";
import { testShellEnv } from "./test-shell.ts";
import { refuseHeavyHere } from "./no-heavy-here.ts";
import { gitConfigIn, isolateGit } from "./test-git.ts";

// Scripts that import this (the UI regression scripts) are Ovis tests too: none runs on a PC marked no-heavy-here.
refuseHeavyHere("this Ovis test script");

// macOS's temp dir is behind a symlink (/var -> /private/var): herdr reports a pane's cwd
// resolved, so a fixture made under the unresolved path never matches the pane it is for
process.env["TMPDIR"] = realpathSync(tmpdir());

// before the test herdr server below starts: it takes its environment from process.env
isolateGit();

// the config folder this run started with: the live-herdr guard (apps/host/herdr/client.ts) refuses its
// herdr socket, in this process and the children tests spawn, whatever XDG_CONFIG_HOME a test sets later
process.env["OVIS_TEST_USER_XDG_CONFIG_HOME"] ??= process.env["XDG_CONFIG_HOME"] ?? "";

// under bun test, no test runs the account's ssh -G or reads its SSH config: addresses resolve as written, and a test that
// needs another answer replaces the resolver itself (apps/host/services/machines/ssh-address.ts)
if (process.env["NODE_ENV"] === "test") {
  const { literalAddress, sshAddresses } = await import("../apps/host/services/machines/ssh-address.ts");
  sshAddresses.resolve = async (target) => literalAddress(target);
  // nor the real `tailscale whois`: a source with no WhoIs reader of its own names no node (apps/host/services/access/tailscale.ts)
  const { tailscaleWhois } = await import("../apps/host/services/access/tailscale.ts");
  tailscaleWhois.read = async () => null;
}

export const TEST_SESSION = process.env["HERDR_TEST_SESSION"] || "ovis-test";

/**
 * Where herdr puts a named session's socket: under XDG_CONFIG_HOME when it is set, on Windows too
 * (live-verified, herdr 0.9.3; `bun run check` isolates herdr through it), else under APPDATA on
 * Windows and ~/.config elsewhere.
 */
export function testSocketPath(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): string {
  const root = env["XDG_CONFIG_HOME"]
    || (platform === "win32" ? env["APPDATA"] || join(homedir(), "AppData", "Roaming") : join(homedir(), ".config"));
  return join(root, "herdr", "sessions", TEST_SESSION, "herdr.sock");
}

/** The test herdr's own XDG_CONFIG_HOME, beside its socket: its herdr folder holds the server's config, data and herdr-server.log. */
export function testConfigHome(socket: string = testSocketPath()): string {
  return join(dirname(socket), "config");
}

function herdrBinary(): string | null {
  const configured = process.env["OVIS_HERDR_BIN"];
  if (configured) return configured;
  const found = Bun.which("herdr");
  return found ?? null;
}

/** Whether the herdr at `socket` has plugins of its config folder: ours has none, a server another checkout started may. */
async function runsPlugins(socket: string): Promise<boolean> {
  try {
    return (await herdrRpc<{ plugins: unknown[] }>("plugin.list", {}, socket)).plugins.length > 0;
  } catch (error) {
    // herdr's own refusal (one with no plugin.list) says it runs none; no answer says nothing, so it may
    return !(error instanceof HerdrError && error.fromReply);
  }
}

async function answers(socket: string): Promise<boolean> {
  try { await ping(socket); return true; } catch { return false; }
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/**
 * One process at a time checks, stops and starts the test herdr: test scripts that start at once (ci-browser's
 * workers) each found none, or one found the session's folders not made yet and stopped the server another had
 * just started, whose first read then met "server is shutting down" (#5454). A lock left by a process that ended, or
 * older than a start and a stop can take (its pid may be another process's after a reboot), or still empty a moment
 * after it was made, is taken over: only the file that was read is removed, not one another waiter made since.
 */
async function startingAlone<T>(socket: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(socket), { recursive: true });
  const lock = join(dirname(socket), "starting.lock");
  // the holder may stop a server (15 s) and start one (15 s)
  for (const deadline = Date.now() + 45_000; ;) {
    try {
      const fd = openSync(lock, "wx");
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let seen: ReturnType<typeof statSync>, holder: number;
    try { seen = statSync(lock); holder = Number.parseInt(readFileSync(lock, "utf8"), 10); } catch (error) {
      // gone between the two: the next round makes it
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const age = Date.now() - seen.mtimeMs;
    const named = Number.isInteger(holder) && holder > 0;
    if ((named && !alive(holder)) || (!named && age > 2_000) || age > 45_000) {
      try { const now = statSync(lock); if (now.ino === seen.ino && now.mtimeMs === seen.mtimeMs) unlinkSync(lock); } catch {}
      continue;
    }
    if (Date.now() > deadline) throw new Error(`The test herdr session "${TEST_SESSION}" is being started by process ${holder} for over 45 s (${lock})`);
    await Bun.sleep(50);
  }
  try { return await run(); } finally { try { unlinkSync(lock); } catch {} }
}

/**
 * The agent kinds a contract test launches with no program behind it ("muse"). On a PC where that CLI
 * is installed, a pane would run the real one, which checks for updates and writes beside itself in
 * the user's bin: these stand-ins, first on the test server's PATH, exit as a missing command does.
 */
export function agentStandIns(dir: string): string {
  mkdirSync(dir, { recursive: true });
  for (const name of ["muse"]) {
    const path = join(dir, name);
    writeFileSync(path, "#!/bin/sh\nexit 127\n");
    chmodSync(path, 0o755);
  }
  return dir;
}

const UNIT_SOCKET = (): string => join(tmpdir(), "ovis-unit-tests-have-no-herdr.sock");

/**
 * HERDR_TEST_MODE=unit for one server-backed unit test file, however it is run: a file run alone
 * (`bun test <file>`) shares this process with the test herdr the preload started, so its servers would
 * reach it. Until the returned call, no herdr answers; that call puts back what was there.
 */
export function unitHerdrOnly(): () => void {
  const before = { mode: process.env["HERDR_TEST_MODE"], socket: process.env["HERDR_SOCKET"] };
  process.env["HERDR_TEST_MODE"] = "unit";
  process.env["HERDR_SOCKET"] = UNIT_SOCKET();
  return () => {
    for (const [name, value] of [["HERDR_TEST_MODE", before.mode], ["HERDR_SOCKET", before.socket]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  };
}

export async function useTestHerdr(): Promise<string | null> {
  // Unit tests must not discover or start herdr, even on a developer's PC. Nor may they fall back
  // to the default socket: a bare `HERDR_TEST_MODE=unit bun test` also loads the contract files,
  // and those would open their workspaces and stand-in agents in the herdr the user works in.
  if (process.env["HERDR_TEST_MODE"] === "unit") {
    process.env["HERDR_SOCKET"] = UNIT_SOCKET();
    return null;
  }
  if (process.env["HERDR_TEST_LIVE"] === "1") return null;
  const herdr = herdrBinary();
  // no herdr to isolate: a socket that does not exist, never the default one (the user's own session)
  if (!herdr) {
    process.env["HERDR_SOCKET"] = join(tmpdir(), "ovis-tests-found-no-herdr.sock");
    return null;
  }
  // herdr reads "default" as the user's own session: `herdr --session default server stop` would stop it
  if (TEST_SESSION === "default") throw new Error("HERDR_TEST_SESSION=default names the user's own herdr session; pick another name");
  const socket = testSocketPath();
  return startingAlone(socket, () => startTestHerdr(herdr, socket));
}

async function startTestHerdr(herdr: string, socket: string): Promise<string> {
  await serveTestHerdr(herdr, socket);
  process.env["HERDR_SOCKET"] = socket;
  return socket;
}

/** The environment a test herdr server at `socket` runs and is stopped in: none of this process's herdr or agent variables. */
function serverEnv(socket: string): { clean: Record<string, string | undefined>; own: Record<string, string> } {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HERDR|OMO|SENPI|PI)_/.test(name)));
  return { clean, own: { XDG_CONFIG_HOME: testConfigHome(socket), XDG_STATE_HOME: join(dirname(socket), "state"), HERDR_SOCKET_PATH: socket } };
}

/**
 * The label prefix of the workspaces a test file opens in the shared test session: its own `name` and this process's pid,
 * so that a later run can tell the ones a killed run left (its afterEach never ran) from a live run's.
 */
export const runLabel = (name: string): string => `${name}-${process.pid}-`;

/** The workspaces labelled `runLabel(name)` by a process that is gone: what a killed run left in the shared session. */
export function leftByEndedRuns(workspaces: readonly { workspace_id: string; label?: string | null }[], name: string, isAlive: (pid: number) => boolean = alive): string[] {
  const own = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)-`);
  return workspaces.flatMap(({ workspace_id, label }) => {
    const pid = Number(own.exec(label ?? "")?.[1] ?? NaN);
    return Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && !isAlive(pid) ? [workspace_id] : [];
  });
}

/**
 * Closes the workspaces a test opened in the test herdr, each with the worktree workspaces opened from it (herdr refuses a
 * repository's workspace while they are open): every one is tried, one the test already closed is no failure, and any
 * other refusal fails the test, so a run leaves nothing in the shared session.
 */
export async function closeTestWorkspaces(ids: Iterable<string | null | undefined>, socket?: string): Promise<void> {
  const refused: unknown[] = [];
  for (const id of new Set(ids)) {
    if (!id) continue;
    try { await workspaceClose(id, socket, true); }
    catch (error) { if (!(error instanceof HerdrError && error.code === "workspace_not_found")) refused.push(error); }
  }
  if (refused.length === 1) throw refused[0];
  if (refused.length > 1) throw new AggregateError(refused, "the test herdr refused to close workspaces a test opened");
}

/** The longest UNIX socket path every platform takes (macOS's sun_path holds 104 bytes, its NUL included). */
const MAX_SOCKET_BYTES = 103;

/**
 * A herdr server of a test file's own, at `dir`/herdr.sock (`dir` new: nothing may answer there), set up as the shared test
 * session is: for a test that reads a whole session (a runtime move plans every pane), which a pane another run left in
 * the shared one would change. It is this process's child from its spawn: a start that fails ends it, and `stop` asks it
 * to stop, then waits for it to exit (and kills it past `waitMs`), so its files can go once `stop` returns. The file points
 * HERDR_SOCKET at `socket` itself, and back.
 */
export async function privateTestHerdr(dir: string, waitMs = 15_000): Promise<{ socket: string; stop: () => Promise<void> }> {
  const herdr = herdrBinary();
  if (!herdr) throw new Error("no herdr to start a session of its own (OVIS_HERDR_BIN, or herdr on PATH)");
  const socket = join(dir, "herdr.sock");
  if (Buffer.byteLength(socket) > MAX_SOCKET_BYTES) throw new Error(`${socket} is longer than a UNIX socket path may be (${MAX_SOCKET_BYTES} bytes): use a shorter folder`);
  mkdirSync(dir, { recursive: true });
  if (await answers(socket)) throw new Error(`a herdr already answers at ${socket}: a session of its own needs a new folder`);
  let child: Bun.Subprocess | null = null;
  const end = async (): Promise<void> => {
    if (child === null) return;
    const exited = child.exited;
    const { clean, own } = serverEnv(socket);
    const asked = Bun.spawnSync([herdr, "server", "stop"], { env: { ...clean, ...own }, timeout: waitMs });
    if (await Promise.race([exited.then(() => true), Bun.sleep(waitMs).then(() => false)])) return;
    child.kill("SIGKILL");
    await exited;
    throw new Error(`The test herdr at ${socket} did not stop when asked (${asked.exitCode === null ? "the stop timed out" : `stop exited ${asked.exitCode}: ${asked.stderr.toString().trim()}`}), and was killed`);
  };
  try {
    // owned from its spawn: a start that fails after it (no answer in time, no resident workspace) still ends it
    const started = await serveTestHerdr(herdr, socket, (spawned) => { child = spawned; }, waitMs);
    if (started === null) throw new Error(`a herdr started answering at ${socket} meanwhile`);
  } catch (error) {
    await end().catch(() => undefined);
    throw error;
  }
  return { socket, stop: end };
}

/**
 * Starts the test herdr at `socket` unless a server set up as this one answers there, and gives it a resident workspace;
 * the server it started, or null when one answered already.
 */
async function serveTestHerdr(herdr: string, socket: string, spawned: (child: Bun.Subprocess) => void = () => {}, waitMs = 15_000): Promise<Bun.Subprocess | null> {
  // herdr runs every plugin in its config folder's plugins.json (XDG_CONFIG_HOME/herdr), in each server it starts:
  // the user's installed Ovis would start the user's own Ovis from inside this session. The server reads a
  // config and state folder of its own instead (no plugins, nor the user's config.toml, nor writes to the user's
  // state), and listens where the session's socket is (HERDR_SOCKET_PATH), so `herdr --session <name> server stop`
  // still stops it. This process stops it by that socket too, whichever herdr answers there.
  const config = testConfigHome(socket);
  const { clean, own } = serverEnv(socket);
  // an empty ZDOTDIR: a pane's zsh (macOS's login shell) reads none of the user's own files,
  // where a shell integration can start a CLI herdr takes for an agent, ending the agent a test
  // reported, or set a title that names the pane's tab
  const zdotdir = join(dirname(socket), "zdotdir");
  // Windows panes cannot run the stand-ins (and keep their own PATH)
  const standIns = process.platform === "win32" ? null : join(dirname(socket), "agent-stand-ins");
  // a server left running from before any of these directories existed has panes reading those files, the
  // user's agents on their PATH, or the user's plugins, as has one an older checkout started since: it is
  // stopped, and started again below
  if ((!existsSync(zdotdir) || !existsSync(config) || (standIns !== null && !existsSync(join(standIns, "muse"))) || await runsPlugins(socket)) && await answers(socket)) {
    Bun.spawnSync([herdr, "server", "stop"], { env: { ...clean, ...own } });
    for (const deadline = Date.now() + 15_000; await answers(socket);) {
      if (Date.now() > deadline) throw new Error(`The test herdr at ${socket} did not stop`);
      await Bun.sleep(100);
    }
  }
  // Empty of the user's files, not of every file: with no startup file at all, a zsh that ships
  // its new-user wizard (zsh-newuser-install; Ubuntu's zsh does) opens it in every pane, and the
  // wizard takes the first keys a test types into the shell. An empty .zshrc is read as nothing.
  // A pane reads it when its shell starts, so a server already running needs no restart for it.
  mkdirSync(zdotdir, { recursive: true });
  if (!existsSync(join(zdotdir, ".zshrc"))) writeFileSync(join(zdotdir, ".zshrc"), "");
  let started: Bun.Subprocess | null = null;
  if (!(await answers(socket))) {
    // no network checks for a new herdr version or agent manifests in a test run
    mkdirSync(join(config, "herdr"), { recursive: true });
    if (!existsSync(join(config, "herdr", "config.toml"))) writeFileSync(join(config, "herdr", "config.toml"), "[update]\nversion_check = false\nmanifest_check = false\n");
    const path = standIns === null ? {} : { PATH: [agentStandIns(standIns), process.env["PATH"]].filter(Boolean).join(delimiter) };
    started = Bun.spawn([herdr, "server"], {
      stdin: "ignore",
      stdout: Bun.file(join(dirname(socket), "test-server.log")),
      stderr: Bun.file(join(dirname(socket), "test-server.log")),
      // run from inside a herdr pane, this process carries that pane's HERDR_* variables; run by
      // an agent, it carries the agent's too (OMO_CODING_AGENT_DIR moves where a pane's omo is
      // read from), and every pane of this server would inherit them
      // its own git config beside its socket: it outlives the process that starts it, and that process's own config
      env: { ...clean, ...testShellEnv(dirname(socket)), ...path, ZDOTDIR: zdotdir, ...own, ...gitConfigIn(dirname(socket)) },
    });
    started.unref();
    spawned(started);
    const deadline = Date.now() + waitMs;
    while (!(existsSync(socket) && await answers(socket))) {
      if (Date.now() > deadline) throw new Error(`The test herdr at ${socket} did not start; see ${join(dirname(socket), "test-server.log")}`);
      await Bun.sleep(100);
    }
  }
  if ((await sessionSnapshot(socket)).workspaces.length === 0) {
    await workspaceCreate({ cwd: homedir(), label: "ovis-test-resident" }, socket);
  }
  return started;
}

await useTestHerdr();
