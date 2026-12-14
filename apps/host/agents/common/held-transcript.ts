/** The transcript a gjc or omp process holds, from its store's sessions and terminal breadcrumbs. */

import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import nodePath, { join, type PlatformPath } from "node:path";

import { darwinTerminal } from "../../platform/darwin-process.ts";
import { processStartedAt } from "../../platform/process-start.ts";

export interface GjcTerminal { id: string; startedAt: number }

/**
 * Where `file` sits inside `root`, as path segments, or null when it is not inside. The
 * platform's own rules decide: a Windows path comes with backslashes and a drive letter whose
 * case means nothing, and a prefix test would take `sessions-evil` or a `..` for the store.
 */
export function storeRelative(root: string, file: string, paths: PlatformPath = nodePath): string[] | null {
  const relative = paths.relative(root, file);
  // another drive or share comes back absolute
  if (relative === "" || paths.isAbsolute(relative)) return null;
  const parts = relative.split(paths.sep);
  return parts[0] === ".." ? null : parts;
}

/**
 * GJC's native terminal-sessions key, not the most recently written cwd session. `environ`, when
 * given (null: unreadable), stands in for /proc/<pid>/environ, which is then never read here.
 */
export function gjcTerminal(pid: number, environ?: readonly string[] | null): GjcTerminal | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const startedAt = processStartedAt(pid);
      if (startedAt === null) return null;
      const env = environ === undefined ? readFileSync(`/proc/${pid}/environ`, "utf8").split("\0") : environ ?? [];
      const tmux = env.find((word) => word.startsWith("TMUX="))?.slice(5);
      const pane = env.find((word) => word.startsWith("TMUX_PANE="))?.slice(10);
      if (tmux && pane && /^%\d+$/.test(pane)) return { id: `tmux-${pane}`, startedAt };
      const tty = readlinkSync(`/proc/${pid}/fd/0`);
      if (!/^\/dev\/(?:pts\/\d+|tty[\w-]+)$/.test(tty)) return null;
      return { id: tty.slice(5).replaceAll("/", "-"), startedAt };
    }
    if (process.platform === "darwin") {
      // the terminal and the start from one kernel record, as `ps -o tty= -o lstart=` read them, without a
      // child process that holds the event loop
      const record = darwinTerminal(pid);
      return record !== null && /^ttys\d+$/.test(record.tty) ? { id: record.tty, startedAt: record.startedAt } : null;
    }
  } catch { }
  return null;
}

/**
 * The cwd a gjc or omp transcript names in its header (`{"type":"session",...}`), or null when
 * the file is not one. omp writes a title record before the header. Read bounded: only the
 * header decides, and a rejected candidate can be megabytes.
 */
function transcriptCwd(path: string): string | null {
  return transcriptHeader(path)?.cwd ?? null;
}

export function transcriptHeader(path: string): { cwd: string; version: unknown } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(4096);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const lines = buffer.subarray(0, size).toString("utf8").split("\n");
    let header = JSON.parse(lines[0] ?? "") as { type?: string; cwd?: unknown; version?: unknown };
    if (header.type === "title") header = JSON.parse(lines[1] ?? "") as { type?: string; cwd?: unknown; version?: unknown };
    return header.type === "session" && typeof header.cwd === "string" ? { cwd: header.cwd, version: header.version } : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Shared breadcrumb/descriptor lookup: GJC and omp subagents live beside their session file, so
 * this helper maps such a path to its parent, which must itself be a session inside the store once
 * links are followed. `depth` is where sessions sit: 2 for `<cwd>/<id>.jsonl`, 1 for a session
 * directory of omp's own holding `<id>.jsonl`.
 */
export function gjcSessionFile(root: string, path: string, paths: PlatformPath = nodePath, depth: 1 | 2 = 2): string | null {
  const parts = path.endsWith(".jsonl") ? storeRelative(root, path, paths) : null;
  if (!parts) return null;
  if (parts.length === depth) return path;
  if (parts.length !== depth + 1) return null;
  const session = paths.join(root, ...parts.slice(0, depth - 1), `${parts[depth - 1]!}.jsonl`);
  try {
    if (!statSync(session).isFile()) return null;
    // a parent linked out of the store is no session of it
    return storeRelative(realpathSync(root), realpathSync(session), paths)?.length === depth ? session : null;
  } catch { return null; }
}

/**
 * Where a store keeps its sessions and terminal breadcrumbs: `<agentDir>/sessions/<cwd>/<id>.jsonl`
 * and `<agentDir>/terminal-sessions` by default. omp can move either (omp.ts ompStoreLayout).
 */
export interface StoreRoots { sessions: string; terminalSessions: string; depth: 1 | 2 }

const defaultStoreRoots = (agentDir: string): StoreRoots =>
  ({ sessions: join(agentDir, "sessions"), terminalSessions: join(agentDir, "terminal-sessions"), depth: 2 });

export function terminalBreadcrumb(store: string | StoreRoots, cwd: string, terminalId: string, startedAt: number): string | null {
  if (!/^(?:pts-\d+|tty[\w-]+|tmux-%\d+)$/.test(terminalId) || !Number.isFinite(startedAt)) return null;
  const roots = typeof store === "string" ? defaultStoreRoots(store) : store;
  try {
    const marker = join(roots.terminalSessions, terminalId);
    const stat = statSync(marker);
    if (!stat.isFile() || stat.size > 8192 || stat.mtimeMs < startedAt - 1000) return null;
    const [savedCwd, savedPath] = readFileSync(marker, "utf8").split("\n");
    if (!savedCwd || !savedPath || realpathSync(savedCwd) !== realpathSync(cwd)) return null;
    // omp writes a relative session directory as given, relative to a directory nothing proves
    if (!nodePath.isAbsolute(savedPath)) return null;
    const root = realpathSync(roots.sessions);
    const saved = realpathSync(savedPath);
    if (!statSync(saved).isFile()) return null;
    const path = gjcSessionFile(root, saved, nodePath, roots.depth);
    if (!path) return null;
    const headerCwd = transcriptCwd(path);
    return headerCwd && realpathSync(headerCwd) === realpathSync(cwd) ? path : null;
  } catch { return null; }
}

/**
 * The transcript an agent's processes show, from its store's `roots` (GJC and omp lay theirs out
 * alike): an exact open transcript first, then the terminal-scoped breadcrumb written
 * during the process's lifetime. A directory descriptor or cwd proves only the store, not the
 * active session; never infer ownership from cwd or session recency. `path` is null unless
 * exactly one transcript qualifies; `found` says how many did. `environOf` supplies a process's
 * environment already read elsewhere, so none is read here; undefined for a pid reads it.
 * `openFilesOf` supplies the files a process holds open where there is no /proc (lsof on macOS
 * herdr-core); there they are the only proof, and with none held no breadcrumb stands in (#3365).
 * There a process whose listing held a name that could not be read (null), or that holds a `.jsonl` in
 * the store that does not resolve, may hold the very session: nothing is bound for the pane then. So may a
 * held `.jsonl` lsof names under neither the store's configured root nor its canonical one (lsof lists
 * resolved paths, so a store reached through a link is placed by the canonical root).
 */
export function heldTranscript(roots: StoreRoots, cwd: string, pids: readonly number[], probe: HeldProbe = {}): { path: string | null; found: number } {
  const { environOf, openFilesOf } = probe;
  let root: string;
  try { root = realpathSync(roots.sessions); }
  catch { return { path: null, found: 0 }; }
  const open = new Set<string>();
  const breadcrumbs = new Set<string>();
  let unreadable = false;
  for (const pid of pids) {
    const terminal = gjcTerminal(pid, environOf?.(pid));
    if (terminal) {
      const path = terminalBreadcrumb(roots, cwd, terminal.id, terminal.startedAt);
      if (path) breadcrumbs.add(path);
    }
    let held: readonly string[] = [];
    if (openFilesOf) {
      const listed = openFilesOf(pid);
      if (listed === null) { unreadable = true; continue; }
      held = listed;
    }
    else try { held = readdirSync(`/proc/${pid}/fd`).map((fd) => `/proc/${pid}/fd/${fd}`); } catch { /* no /proc: the native breadcrumb */ }
    for (const entry of held) {
      if (openFilesOf) {
        const target = listedSession(roots, root, entry);
        if (target === null) continue;
        // a held session whose header cannot be read, or is no session header, may be the pane's: unproved
        const header = target === "unproved" ? null : transcriptCwd(target);
        const same = header === null ? null : sameCwd(header, cwd);
        if (same === null) unreadable = true;
        else if (same) open.add(target);
        continue;
      }
      try {
        const file = realpathSync(readlinkSync(entry));
        const target = statSync(file).isFile() ? gjcSessionFile(root, file, nodePath, roots.depth) : null;
        if (target && transcriptCwd(target) === cwd) open.add(target);
      } catch { }
    }
  }
  if (unreadable) return { path: null, found: 0 };
  const candidates = open.size > 0 || openFilesOf ? open : breadcrumbs;
  return { path: candidates.size === 1 ? [...candidates][0]! : null, found: candidates.size };
}

/**
 * The session a name lsof listed (macOS, where it is the only proof) is, placed by the name as listed: a
 * subagent's file maps to the parent its listed directory names, never the one a link below the root
 * resolves to. null for a name that is no session of the store; "unproved" for a `.jsonl` that may be one
 * but is placed under neither the store's configured root nor its canonical one (lsof lists resolved
 * paths), has a link or anything but a directory below the root, or does not resolve. A spelling that
 * names the store only once resolved (another case, Unicode form or `/private` alias) is refused too:
 * that fails closed.
 */
function listedSession(roots: StoreRoots, root: string, entry: string): string | null | "unproved" {
  if (!entry.endsWith(".jsonl")) return null;
  const base = storeRelative(roots.sessions, entry) !== null ? roots.sessions : storeRelative(root, entry) !== null ? root : null;
  if (base === null) return "unproved";
  const parts = storeRelative(base, entry)!;
  if (parts.length !== roots.depth && parts.length !== roots.depth + 1) return null;
  try {
    for (let at = 1; at < parts.length; at += 1) {
      if (!lstatSync(join(base, ...parts.slice(0, at))).isDirectory()) return "unproved";
    }
    if (!lstatSync(entry).isFile()) return "unproved";
    // a subagent's parent transcript that is a link may name any session of the store
    if (parts.length === roots.depth + 1 && !lstatSync(join(base, ...parts.slice(0, -2), `${parts.at(-2)!}.jsonl`)).isFile()) return "unproved";
  } catch { return "unproved"; }
  return gjcSessionFile(root, join(root, ...parts), nodePath, roots.depth);
}

function sameCwd(header: string, cwd: string): boolean | null {
  try { return realpathSync(header) === realpathSync(cwd); } catch { return null; }
}

export interface HeldProbe {
  environOf?: (pid: number) => readonly string[] | null | undefined;
  openFilesOf?: (pid: number) => readonly string[] | null;
}
