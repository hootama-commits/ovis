import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifySuiteRecord } from "../../../packages/crypto/suite-record.ts";
import { privateStateFs } from "../platform/private-state.ts";
import { loadRelayIdentity } from "./identity.ts";
import { forgetIssuedSeq, PC_SUITES, pcSuites, signedSuiteRecord, suitesPath, suitesSeq } from "./suites.ts";

const dirs: string[] = [];
const restores: (() => void)[] = [];
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What `console[level]` said from here on, said to nobody else. */
function said(level: "error" | "warn"): () => string[] {
  const spy = spyOn(console, level).mockImplementation(() => {});
  restores.push(() => spy.mockRestore());
  return () => spy.mock.calls.map((call) => String(call[0]));
}

function stateDir(stored?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-relay-suites-"));
  dirs.push(dir);
  if (stored !== undefined) {
    mkdirSync(join(dir, "relay"), { recursive: true });
    writeFileSync(suitesPath(dir), stored);
  }
  return dir;
}

const saved = (dir: string): unknown => JSON.parse(readFileSync(suitesPath(dir), "utf8"));

describe("the suite record's seq file", () => {
  it("starts at the clock when there is no file, and writes it, saying nothing", () => {
    const errors = said("error");
    const dir = stateDir();
    expect(suitesSeq(dir, [1], 1_000)).toBe(1_000);
    expect(saved(dir)).toEqual({ v: 1, seq: 1_000, suites: [1] });
    expect(errors()).toEqual([]);
  });

  it("keeps the stored seq for the same set, even when the clock went back or on", () => {
    const dir = stateDir(JSON.stringify({ v: 1, seq: 5_000, suites: [1] }));
    expect(suitesSeq(dir, [1], 1_000)).toBe(5_000);
    expect(suitesSeq(dir, [1], 9_000)).toBe(5_000);
    expect(saved(dir)).toEqual({ v: 1, seq: 5_000, suites: [1] });
  });

  it("moves past the stored seq for another set: one more than it, or the clock when that is later", () => {
    const behind = stateDir(JSON.stringify({ v: 1, seq: 5_000, suites: [2, 1] }));
    expect(suitesSeq(behind, [1], 1_000)).toBe(5_001);
    expect(saved(behind)).toEqual({ v: 1, seq: 5_001, suites: [1] });
    const ahead = stateDir(JSON.stringify({ v: 1, seq: 5_000, suites: [2, 1] }));
    expect(suitesSeq(ahead, [1], 9_000)).toBe(9_000);
  });

  it.each([["not JSON", "{"], ["another version", JSON.stringify({ v: 2, seq: 5_000, suites: [1] })],
    ["a seq of 0", JSON.stringify({ v: 1, seq: 0, suites: [1] })], ["suites that are not integers", JSON.stringify({ v: 1, seq: 5_000, suites: ["1"] })]])(
    "replaces a file that cannot be read (%s) with one that starts at the clock, and says so on this PC", (_, stored) => {
      const errors = said("error");
      const dir = stateDir(stored);
      expect(suitesSeq(dir, [1], 1_000)).toBe(1_000);
      expect(saved(dir)).toEqual({ v: 1, seq: 1_000, suites: [1] });
      expect(errors().filter((line) => line.includes("could not be read"))).toHaveLength(1);
    });

  it("never issues a seq below the highest it issued when the file goes back, and says so", () => {
    const errors = said("error");
    const dir = stateDir(JSON.stringify({ v: 1, seq: 5_000, suites: [1] }));
    expect(suitesSeq(dir, [1], 1_000)).toBe(5_000);
    writeFileSync(suitesPath(dir), JSON.stringify({ v: 1, seq: 3_000, suites: [1] }));
    expect(suitesSeq(dir, [1], 1_000)).toBe(5_001);
    expect(saved(dir)).toEqual({ v: 1, seq: 5_001, suites: [1] });
    expect(errors().filter((line) => line.includes("went back from seq 5000 to 3000"))).toHaveLength(1);
  });

  it("issues no seq past 2^53-1: the file stays, and the PC signs no record but says why", () => {
    const errors = said("error");
    const last = JSON.stringify({ v: 1, seq: Number.MAX_SAFE_INTEGER, suites: [2, 1] });
    const dir = stateDir(last);
    const identity = loadRelayIdentity(dir);
    expect(suitesSeq(dir, [1], 1_000)).toBeUndefined();
    expect(signedSuiteRecord(dir, identity, [1], () => 1_000)).toBeUndefined();
    expect(readFileSync(suitesPath(dir), "utf8")).toBe(last);
    expect(errors().filter((line) => line.includes("cannot go past"))).toHaveLength(2);
  });

  /** Runs `body` as if this PC were on `platform`: the private-state helper and suites.ts read it when they are called. */
  function on(platform: NodeJS.Platform, body: () => void): void {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: platform });
    try { body(); } finally { Object.defineProperty(process, "platform", real); }
  }

  /** The folder's flush fails wherever the helper tries one (it opens the folder with "r", then flushes it). */
  function folderFlushFails(): void {
    const folders = new Set<number>();
    const open = privateStateFs.openSync;
    const fsync = privateStateFs.fsyncSync;
    const opening = spyOn(privateStateFs, "openSync").mockImplementation((...args: Parameters<typeof open>) => {
      const fd = open(...args);
      if (args[1] === "r") folders.add(fd);
      return fd;
    });
    const flushing = spyOn(privateStateFs, "fsyncSync").mockImplementation((fd: number) => {
      if (folders.has(fd)) throw new Error("EIO");
      fsync(fd);
    });
    restores.push(() => { opening.mockRestore(); flushing.mockRestore(); });
  }

  // a folder can be opened and flushed only off Windows, so this one runs where the host is not Windows
  it.skipIf(process.platform === "win32")("says so where the folder of a new seq could be flushed and was not", () => {
    const warnings = said("warn");
    folderFlushFails();
    const dir = stateDir();
    on("linux", () => expect(suitesSeq(dir, [1], 1_000)).toBe(1_000));
    expect(saved(dir)).toEqual({ v: 1, seq: 1_000, suites: [1] });
    expect(warnings().filter((line) => line.includes("was not flushed"))).toHaveLength(1);
  });

  it("writes a new seq without a word on Windows, where the helper flushes no folder", () => {
    const warnings = said("warn");
    folderFlushFails();
    const dir = stateDir();
    on("win32", () => expect(suitesSeq(dir, [1], 1_000)).toBe(1_000));
    expect(saved(dir)).toEqual({ v: 1, seq: 1_000, suites: [1] });
    expect(warnings().filter((line) => line.includes("was not flushed"))).toEqual([]);
  });

  it("keeps the floor of the seqs it issued when the file is lost, and drops it with the identity", () => {
    said("error");
    const dir = stateDir(JSON.stringify({ v: 1, seq: Number.MAX_SAFE_INTEGER, suites: [1] }));
    expect(suitesSeq(dir, [1], 2_000)).toBe(Number.MAX_SAFE_INTEGER);
    rmSync(suitesPath(dir));
    // the same identity: a lost file does not bring an issued seq back
    expect(suitesSeq(dir, [1], 2_000)).toBeUndefined();
    forgetIssuedSeq(dir);
    expect(suitesSeq(dir, [1], 2_000)).toBe(2_000);
  });

  it("signs the PC's suites with its identity's suite key, under the seq the file holds", () => {
    const dir = stateDir();
    const identity = loadRelayIdentity(dir);
    const record = signedSuiteRecord(dir, identity, PC_SUITES, () => 7_000);
    expect(verifySuiteRecord(record, identity.server_id)).toBe(true);
    expect(record).toMatchObject({ server_id: identity.server_id, suites: [2, 1], seq: 7_000 });
    expect(signedSuiteRecord(dir, identity, PC_SUITES, () => 8_000)?.seq).toBe(7_000);
    // the kill switch's reading moves the record to [1] under a new seq
    expect(signedSuiteRecord(dir, identity, [1], () => 8_000)).toMatchObject({ suites: [1], seq: 8_000 });
  });
});

describe("the kill switch", () => {
  it("accepts suite 2 then suite 1 by default, and suite 1 alone with OVIS_RELAY_SUITE2=0", () => {
    expect(pcSuites({})).toEqual([2, 1]);
    expect(pcSuites({ OVIS_RELAY_SUITE2: "1" })).toEqual([2, 1]);
    expect(pcSuites({ OVIS_RELAY_SUITE2: "0" })).toEqual([1]);
  });
});
