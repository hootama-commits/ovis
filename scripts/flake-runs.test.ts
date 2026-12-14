import { describe, expect, it } from "bun:test";
import { failedFilesInLog, recordsInLog, rerunPasses, resourcesInLog, type Job } from "./flake-runs.ts";
import { flakeRecord, recordLines } from "./queue-flakes.ts";

const stamped = (lines: readonly string[]) => lines.map((line) => `2026-12-10T05:30:00.1234567Z ${line}`).join("\r\n");

describe("a failed job's log", () => {
  it("names the files the unit runner and a browser lane failed, once each, and no file that only failed again", () => {
    const log = stamped([
      "unit: 26014 pass, 1 fail, 97 skip in 1101 files, 4 at a time, 431.7s",
      "FAILED AGAIN scripts/a.test.ts: it failed when run again alone too",
      "FAILED scripts/a.test.ts",
      "NO RESULT apps/host/b.test.ts",
      "FAILED scripts/chat-size-regression.ts (exit 1, twice), full log: /tmp/x/chat-size-regression.log; scripts/chat-size-regression.ts:1081",
      "FAILED scripts/a.test.ts",
    ]);
    expect(failedFilesInLog(log)).toEqual(["scripts/a.test.ts", "apps/host/b.test.ts", "scripts/chat-size-regression.ts"]);
  });

  it("reads the runner's numbers from the last line the runner printed, and marks over 5% throttled", () => {
    const log = stamped([
      "unit: runner CPU throttled in 1% of periods (0.2s); memory stalls 0s some, 0s full; over 30s",
      "integration: runner CPU throttled in 7.5% of periods (3.2s); memory stalls 0.4s some, 0.1s full; over 120s; over 5% throttled: infra-suspect",
    ]);
    expect(resourcesInLog(log)).toEqual({ seconds: 120, throttledPercent: 7.5, throttledSeconds: 3.2, memorySomeSeconds: 0.4, memoryFullSeconds: 0.1, memoryScope: "cgroup", infraSuspect: true });
    expect(resourcesInLog(stamped(["browser: runner CPU throttling not reported (no quota, or no cgroup cpu.stat); memory pressure not reported (PSI off); over 9s"])))
      .toEqual({ seconds: 9, throttledPercent: null, throttledSeconds: null, memorySomeSeconds: null, memoryFullSeconds: null, memoryScope: null, infraSuspect: false });
    expect(resourcesInLog(stamped(["unit: runner CPU throttled in 1% of periods (0.2s); the host's memory stalls 2s some, 0s full; over 30s"]))?.memoryScope).toBe("host");
    expect(resourcesInLog(stamped(["nothing here"]))).toBeNull();
  });

  it("reads every record line the job printed, after the runner's timestamp", () => {
    const record = flakeRecord("unit", "scripts/a.test.ts", ["t"], {});
    expect(recordsInLog(stamped(recordLines(record)))).toEqual({ records: [record], unreadable: 0 });
  });
});

describe("a record's file", () => {
  it("may be named in any script, but is a relative path of named parts", () => {
    const read = (file: string) => recordsInLog(stamped([`ovis-flake: ${JSON.stringify({ ...flakeRecord("unit", "scripts/a.test.ts", ["t"], {}), file })}`])).records.length;
    expect(["scripts/café.test.ts", "apps/web/src/한글.test.tsx"].map(read)).toEqual([1, 1]);
    expect(["../a.test.ts", "/abs.test.ts", "scripts/a b.test.ts", "scripts/a\nb.test.ts"].map(read)).toEqual([0, 0, 0, 0]);
  });
});

describe("a record's outcome", () => {
  it("is passed when the field is absent (a record from before it), and no record when it holds anything else", () => {
    const older: Record<string, unknown> = { ...flakeRecord("unit", "scripts/a.test.ts", ["t"], {}) };
    delete older["retry"];
    expect(recordsInLog(stamped([`ovis-flake: ${JSON.stringify(older)}`])).records.map(({ retry }) => retry)).toEqual(["passed"]);
    expect(recordsInLog(stamped([`ovis-flake: ${JSON.stringify({ ...older, retry: "succeeded" })}`]))).toEqual({ records: [], unreadable: 1 });
  });
});

describe("a rerun of failed jobs", () => {
  const job = (id: number, name: string, conclusion: string): Job => ({ id, name, conclusion, runner_name: "vm-pen-cc-03" });

  it("finds the jobs that failed before and passed when rerun, not one that failed again or never failed", () => {
    const previous = [job(1, "Fast checks", "failure"), job(2, "Integration tests (1/3)", "failure"), job(3, "Browser regression", "success")];
    const current = [job(11, "Fast checks", "success"), job(12, "Integration tests (1/3)", "failure"), job(13, "Browser regression", "success")];
    expect(rerunPasses(previous, current).map(({ id }) => id)).toEqual([1]);
  });
});
