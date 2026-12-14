import { afterEach, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreEndpoint, CoreLockRefusal, coreLockName, takeCoreLock } from "./core-lock.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** a folder of the test's own */
function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "core-lock-key-")));
  cleanups.push(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

const posix = process.platform !== "win32";
const refused = (path: string): boolean => { try { coreEndpoint(path, "linux"); return false; } catch (error) { return error instanceof CoreLockRefusal; } };
/** a folder's identity as the key names it */
const identity = (dir: string): string => { const { dev, ino } = statSync(dir, { bigint: true }); return `${dev}:${ino}`; };

it.skipIf(!posix)("keys a socket by its folder's identity: a folder missing at the first check and named another way by the next one gets the same key", () => {
  const root = folder();
  const first = coreEndpoint(join(root, "x", "hc.sock"), "linux");
  // another process makes the folder its own way meanwhile, where the first check left it missing: a link to another folder
  if (!existsSync(join(root, "x"))) { mkdirSync(join(root, "real")); symlinkSync(join(root, "real"), join(root, "x")); }
  // the next server names that folder as the filesystem does now
  const next = coreEndpoint(join(realpathSync(join(root, "x")), "hc.sock"), "linux");
  expect(next.key).toBe(first.key);
});

it.skipIf(!posix)("gives a link to the socket's folder, a `..` spelling of it and the socket's own link one key, and two folders two keys", () => {
  const root = folder();
  const a = coreEndpoint(join(root, "a", "hc.sock"), "linux");
  symlinkSync(join(root, "a"), join(root, "linked"));
  symlinkSync(join(root, "a", "hc.sock"), join(root, "alias.sock"));
  for (const spelling of [join(root, "linked", "hc.sock"), `${root}/a/../a/hc.sock`, join(root, "alias.sock")]) {
    expect({ spelling, key: coreEndpoint(spelling, "linux").key }).toEqual({ spelling, key: a.key });
  }
  expect(a.key).toBe(`${identity(join(root, "a"))}/hc.sock`);
  expect(coreEndpoint(join(root, "b", "hc.sock"), "linux").key).not.toBe(a.key);
});

it.skipIf(!posix)("makes the socket's missing folders as hc would, readable by the user alone, and keys a socket name by its ASCII lower case", () => {
  const root = folder();
  const ab = coreEndpoint(join(root, "run", "sub", "AB.sock"), "linux");
  expect(statSync(join(root, "run", "sub")).mode & 0o777).toBe(0o700);
  expect(coreEndpoint(join(root, "run", "sub", "ab.sock"), "linux").key).toBe(ab.key);
  expect(ab.key).toBe(`${identity(join(root, "run", "sub"))}/ab.sock`);
  // the socket keeps its own spelling
  expect(ab.path).toBe(join(root, "run", "sub", "AB.sock"));
  // one lock for both spellings, also here on a case-sensitive volume: a second server is refused, never let in
  const held = takeCoreLock(ab, "linux");
  expect(held).not.toBeNull();
  try { expect(takeCoreLock(coreEndpoint(join(root, "run", "sub", "ab.sock"), "linux"), "linux")).toBeNull(); }
  finally { held!(); }
});

it.skipIf(!posix)("refuses a socket name with any non-ASCII or unprintable character; a folder's name does not matter", () => {
  const root = folder();
  for (const name of ["ß.sock", "ẞ.sock", "ς.sock", "a\u00ADb.sock", "x\u0345\u0301.sock", "작업.sock", "hc\u0001.sock"]) {
    expect({ name, refused: refused(join(root, name)) }).toEqual({ name, refused: true });
  }
  expect(coreEndpoint(join(root, "작업", "HC.sock"), "linux").key).toBe(`${identity(join(root, "작업"))}/hc.sock`);
});

it.skipIf(!posix || process.getuid?.() === 0)("refuses a socket whose folder cannot be made, and makes nothing", () => {
  const root = folder();
  mkdirSync(join(root, "locked"), { mode: 0o500 });
  chmodSync(join(root, "locked"), 0o500);
  writeFileSync(join(root, "file"), "");
  for (const socket of [join(root, "locked", "new", "hc.sock"), join(root, "file", "new", "hc.sock")]) {
    expect({ socket, refused: refused(socket) }).toEqual({ socket, refused: true });
  }
  expect(existsSync(join(root, "locked", "new"))).toBe(false);
});

it("names a Windows pipe's lock in the machine-wide namespace the pipe lives in, one name for every spelling of the pipe", () => {
  const names = ["\\\\.\\pipe\\herdr-core-u-default.sock", "\\\\.\\PIPE\\Herdr-Core-U-Default.sock", "\\\\.\\pipe\\x\\..\\herdr-core-u-default.sock"].map((pipe) => coreLockName(coreEndpoint(pipe, "win32"), "win32"));
  expect(new Set(names).size).toBe(1);
  expect(names[0]).toStartWith("Global\\ovis-core-");
});
