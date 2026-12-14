/**
 * What a unit test file left running once its test process ended (scripts/ci-tests.ts fails the file for it). A
 * process counts when, on Linux, it carries the file run's RUN_TOKEN in the environment it started with (a child the
 * file started with `detached: true` has left the group but still inherited the token, which is random for each file
 * run, so no other run's process carries it), or when it is in the file's process group, whose leader scripts/ci-tests.ts
 * keeps alive until this search is done (a group's number is given to no other process while its leader lives, so every
 * member is the file's). A zombie has already ended and does not count.
 *
 * Limits: a child started with an environment of its own (without the token) that also left the group is not seen,
 * nor, off Linux, any child outside the group (macOS's `ps` shows no environment); on Windows nothing is searched.
 * No signal goes to the group as such. On Linux a process is sent SIGKILL only after its start time is read again
 * and found unchanged, so a pid given to a new process meanwhile is left alone (bar the instant between that read and
 * the signal); off Linux only after `ps` lists it again with the same group and command.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";

/** The variable that marks every process one file run started, its value unique to that run. */
export const RUN_TOKEN = "OVIS_TEST_FILE_RUN";
const PS_LIMIT_MS = 5_000;

export interface Leftover {
  readonly pid: number;
  readonly command: string;
  /** /proc's start time (clock ticks since boot), which tells this process from a later one given the same pid */
  readonly started: string | null;
  readonly inGroup: boolean;
}

interface Proc {
  readonly pid: number;
  readonly group: number;
  readonly state: string;
  readonly started: string;
  readonly flags: number;
}

/** `/proc/<pid>/stat`'s state, process group, flags and start time; the command name, in parentheses, may itself hold spaces and ")". */
export function parseStat(pid: number, stat: string): Proc | null {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  const group = Number(fields[2]);
  const flags = Number(fields[6]);
  const started = fields[19];
  return state && Number.isInteger(group) && started ? { pid, state, group, started, flags: Number.isInteger(flags) ? flags : 0 } : null;
}

const read = (path: string): string | null => {
  // UTF-8, as a command line is mostly written: the token's ASCII reads the same either way
  try { return readFileSync(path, "utf8"); } catch { return null; }
};

const startOf = (pid: number): string | null => {
  const stat = read(`/proc/${pid}/stat`);
  return stat === null ? null : parseStat(pid, stat)?.started ?? null;
};

/** A process a look could not tell yet: of this user, outside the group and the token, its environment read empty. */
export interface Pending {
  readonly pid: number;
  readonly started: string;
}

/** What one look found, and the processes it could not tell yet (a detached child of the file caught mid-exec looks so). */
export interface Search {
  readonly found: Leftover[];
  readonly pending: Pending[];
}

/** PF_KTHREAD in /proc/<pid>/stat's flags: a kernel thread, which has no environment. */
const KERNEL_THREAD = 0x0020_0000;

/**
 * The processes under `root` (/proc) in process group `group` or that carry `token`. A live process of this user that
 * is in neither, started at or after `since` (the file run's anchor, in /proc's start ticks), and whose environment reads
 * empty is pending: while execve has put in a new program's memory but not yet its environment (the kernel's env_end is
 * still 0), a detached child of the file shows neither the group nor the token. It is only a reason to look again: a
 * process whose environment stays empty (`env -i`) is not the file's, as far as this check can tell.
 */
export function findLeftoversIn(root: string, group: number, token: string, skip: readonly number[], since = 0): Search {
  const mark = `${RUN_TOKEN}=${token}`;
  // /proc/<pid> belongs to the process's effective user
  const uid = process.geteuid?.() ?? -1;
  const found: Leftover[] = [];
  const pending: Pending[] = [];
  for (const name of readdirSync(root)) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0 || skip.includes(pid)) continue;
    const stat = read(`${root}/${pid}/stat`);
    const proc = stat === null ? null : parseStat(pid, stat);
    if (proc === null || proc.state === "Z" || proc.state === "X") continue;
    // group 0 holds the kernel's threads
    const inGroup = group > 0 && proc.group === group;
    if (!inGroup) {
      const environ = read(`${root}/${pid}/environ`);
      if (environ === "") {
        if ((proc.flags & KERNEL_THREAD) === 0 && Number(proc.started) >= since && ownedBy(`${root}/${pid}`, uid)) pending.push({ pid, started: proc.started });
        continue;
      }
      if (!(environ ?? "").split("\0").includes(mark)) continue;
    }
    const command = (read(`${root}/${pid}/cmdline`) ?? "").split("\0").filter(Boolean).join(" ");
    found.push({ pid, command: command || `[${stat!.slice(stat!.indexOf("(") + 1, stat!.lastIndexOf(")"))}]`, started: proc.started, inGroup });
  }
  return { found, pending };
}

const ownedBy = (path: string, uid: number): boolean => {
  try { return statSync(path).uid === uid; } catch { return false; }
};

// elsewhere (macOS) `ps` lists the group's processes alone; null when it could not list them in time
async function psLeftovers(group: number, skip: readonly number[]): Promise<Search | null> {
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=", "-o", "pgid=", "-o", "stat=", "-o", "args="], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: PS_LIMIT_MS, killSignal: "SIGKILL" });
  const [text, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
  if (code !== 0) return null;
  const found = text.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) return [];
    const pid = Number(match[1]);
    return Number(match[2]) === group && !skip.includes(pid) && !match[3]!.startsWith("Z") ? [{ pid, command: match[4]!.trim(), started: null, inGroup: true }] : [];
  });
  return { found, pending: [] };
}

/**
 * The live processes in process group `group` or that carry `token`, those in `skip` excepted, and on Linux those not yet
 * told (`since`: see findLeftoversIn); null when they could not be listed.
 */
export function findLeftovers(group: number, token: string, skip: readonly number[] = [process.pid], since = 0): Promise<Search | null> {
  return process.platform === "linux" ? Promise.resolve(findLeftoversIn("/proc", group, token, skip, since)) : psLeftovers(group, skip);
}

export type Finder = () => Promise<Search | null>;

/** How many looks one settledLook makes at most, for processes it could not tell yet. */
const MAX_SETTLE_LOOKS = 10;

const identity = ({ pid, started }: { pid: number; started: string | null }): string => `${pid}:${started}`;

/**
 * One look, made again (every 50 ms, a retry interval and no bound on an exec) while it holds a process not seen pending
 * before (`seen`, by pid and start time): the next look finds it past its exec, carrying the token or not. A process
 * pending on two looks is not taken for the file's. One already found (`carried`, from an earlier look, or by an earlier
 * look of this one) stays found while a later look still lists it, found or pending (it may be in an exec of its own),
 * and goes once a look no longer does. `failed` when a look could not list the processes: what was found before it is
 * still given.
 */
async function settledLook(search: Finder, seen: Set<string>, carried: readonly Leftover[] = []): Promise<{ found: Leftover[]; failed: boolean }> {
  const keep = (look: Search, earlier: readonly Leftover[]): Leftover[] => {
    const listed = new Set([...look.found, ...look.pending].map(identity));
    const now = new Set(look.found.map(identity));
    return [...look.found, ...earlier.filter((leftover) => listed.has(identity(leftover)) && !now.has(identity(leftover)))];
  };
  let result = await search();
  if (result === null) return { found: [...carried], failed: true };
  let found = keep(result, carried);
  for (let looks = 1; looks < MAX_SETTLE_LOOKS; looks++) {
    const fresh = result.pending.filter((candidate) => !seen.has(identity(candidate)));
    for (const candidate of fresh) seen.add(identity(candidate));
    if (fresh.length === 0) break;
    await Bun.sleep(50);
    const again: Search | null = await search();
    if (again === null) return { found, failed: true };
    found = keep(again, found);
    result = again;
  }
  return { found, failed: false };
}

/**
 * What is still running of the file run after a grace of `graceMs`, in which a process that is already ending may exit
 * by itself: one the file killed and did not wait for, or a heartbeat loop that ends at its next write once the test's
 * end closed its pipe (apps/host/services/machines/pc-install.ts writes every 2 s). Each is then sent SIGKILL once it
 * is found to be the same process again, and the search is made again for any it started meanwhile, a few times.
 * Every look is made again while it holds a process it could not tell yet (settledLook). `unknown` when a search could
 * not list the processes: what earlier ones found is still reported.
 */
export async function endLeftovers(group: number, token: string, graceMs = 5_000, find?: Finder, skip: readonly number[] = [process.pid]): Promise<{ left: Leftover[]; unknown: boolean }> {
  // a process that started before the file run's anchor (the group's leader) is not the file's
  const since = Number(startOf(group) ?? 0);
  const search: Finder = find ?? (() => findLeftovers(group, token, skip, since));
  const seen = new Set<string>();
  const deadline = Date.now() + graceMs;
  let unknown = false;
  const look = async (): Promise<Leftover[]> => {
    const result = await settledLook(search, seen);
    if (result.failed) unknown = true;
    return result.found;
  };
  const first = await settledLook(search, seen);
  if (first.failed) unknown = true;
  let left = first.found;
  while (left.length > 0 && Date.now() < deadline) {
    await Bun.sleep(50);
    // what was found carries over: a look that sees it mid-exec of its own keeps it, one that fails keeps it too
    const again = await settledLook(search, seen, left);
    left = again.found;
    if (again.failed) { unknown = true; break; }
  }
  const reported = new Map<number, Leftover>();
  for (let round = 0; round < 3 && left.length > 0; round++) {
    const listed = process.platform === "linux" ? null : await search();
    if (process.platform !== "linux" && listed === null) unknown = true;
    for (const leftover of left) {
      reported.set(leftover.pid, leftover);
      const same = leftover.started !== null
        ? startOf(leftover.pid) === leftover.started
        : (listed?.found ?? []).some((other) => other.pid === leftover.pid && other.command === leftover.command);
      if (same) try { process.kill(leftover.pid, "SIGKILL"); } catch {}
    }
    left = (await look()).filter((leftover) => !reported.has(leftover.pid) || reported.get(leftover.pid)!.started !== leftover.started);
  }
  return { left: [...reported.values()], unknown };
}

/** A file run's exit: its test process's, but 1 when it left a process, its output stayed open, or its processes could not be listed. */
export const fileExit = (exit: number, left: readonly Leftover[], unknown: boolean, complete: boolean): number =>
  exit === 0 && (left.length > 0 || unknown || !complete) ? 1 : exit;

export const leftoverReport = (left: readonly Leftover[]): string =>
  `ci-tests: the file left ${left.length} ${left.length === 1 ? "process" : "processes"} running after its tests ended, sent SIGKILL; a test must stop what it starts:\n`
  + left.map(({ pid, command }) => `  pid ${pid}: ${command.length > 300 ? `${command.slice(0, 297)}...` : command}`).join("\n");

/**
 * A stream read to its end in the background; `within` gives what was read once it ended, or once `ms` passed after the
 * call, whichever is first (something the file left may hold its output open past every kill), and stops reading then.
 */
export function collectOutput(stream: ReadableStream<Uint8Array>): { within(ms: number): Promise<{ text: string; complete: boolean }> } {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let complete = false;
  const pumped = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { complete = true; return; }
      chunks.push(value);
    }
  })().catch(() => {});
  return {
    async within(ms) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
      await Promise.race([pumped, limit]);
      clearTimeout(timer);
      // taken before the cancel, which ends the pending read as if the stream had ended
      const ended = complete;
      if (!ended) await reader.cancel().catch(() => {});
      return { text: Buffer.concat(chunks).toString("utf8"), complete: ended };
    },
  };
}
