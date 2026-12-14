/**
 * Startup ownership (supervisor.lock, the remote bridge's descriptor lock, the bridge descriptor)
 * changes only under a kernel lock on a permanent sibling file, `<lock>.guard`: flock on POSIX, a
 * LockFileEx byte lock on Windows. Both key on the opened file object, not on how its path is
 * spelled, and both kernels release the lock when its holder dies. The guard is held only around
 * synchronous code, never across an await, and its file is never deleted: a starter may hold it.
 *
 * A new owner directory is published whole: written in a private sibling, then renamed into place.
 * An empty directory is therefore what an older version (or an interrupted one) left, and is
 * reclaimed. Older versions take no guard, so an old and a new version starting at the same moment
 * for the same lock is not protected: that mixed-version case is unsupported.
 */
import { dlopen, FFIType, read } from "bun:ffi";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openUnderWindowsDirectory } from "./held-open.ts";
import { legacyOwnerReplaced, newOwnerRecord, ownerGone, parseOwnerRecord, type OwnerRecord } from "./process-owner.ts";

export class OwnerGuardUnavailable extends Error {}
export class OwnerGuardBusy extends OwnerGuardUnavailable {}
export class OwnerGuardReleaseFailed extends Error {}

export interface PosixGuardCalls { flock(fd: number, operation: number): number; errno(): number; close(fd: number): void }
export interface WindowsGuardCalls {
  CreateFileW(path: Uint8Array, access: number, share: number, security: null, disposition: number, flags: number, template: null): bigint;
  LockFileEx(handle: bigint, flags: number, reserved: number, low: number, high: number, overlapped: Uint8Array): number;
  UnlockFileEx(handle: bigint, reserved: number, low: number, high: number, overlapped: Uint8Array): number;
  CloseHandle(handle: bigint): number;
  GetLastError(): number;
  GetFileInformationByHandle(handle: bigint, information: Uint8Array): number;
  GetFileInformationByHandleEx(handle: bigint, infoClass: number, information: Uint8Array, size: number): number;
}

export const guardLibrary: { path: string; posix?(calls: PosixGuardCalls): PosixGuardCalls; windows?(calls: WindowsGuardCalls): WindowsGuardCalls } = {
  path: process.platform === "darwin" ? "libSystem.B.dylib" : process.platform === "win32" ? "kernel32.dll" : "libc.so.6",
};

const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8, EINTR = 4;
/** what flock sets when LOCK_NB finds the lock held (EWOULDBLOCK, which is EAGAIN) */
const EWOULDBLOCK = process.platform === "darwin" ? 35 : 11;
const GENERIC_READ_WRITE = 0xc000_0000, FILE_SHARE_READ_WRITE = 3, OPEN_ALWAYS = 4, FILE_ATTRIBUTE_NORMAL = 0x80, LOCKFILE_EXCLUSIVE_LOCK = 2;
/** opens a link itself, never what it points to, as O_NOFOLLOW does on POSIX: a link planted as a lock file locks nothing elsewhere */
const FILE_FLAG_OPEN_REPARSE_POINT = 0x0020_0000;
const LOCKFILE_FAIL_IMMEDIATELY = 1, ERROR_LOCK_VIOLATION = 33;
const FILE_LIST_DIRECTORY = 0x1, FILE_READ_DATA = 0x1, FILE_WRITE_DATA = 0x2, FILE_TRAVERSE = 0x20, FILE_READ_ATTRIBUTES = 0x80, SYNCHRONIZE = 0x10_0000;
const OPEN_EXISTING = 3, FILE_FLAG_BACKUP_SEMANTICS = 0x0200_0000, FILE_SHARE_ALL = 7;
const FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
/** FileIdInfo, the class GetFileInformationByHandleEx answers FILE_ID_INFO for */
const FILE_ID_INFO_CLASS = 0x12;
const ERROR_NOT_SUPPORTED = 50, ERROR_INVALID_PARAMETER = 87;
const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;

const flockSymbol = { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } as const;
const errnoSymbol = { args: [], returns: FFIType.ptr } as const;
function posixLibrary(path: string): Omit<PosixGuardCalls, "close"> {
  const { symbols } = process.platform === "darwin"
    ? dlopen(path, { flock: flockSymbol, __error: errnoSymbol })
    : dlopen(path, { flock: flockSymbol, __errno_location: errnoSymbol });
  const location = "__error" in symbols ? symbols.__error : symbols.__errno_location;
  return {
    flock: (fd, operation) => symbols.flock(fd, operation),
    errno: () => { const at = location(); return at === null ? -1 : read.i32(at, 0); },
  };
}
function windowsLibrary(path: string) {
  return dlopen(path, {
    CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.u64 },
    LockFileEx: { args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    UnlockFileEx: { args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
    GetFileInformationByHandle: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    GetFileInformationByHandleEx: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  });
}
const libraries = new Map<string, ReturnType<typeof posixLibrary> | ReturnType<typeof windowsLibrary>>();
function library() {
  const path = guardLibrary.path;
  let loaded = libraries.get(path);
  if (!loaded) {
    try { loaded = process.platform === "win32" ? windowsLibrary(path) : posixLibrary(path); }
    catch (error) { throw new OwnerGuardUnavailable(`the file lock could not be loaded from ${path}: ${error instanceof Error ? error.message : error}`); }
    libraries.set(path, loaded);
  }
  return loaded;
}

const describeError = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error));

/** the Windows calls, as guardLibrary.windows may stand in for them */
function windowsCalls(): WindowsGuardCalls {
  const loaded: WindowsGuardCalls = (library() as ReturnType<typeof windowsLibrary>).symbols;
  return guardLibrary.windows ? guardLibrary.windows(loaded) : loaded;
}

/** A LockFileEx byte lock on the open file `handle` (named `path` in what it says), and its release; the handle is closed on failure and with the release. */
function lockWindowsHandle(calls: WindowsGuardCalls, handle: bigint, path: string, wait: boolean, shared: boolean): () => void {
  const overlapped = new Uint8Array(32);
  if (!calls.LockFileEx(handle, (shared ? 0 : LOCKFILE_EXCLUSIVE_LOCK) | (wait ? 0 : LOCKFILE_FAIL_IMMEDIATELY), 0, 1, 0, overlapped)) {
    const code = calls.GetLastError();
    const closed = calls.CloseHandle(handle) ? "" : `; closing it failed too (error ${calls.GetLastError()})`;
    if (!wait && code === ERROR_LOCK_VIOLATION) throw new OwnerGuardBusy(`${path} is held by another process${closed}`);
    throw new OwnerGuardUnavailable(`${path} could not be locked (error ${code})${closed}`);
  }
  return () => {
    const failures: string[] = [];
    if (!calls.UnlockFileEx(handle, 0, 1, 0, overlapped)) failures.push(`unlocking failed (error ${calls.GetLastError()})`);
    // closing releases the byte range even if the unlock failed, so it is always attempted
    if (!calls.CloseHandle(handle)) failures.push(`closing failed (error ${calls.GetLastError()})`);
    if (failures.length) throw new OwnerGuardReleaseFailed(`${path} was not released cleanly: ${failures.join("; ")}`);
  };
}

function lockGuard(path: string, wait = true, shared = false, folder = false, held?: (fd: number) => void): () => void {
  if (process.platform === "win32") {
    const calls = windowsCalls();
    const handle = calls.CreateFileW(Buffer.from(`${path}\0`, "utf16le"), GENERIC_READ_WRITE, FILE_SHARE_READ_WRITE, null, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, null);
    if (handle === INVALID_HANDLE) throw new OwnerGuardUnavailable(`${path} could not be opened (error ${calls.GetLastError()})`);
    return lockWindowsHandle(calls, handle, path, wait, shared);
  }
  const loaded: PosixGuardCalls = { ...(library() as ReturnType<typeof posixLibrary>), close: closeSync };
  const calls = guardLibrary.posix ? guardLibrary.posix(loaded) : loaded;
  let fd: number;
  // never through a link: a guard planted as one would make this create, and lock, a file elsewhere. A folder is
  // locked as it is, nothing written in it
  try { fd = openSync(path, folder ? constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW : constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600); }
  catch (error) { throw new OwnerGuardUnavailable(`${path} could not be opened: ${describeError(error)}`); }
  for (;;) {
    if (calls.flock(fd, (shared ? LOCK_SH : LOCK_EX) | (wait ? 0 : LOCK_NB)) === 0) break;
    const code = calls.errno();
    if (code === EINTR) continue;
    let closed = "";
    try { calls.close(fd); } catch (error) { closed = `; closing it failed too (${describeError(error)})`; }
    if (!wait && code === EWOULDBLOCK) throw new OwnerGuardBusy(`${path} is held by another process${closed}`);
    throw new OwnerGuardUnavailable(`${path} could not be locked (errno ${code})${closed}`);
  }
  held?.(fd);
  return () => {
    const failures: string[] = [];
    if (calls.flock(fd, LOCK_UN) !== 0) failures.push(`unlocking failed (errno ${calls.errno()})`);
    // closing releases the lock even if the unlock failed, so it is always attempted
    try { calls.close(fd); } catch (error) { failures.push(`closing failed (${describeError(error)})`); }
    if (failures.length) throw new OwnerGuardReleaseFailed(`${path} was not released cleanly: ${failures.join("; ")}`);
  };
}

/** A pinned folder (pinFolder), called to let go of it, and its handle, through which an entry in it is opened. */
export interface PinnedFolder { (): void; readonly handle: bigint }

/** a hold refused as the folder at the path is no longer the one pinned (holdInFolder) */
export class OwnerGuardMoved extends OwnerGuardUnavailable {}

/**
 * What `handle` is: its attributes (BY_HANDLE_FILE_INFORMATION), and its identity: the volume's 64-bit serial and the
 * 128-bit file id (FILE_ID_INFO), which ReFS keeps unique where the 64-bit index is not; where a file system answers no
 * file id (FAT32), the volume serial and 64-bit index. An id or index that names no one file (all zeros, all ones) is
 * no identity (null). Null as a whole when the handle cannot be read.
 */
function fileInformation(calls: WindowsGuardCalls, handle: bigint): { attributes: number; identity: string | null } | null {
  const information = new Uint8Array(52);
  if (calls.GetFileInformationByHandle(handle, information) === 0) return null;
  const view = new DataView(information.buffer);
  const attributes = view.getUint32(0, true);
  const id = new Uint8Array(24);
  if (calls.GetFileInformationByHandleEx(handle, FILE_ID_INFO_CLASS, id, id.byteLength) !== 0) {
    const file = id.subarray(8);
    const [low, high] = [file.subarray(0, 8), file.subarray(8)];
    // no id: all zeros or all ones, or NTFS's form of a 64-bit index that names no one file (all ones, zeros above)
    const none = file.every((byte) => byte === 0) || file.every((byte) => byte === 0xff)
      || (high.every((byte) => byte === 0) && low.every((byte) => byte === 0xff));
    return { attributes, identity: none ? null : `${new DataView(id.buffer).getBigUint64(0, true)}:${Buffer.from(file).toString("hex")}` };
  }
  // only a file system that keeps no file id (FAT32: not supported, or an invalid parameter) falls back to the index;
  // any other failure leaves no identity
  const why = calls.GetLastError();
  if (why !== ERROR_NOT_SUPPORTED && why !== ERROR_INVALID_PARAMETER) return { attributes, identity: null };
  const [high, low] = [view.getUint32(44, true), view.getUint32(48, true)];
  const none = (high === 0 && low === 0) || (high === 0xffff_ffff && low === 0xffff_ffff);
  return { attributes, identity: none ? null : `index:${view.getUint32(28, true)}:${high}:${low}` };
}

/** `handle` closed; what closing it says when it fails, to add to an earlier error */
function closed(calls: WindowsGuardCalls, handle: bigint): string {
  return calls.CloseHandle(handle) ? "" : `; closing it failed too (error ${calls.GetLastError()})`;
}

/**
 * Pins the folder `dir` on Windows until the returned release is called: a handle on the folder itself (a junction or
 * any other reparse point is refused, never followed), opened to list it, which takes part in the sharing checks, and
 * sharing no delete, so while it is open the folder cannot be renamed, moved or removed, and no junction can take its
 * place, even while nothing in it is open. An entry made in it through the handle (holdInFolder) stays in that folder.
 */
export function pinFolder(dir: string): PinnedFolder & { readonly identity: string } {
  const calls = windowsCalls();
  const handle = calls.CreateFileW(Buffer.from(`${dir}\0`, "utf16le"), FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ_WRITE, null, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null);
  if (handle === INVALID_HANDLE) throw new OwnerGuardUnavailable(`${dir} could not be opened (error ${calls.GetLastError()})`);
  const seen = fileInformation(calls, handle);
  if (seen === null) throw new OwnerGuardUnavailable(`${dir} could not be read (error ${calls.GetLastError()})${closed(calls, handle)}`);
  if ((seen.attributes & FILE_ATTRIBUTE_DIRECTORY) === 0 || (seen.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
    throw new OwnerGuardUnavailable(`${dir} is no folder of its own (a junction, a link or a file)${closed(calls, handle)}`);
  }
  // a folder its file system names no way apart from another cannot be checked to stay the one held
  if (seen.identity === null) throw new OwnerGuardMoved(`${dir} has no file id that tells it apart from another folder${closed(calls, handle)}`);
  const identity = seen.identity;
  return Object.assign(() => {
    if (!calls.CloseHandle(handle)) throw new OwnerGuardReleaseFailed(`${dir} was not released cleanly: closing failed (error ${calls.GetLastError()})`);
  }, { handle, identity });
}

/** the identity of what the path `dir` names now (its last name not followed), or null when it cannot be read */
function identityAt(calls: WindowsGuardCalls, dir: string): string | null {
  const handle = calls.CreateFileW(Buffer.from(`${dir}\0`, "utf16le"), FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, null, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, null);
  if (handle === INVALID_HANDLE) return null;
  const seen = fileInformation(calls, handle);
  // a look whose handle could not be closed is no look: it is not taken as a match
  if (!calls.CloseHandle(handle)) return null;
  return seen?.identity ?? null;
}

/**
 * Holds the file `name` in the folder `dir` on Windows for the rest of this process, as holdForLife does: the folder
 * pinned first (pinFolder) and the path checked to name that very folder still, as everything later writes there by the
 * path (OwnerGuardMoved when it no longer does); the file then opened, or made, through the folder's handle (no path
 * looked up again, never through a reparse point), and LockFileEx-locked `shared` or `exclusive`. The release lets go
 * of the lock, the file and the folder, in that order; a failure is reported with any earlier one.
 */
export function holdInFolder(dir: string, name: string, kind: "shared" | "exclusive"): HeldInFolder {
  const calls = windowsCalls();
  const pin = pinFolder(dir);
  const path = join(dir, name);
  const unpinAfter = (error: unknown): never => {
    try { pin(); } catch (left) { throw new OwnerGuardUnavailable(`${describeError(error)}; ${describeError(left)}`); }
    throw error;
  };
  // the path names the pinned folder before anything is made in it, and again once locked (below)
  if (identityAt(calls, dir) !== pin.identity) return unpinAfter(new OwnerGuardMoved(`${dir} is no longer the folder that was checked and held`));
  let handle: bigint;
  try {
    handle = openUnderWindowsDirectory(pin.handle, name, { access: FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE, share: FILE_SHARE_READ_WRITE, as: "file", create: true });
  } catch (error) { return unpinAfter(new OwnerGuardUnavailable(`${path} could not be opened: ${describeError(error)}`)); }
  // the lock file's own look: one that cannot be read, or is a reparse point, is closed here, once, before the folder
  const seen = fileInformation(calls, handle);
  if (seen === null) return unpinAfter(new OwnerGuardUnavailable(`${path} could not be read (error ${calls.GetLastError()})${closed(calls, handle)}`));
  if ((seen.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) return unpinAfter(new OwnerGuardUnavailable(`${path} is a link or another reparse point${closed(calls, handle)}`));
  let release: () => void;
  try { release = lockWindowsHandle(calls, handle, path, false, kind === "shared"); }
  catch (error) { return unpinAfter(error); }
  // once locked, the path must still name the pinned folder: everything after writes there by the path
  if (identityAt(calls, dir) !== pin.identity) {
    let left = "";
    try { release(); } catch (error) { left = `; ${describeError(error)}`; }
    return unpinAfter(new OwnerGuardMoved(`${dir} is no longer the folder that was checked and held${left}`));
  }
  return Object.assign(() => {
    let first: unknown = null;
    try { release(); } catch (error) { first = error; }
    try { pin(); } catch (error) { throw first === null ? error : new OwnerGuardReleaseFailed(`${describeError(first)}; ${describeError(error)}`); }
    if (first !== null) throw first;
  }, { heldAt: (path: string) => identityAt(calls, path) === pin.identity });
}

/** A hold holdInFolder took, called to let go of it; `heldAt` tells whether `path` names the folder it holds now. */
export interface HeldInFolder { (): void; heldAt(path: string): boolean }

export function guardPath(lockPath: string): string { return `${lockPath}.guard`; }

/**
 * Holds the file `path` for the rest of this process: `shared` beside other shared holders, `exclusive` alone. On POSIX
 * an flock on the file (made 0600 where absent, never through a link), on Windows a LockFileEx byte lock (shared or
 * exclusive likewise). The kernel drops the hold when the process ends, however it ends, so a killed holder keeps
 * nobody out.
 */
export function holdForLife(path: string, kind: "shared" | "exclusive"): () => void {
  return lockGuard(path, false, kind === "shared");
}

/**
 * Holds the folder `dir` itself for the rest of this process, POSIX only (an flock on the folder, never through a
 * link): `exclusive` alone, `shared` beside other shared holders. Nothing is written in it, so a holder that has to
 * leave the folder as it found it can. The kernel drops the hold when the process ends, however it ends.
 */
export function holdFolderForLife(dir: string, kind: "shared" | "exclusive" = "exclusive"): HeldFolder {
  if (process.platform === "win32") throw new OwnerGuardUnavailable("a folder cannot be locked on Windows: hold a file in it");
  let fd = -1;
  const release = lockGuard(dir, false, kind === "shared", true, (opened) => { fd = opened; });
  let seen: ReturnType<typeof fstatSync>;
  try { seen = fstatSync(fd); }
  catch (error) { release(); throw new OwnerGuardUnavailable(`${dir} could not be read once held: ${describeError(error)}`); }
  return Object.assign(release, { fd, dev: seen.dev, ino: seen.ino, uid: seen.uid, chmod: (mode: number) => fchmodSync(fd, mode) });
}

/**
 * A folder holdFolderForLife holds, called to let go of it, and the folder as the lock's own open of it saw it: what a
 * check compares the path with, so a folder put in its place after a look by name is told apart, and the mode set on
 * the very folder held. `fd` is that open itself, valid until the hold is let go of: what is reached through it
 * (/proc/self/fd/<fd> on Linux) is that folder, wherever a name points meanwhile.
 */
export interface HeldFolder {
  (): void;
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  chmod(mode: number): void;
}

export function withOwnerGuard<T>(lockPath: string, fn: () => T, { wait = true }: { wait?: boolean } = {}): T {
  const release = lockGuard(guardPath(lockPath), wait);
  let result: T;
  try { result = fn(); }
  catch (error) {
    try { release(); }
    catch (failed) {
      throw new OwnerGuardReleaseFailed(`${(failed as Error).message}, after: ${error instanceof Error ? error.message : error}`, { cause: error });
    }
    throw error;
  }
  release();
  return result;
}

interface OwnerSample { directory: string | null; pid: string | null; owner: string | null; recordedAt: number | null; unreadable: boolean }

/** A directory's identity: a removed directory's inode number is often handed to the next one, so its change time goes along. */
function directoryIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.ctimeMs}`;
}
function readOptional(path: string): { text: string | null; ok: boolean } {
  try { return { text: readFileSync(path, "utf8"), ok: true }; }
  catch (error) { return { text: null, ok: (error as NodeJS.ErrnoException).code === "ENOENT" }; }
}
function sample(lock: string): OwnerSample {
  let directory: string;
  try { directory = directoryIdentity(lock); }
  catch (error) {
    const absent = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { directory: null, pid: null, owner: null, recordedAt: null, unreadable: !absent };
  }
  const pid = readOptional(join(lock, "pid")), owner = readOptional(join(lock, "owner.json"));
  let recordedAt: number | null = null;
  try { recordedAt = statSync(join(lock, "pid")).mtimeMs; } catch {}
  return { directory, pid: pid.text, owner: owner.text, recordedAt, unreadable: !pid.ok || !owner.ok };
}
const same = (a: OwnerSample, b: OwnerSample) =>
  a.directory === b.directory && a.pid === b.pid && a.owner === b.owner && a.recordedAt === b.recordedAt && a.unreadable === b.unreadable;

function owner(state: OwnerSample): { pid: number; record: OwnerRecord | null } | null {
  if (state.pid === null || !/^\d+$/.test(state.pid.trim())) return null;
  const pid = Number(state.pid.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const record = state.owner === null ? null : parseOwnerRecord(state.owner);
  return { pid, record: record?.pid === pid ? record : null };
}

type Verdict = "absent" | "stale" | "live";
function verdict(state: OwnerSample): Verdict {
  if (state.directory === null) return state.unreadable ? "live" : "absent";
  if (state.unreadable) return "live";
  if (state.pid === null && state.owner === null) return "stale";
  const named = owner(state);
  if (!named || (state.owner !== null && parseOwnerRecord(state.owner) === null)) return "live";
  if (named.record?.birth) return ownerGone(named.record) ? "stale" : "live";
  return ownerGone({ pid: named.pid }) || (state.recordedAt !== null && legacyOwnerReplaced(named.pid, state.recordedAt)) ? "stale" : "live";
}

function describe(lock: string, state: OwnerSample): string {
  if (state.directory === null) return state.unreadable ? `lock ${lock}, unreadable` : `lock ${lock}, no owner`;
  if (state.pid === null && state.owner === null && !state.unreadable) return `lock ${lock}, record-less`;
  const named = owner(state);
  if (!named || state.unreadable) return `lock ${lock}, unknown owner`;
  return named.record ? `lock ${lock}, owner pid ${named.pid} generation ${named.record.generation}` : `lock ${lock}, owner pid ${named.pid}`;
}

export function liveOwner(lock: string): string | null {
  const state = sample(lock);
  return verdict(state) === "live" ? describe(lock, state) : null;
}

const RELEASE_WAIT_MS = 5_000;

export interface OwnerLockHooks { observed?(): void; locked?(): void; validated?(): void; staged?(staging: string): void }
export interface OwnerLease { record: OwnerRecord; release(): void; amend(write: (directory: string) => void): void }

/** Nothing is signalled beyond signal 0. */
export function acquireOwnerDirectory(lock: string, errors: { running: string; starting: string }, hooks: OwnerLockHooks = {}, { wait = true }: { wait?: boolean } = {}): OwnerLease {
  const seen = sample(lock);
  if (verdict(seen) === "live") throw new Error(`${errors.running} (${describe(lock, seen)})`);
  hooks.observed?.();
  const record = newOwnerRecord();
  let published: string;
  try {
    published = withOwnerGuard(lock, () => {
      hooks.locked?.();
      const now = sample(lock);
      if (!same(now, seen) || verdict(now) === "live") throw new Error(`${errors.starting} (${describe(lock, now)})`);
      hooks.validated?.();
      const staging = `${lock}.tmp-${randomBytes(8).toString("hex")}`;
      mkdirSync(staging, { mode: 0o700 });
      try {
        writeFileSync(join(staging, "pid"), String(record.pid), { mode: 0o600 });
        writeFileSync(join(staging, "owner.json"), JSON.stringify(record), { mode: 0o600 });
        hooks.staged?.(staging);
        if (now.directory !== null) rmSync(lock, { recursive: true });
        renameSync(staging, lock);
      } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        throw error;
      }
      return directoryIdentity(lock);
    }, { wait });
  } catch (error) {
    if (error instanceof OwnerGuardUnavailable) throw new Error(`${errors.starting} (${describe(lock, seen)}; ${error.message})`);
    if (error instanceof OwnerGuardReleaseFailed) throw new Error(`${errors.starting} (lock ${lock}; ${error.message})`, { cause: error });
    throw error;
  }
  return {
    record,
    release() {
      const deadline = Date.now() + RELEASE_WAIT_MS;
      for (;;) {
        try {
          withOwnerGuard(lock, () => {
            const now = sample(lock);
            if (now.directory === published && now.owner !== null && parseOwnerRecord(now.owner)?.generation === record.generation) rmSync(lock, { recursive: true, force: true });
          }, { wait });
          return;
        } catch (error) {
          if (error instanceof OwnerGuardBusy && Date.now() < deadline) { Bun.sleepSync(25); continue; }
          console.error(`Releasing the startup lock ${lock} failed: ${error instanceof Error ? error.message : error}`);
          return;
        }
      }
    },
    amend(write) {
      const deadline = Date.now() + RELEASE_WAIT_MS;
      for (;;) {
        try {
          withOwnerGuard(lock, () => {
            const now = sample(lock);
            if (now.directory !== published || now.owner === null || parseOwnerRecord(now.owner)?.generation !== record.generation) throw new Error(`the startup lock ${lock} is no longer this process's (${describe(lock, now)})`);
            write(lock);
            published = directoryIdentity(lock);
          }, { wait });
          return;
        } catch (error) {
          if (error instanceof OwnerGuardBusy && Date.now() < deadline) { Bun.sleepSync(25); continue; }
          throw error;
        }
      }
    },
  };
}
