/**
 * The desktop app's own hc session, and the one rule about it every part of Ovis follows. At each launch the app
 * records the session it starts its core on in `<userData>/hc-session`: SHARED_SESSION for an install since that
 * became the default, APP_SESSION for one from before, unless HC_SESSION names another, as staging's `ost` does
 * (apps/desktop/src/coreSession.ts). A core on that recorded session is the app's, unless it is SHARED_SESSION: the
 * shared session is never the app's to stop, update or restart. Where hc puts a session's socket is
 * core-socket.ts sessionSocket. The uninstallers, which cannot import this, read the file and work out the socket the
 * same way (app-session.test.ts holds them to it).
 */
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { MAX_CONFIG_BYTES } from "./config-file.ts";
import { plainSession, sessionSocket } from "./core-socket.ts";
import { sameSocket } from "./test-session.ts";
import { userHome } from "../protocol/user-home.ts";

/** the app's own session: an install from before SHARED_SESSION became the default keeps its core there */
export const APP_SESSION = "ovis";
/** hc's shared session, the one hc's command line and the Herdr app use when none is named */
export const SHARED_SESSION = "default";
/** the file in the app's data folder (`<userData>`) that names the session the app last started its core on */
export const APP_SESSION_FILE = "hc-session";

/** the most an hc-session file may hold, and an endpoint in it */
const MAX_RECORD_BYTES = 8192;
const MAX_ENDPOINT_CHARS = 4096;

/** an endpoint a record may name: an absolute socket path, or a Windows pipe, on one line with no NUL */
const plainEndpoint = (endpoint: string): boolean =>
  endpoint.length > 0 && endpoint.length <= MAX_ENDPOINT_CHARS && !/[\n\0]/.test(endpoint) && (endpoint.startsWith("/") || endpoint.startsWith("\\\\.\\pipe\\"));

/**
 * Records `session` as the app's in `file` (written whole, then renamed into place), with `endpoint`, where its core
 * listened, on the next line: removal stops a core there only (before-remove.sh, stop-ovis-core.ps1). A record with no
 * endpoint stops nothing. A name hc would not take, or an endpoint no record may name, records none.
 */
export function writeAppSession(file: string, session: string, endpoint?: string): void {
  const name = plainSession(session);
  if (name === null || (endpoint !== undefined && !plainEndpoint(endpoint))) {
    rmSync(file, { force: true });
    return;
  }
  writeFileSync(`${file}.tmp`, `${name}\n${endpoint === undefined ? "" : `${endpoint}\n`}`);
  renameSync(`${file}.tmp`, file);
}

/**
 * What `file` records: its session, the name on its first line when hc takes it, and the endpoint on the second where
 * there is one (trailing newlines aside); null for no regular file, one past MAX_RECORD_BYTES, one with a NUL, more
 * lines, or an endpoint no record may name.
 */
export function readAppRecord(file: string): { session: string; endpoint: string | null } | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return null;
    const text = readFileSync(file, "utf8");
    if (text.includes("\0")) return null;
    const lines = text.replace(/\n+$/, "").split("\n");
    const session = plainSession(lines[0]!);
    if (session === null || lines.length > 2 || (lines.length === 2 && !plainEndpoint(lines[1]!))) return null;
    return { session, endpoint: lines[1] ?? null };
  } catch {
    return null;
  }
}

/** The session `file` records (readAppRecord), or null. */
export function readAppSession(file: string): string | null {
  return readAppRecord(file)?.session ?? null;
}

/** whether a core on hc session `session` is the app's, given the session it recorded (`readAppSession`) */
export const appOwnsSession = (session: string, recorded: string | null): boolean =>
  recorded !== null && plainSession(recorded) !== null && recorded !== SHARED_SESSION && session === recorded;

/**
 * What a running core where hc in an environment reaches is to the app: positively its own (`app`, at `socket`), none
 * there, or not known to be its own (`unknown`, and why). Only of `app` does Settings say a newer hc of the app's
 * waits for its next start (apps/host/herdr-core/newer-hc.ts).
 */
export type AppCore = { kind: "app"; socket: string } | { kind: "none" } | { kind: "unknown"; reason: string };

type Env = Record<string, string | undefined>;

/**
 * The core hc in `env` reaches, as the app's when the session it names is `recorded` (appOwnsSession), at that
 * session's own address (no HC_SOCKET elsewhere, no config that may name a socket: configMayNameSocket), and one
 * listener there is held only by processes whose own environment serves that session at that address. Linux reads
 * that from /proc (as before-remove.sh does); Windows lists the session's pipe, refusing a twin that differs only in
 * case (as stop-ovis-core.ps1 does), but cannot tell the session behind it; elsewhere nothing can, so a running core
 * there is never known to be the app's.
 */
export function appCore(env: Env, recorded: string | null, platform: NodeJS.Platform = process.platform): AppCore {
  const unknown = (reason: string): AppCore => ({ kind: "unknown", reason });
  const session = env["HC_SESSION"]?.trim() || "default";
  if (!appOwnsSession(session, recorded)) return unknown(`session ${session} is not the one the app recorded`);
  if (configMayNameSocket(configFile(env, platform))) return unknown("hc's config may name a socket of its own");
  const socket = sessionSocket(session, { env, platform });
  const identity = sameSocket(socket);
  if (env["HC_SOCKET"] && sameSocket(env["HC_SOCKET"]) !== identity) return unknown("HC_SOCKET names another socket");
  if (platform === "win32") return windowsPipe(socket);
  if (platform !== "linux") return existsSync(socket) ? unknown("the session behind a socket cannot be read here") : { kind: "none" };
  let listeners: string[];
  try { listeners = listening(readFileSync("/proc/net/unix", "latin1"), identity); } catch { return unknown("the listening sockets cannot be read"); }
  if (listeners.length === 0) return { kind: "none" };
  if (listeners.length > 1) return unknown("more than one listener is bound there");
  const holders = socketHolders(listeners[0]!);
  if (holders.length !== 1) return unknown(holders.length === 0 ? "no process is seen to hold the listener" : "more than one process holds the listener");
  const pid = holders[0]!;
  if (!servesSession(pid, session, identity, platform)) return unknown(`process ${pid} does not serve session ${session} there by its own environment`);
  return { kind: "app", socket };
}

/**
 * Where the core hc in `env` reaches listens, when that is where the app's removal will look for the session it names,
 * for the record (writeAppSession): no HC_SOCKET, and a config that names no socket for certain (configMayNameSocket).
 * On Linux that is the session's socket under the launch's own runtime folder, whichever it is: before-remove.sh stops
 * a core there only when every process holding it serves the recorded session at that very address by its own
 * environment (peer_serves). Elsewhere that session's own socket must be the very one stop-ovis-core.ps1 works out,
 * under the account's own home and name, never a name the launch was handed. Null otherwise.
 */
export function removableAddress(env: Env, platform: NodeJS.Platform = process.platform): string | null {
  if (env["HC_SOCKET"] || configMayNameSocket(configFile(env, platform))) return null;
  const session = env["HC_SESSION"]?.trim() || APP_SESSION;
  const launch = sessionSocket(session, { env, platform });
  if (platform === "linux") return isAbsolute(launch) ? launch : null;
  const user = userInfo();
  const remover = { HOME: user.homedir, USERNAME: user.username };
  return sameSocket(launch) === sameSocket(sessionSocket(session, { env: remover, home: user.homedir, platform })) ? launch : null;
}

/** Windows lists pipes but cannot say which session the server behind one serves: listed (or a case-only twin), never the app's for certain */
function windowsPipe(socket: string): AppCore {
  const name = socket.replace(/^\\\\\.\\pipe\\/i, "");
  let pipes: string[];
  try { pipes = readdirSync("\\\\.\\pipe\\"); } catch { return { kind: "unknown", reason: "the pipes cannot be listed" }; }
  if (pipes.some((pipe) => pipe.toLowerCase() === name.toLowerCase())) return { kind: "unknown", reason: "the session behind a pipe cannot be read on Windows" };
  return { kind: "none" };
}

/** the inodes of the listening sockets bound where `identity` names, from /proc/net/unix (Flags 00010000: listening; the path is the rest of the line) */
function listening(table: string, identity: string): string[] {
  const row = /^ *[0-9A-Fa-f]+: [0-9A-Fa-f]+ [0-9A-Fa-f]+ ([0-9A-Fa-f]+) [0-9A-Fa-f]+ [0-9A-Fa-f]+ +([0-9]+) (.+)$/;
  return table.split("\n").slice(1).flatMap((line) => {
    const match = row.exec(line);
    return match !== null && match[1] === "00010000" && isAbsolute(match[3]!) && sameSocket(match[3]!) === identity ? [match[2]!] : [];
  });
}

/** the processes holding socket inode `inode` open, among this user's (another's fds cannot be read, nor its core reached) */
function socketHolders(inode: string): number[] {
  const holders: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let fds: string[];
    try { fds = readdirSync(`/proc/${entry}/fd`); } catch { continue; }
    if (fds.some((fd) => { try { return readlinkSync(`/proc/${entry}/fd/${fd}`) === `socket:[${inode}]`; } catch { return false; } })) holders.push(Number(entry));
  }
  return holders;
}

/**
 * Whether process `pid` serves `session` where `identity` names by its own environment, as hc works it out: HC_SESSION
 * names the session, and HC_SOCKET is that socket, or, without one, its hc config names no socket and its session's
 * own socket is that one. Its environment is read NUL by NUL, so a line break inside a value stays part of it.
 */
function servesSession(pid: number, session: string, identity: string, platform: NodeJS.Platform): boolean {
  let own: Env;
  try { own = Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter((entry) => entry.includes("=")).map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)])); } catch { return false; }
  if (own["HC_SESSION"]?.trim() !== session) return false;
  const socket = own["HC_SOCKET"];
  if (socket) return isAbsolute(socket) && sameSocket(socket) === identity;
  if (!own["HOME"] || configMayNameSocket(configFile(own, platform))) return false;
  return sameSocket(sessionSocket(session, { env: own, home: own["HOME"], platform })) === identity;
}

/** hc's config.toml for `env`, as core-socket.ts coreSocket finds it */
function configFile(env: Env, platform: NodeJS.Platform): string {
  return join(env["XDG_CONFIG_HOME"] || join(userHome(env, platform), ".config"), "herdr-core", "config.toml");
}

/** the scalar a bare key may take on its line: a basic string, a literal string, a number, true or false, then maybe a comment */
const PLAIN = /^\s*([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[+-]?[0-9][0-9_]*(?:\.[0-9][0-9_]*)?(?:[eE][+-]?[0-9][0-9_]*)?|true|false)\s*(?:#.*)?$/;

/**
 * Whether hc's config at `path` may name a socket, read without a TOML parser (the desktop app's main process runs
 * under Node). It names none for certain only when it is not there, or when every line before its first table is
 * blank, a comment, or `<bare key other than socket> = <scalar>` whole on that line (PLAIN). Anything else (an array,
 * an inline table, a multiline string, a quoted or dotted key), a file that is no regular one, one larger than a
 * config, or one that cannot be read, may. before-remove.sh's config_names_socket and stop-ovis-core.ps1 read it the same way.
 */
export function configMayNameSocket(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return true;
    for (const line of readFileSync(fd, "utf8").split("\n")) {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      if (/^\s*\[/.test(line)) return false;
      const plain = PLAIN.exec(line);
      if (plain === null || plain[1] === "socket") return true;
    }
    return false;
  } catch { return true; }
  finally { closeSync(fd); }
}
