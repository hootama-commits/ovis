import { describe, expect, it } from "bun:test";
import { judge, observe, parseState, readConfig, run, type Api, type Io, type Observation, type QueuedJob } from "./devsys-alerts.ts";

const config = readConfig();
const now = new Date("2026-12-11T12:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const quiet: Observation = {
  main: { conclusion: "success", attempt: 1, url: "https://github.com/ovis-sh/ovis/actions/runs/1", sha: "a".repeat(40) },
  runners: [{ id: 7, name: "vm-1", status: "online" }],
  queued: [],
};
const job = (name: string, minutes: number, labels: string[], runMinutes = minutes): QueuedJob => ({
  name, url: `https://github.com/ovis-sh/ovis/actions/runs/2/job/${name}`, labels, createdAt: ago(minutes), runCreatedAt: ago(runMinutes),
});
const ids = (seen: Observation, offlineSince: Record<string, string> = {}) => judge(config, seen, { offlineSince }, now).firing.map((alert) => alert.id);

describe("devsys alerts", () => {
  it("lists the three alerts in the order the script judges them", () => {
    expect(config.alerts.map((alert) => alert.id)).toEqual(["main-red-after-rerun", "runner-offline", "queue-wait"]);
  });

  it("fires nothing on a quiet repository", () => {
    expect(ids(quiet)).toEqual([]);
  });

  it("fires when main's newest run failed again after its rerun, not on a first failure", () => {
    expect(ids({ ...quiet, main: { ...quiet.main!, conclusion: "failure", attempt: 2 } })).toEqual(["main-red-after-rerun"]);
    expect(ids({ ...quiet, main: { ...quiet.main!, conclusion: "failure", attempt: 1 } })).toEqual([]);
    expect(ids({ ...quiet, main: { ...quiet.main!, conclusion: "cancelled", attempt: 3 } })).toEqual([]);
    expect(ids({ ...quiet, main: null })).toEqual([]);
  });

  it("fires for a runner offline 15 minutes by its id's first sighting, keeps that sighting, and drops one back online", () => {
    const seen = { ...quiet, runners: [{ id: 7, name: "vm-1", status: "offline" }] };
    expect(ids(seen, { 7: ago(15) })).toEqual(["runner-offline"]);
    expect(ids(seen, { 7: ago(14) })).toEqual([]);
    expect(judge(config, seen, { offlineSince: { 7: ago(5) } }, now).state.offlineSince).toEqual({ 7: ago(5) });
    const first = judge(config, seen, { offlineSince: {} }, now);
    expect(first.firing).toEqual([]);
    expect(first.state.offlineSince).toEqual({ 7: now.toISOString() });
    expect(judge(config, quiet, { offlineSince: { 7: ago(60) } }, now).state.offlineSince).toEqual({});
  });

  it("follows a runner by id: a rename keeps its clock, a new runner with an old name starts its own", () => {
    expect(ids({ ...quiet, runners: [{ id: 7, name: "vm-1-renamed", status: "offline" }] }, { 7: ago(20) })).toEqual(["runner-offline"]);
    expect(ids({ ...quiet, runners: [{ id: 8, name: "vm-1", status: "offline" }] }, { 7: ago(20) })).toEqual([]);
  });

  it("fires once per runner kind for jobs waiting over 10 minutes, naming the oldest", () => {
    const fired = judge(config, { ...quiet, queued: [job("a", 11, ["self-hosted", "ovis-linux"]), job("b", 30, ["self-hosted", "ovis-linux"]), job("c", 12, ["ubuntu-24.04"])] }, { offlineSince: {} }, now).firing;
    expect(fired.map((alert) => alert.id)).toEqual(["queue-wait", "queue-wait"]);
    expect(fired[0]!.detail).toContain("2 self-hosted job(s)");
    expect(fired[0]!.detail).toContain("the oldest, b [self-hosted, ovis-linux], for 30 minutes (https://github.com/ovis-sh/ovis/actions/runs/2/job/b)");
    expect(fired[1]!.detail).toContain("1 hosted job(s)");
    expect(fired[1]!.fix).toBe(config.alerts[2].fix);
  });

  it("leaves a 10-minute wait and a run older than the window alone", () => {
    expect(ids({ ...quiet, queued: [job("a", 10, ["self-hosted"])] })).toEqual([]);
    expect(ids({ ...quiet, queued: [job("a", 20, ["self-hosted"], 6 * 60 + 1)] })).toEqual([]);
    expect(ids({ ...quiet, queued: [job("a", 20, ["self-hosted"], 6 * 60)] })).toEqual(["queue-wait"]);
  });
});

function fakeGitHub(over: { main?: unknown[]; fail?: string; moved?: boolean } = {}): Api {
  return <T>(path: string, every: boolean): T => {
    if (over.fail && path.includes(over.fail)) throw new Error(`gh api ${path}: HTTP 502`);
    if (path.includes("/workflows/ci.yml/runs?")) {
      expect(every).toBe(false);
      expect(path).toContain("status=completed");
      expect(path).toContain("event=push");
      return { workflow_runs: over.main ?? [{ conclusion: "failure", run_attempt: 2, html_url: "u", head_sha: "b".repeat(40) }] } as T;
    }
    expect(every).toBe(true);
    if (path.includes("/actions/runners")) return [{ runners: [{ id: 7, name: "vm-1", status: "online", busy: false }] }] as T;
    if (path.includes("status=queued")) return [{ workflow_runs: [{ id: 9, created_at: ago(30) }] }] as T;
    if (path.includes("status=in_progress")) return [{ workflow_runs: over.moved ? [{ id: 9, created_at: ago(30) }] : [] }] as T;
    if (path.includes("/runs/9/jobs")) {
      return [
        { jobs: [{ name: "running", status: "in_progress", html_url: "r", labels: ["self-hosted"], created_at: ago(29) }] },
        { jobs: [{ name: "waiting", status: "queued", html_url: "w", labels: ["self-hosted"], created_at: ago(25) }] },
      ] as T;
    }
    throw new Error(`unexpected ${path}`);
  };
}

describe("what the alerts read", () => {
  it("takes main's newest finished push run and a queued job from a later page", () => {
    const seen = observe(fakeGitHub(), "ovis-sh/ovis", 6, now);
    expect(seen.main).toEqual({ conclusion: "failure", attempt: 2, url: "u", sha: "b".repeat(40) });
    expect(seen.queued.map((queued) => queued.name)).toEqual(["waiting"]);
    expect(seen.runners).toEqual([{ id: 7, name: "vm-1", status: "online" }]);
    expect(observe(fakeGitHub({ main: [] }), "ovis-sh/ovis", 6, now).main).toBeNull();
    // a run that turns in_progress between the two reads is listed by both: its jobs are read once
    expect(observe(fakeGitHub({ moved: true }), "ovis-sh/ovis", 6, now).queued.map((queued) => queued.name)).toEqual(["waiting"]);
  });
});

describe("the command", () => {
  const io = (over: Partial<Io> & { state?: string | null } = {}) => {
    const out = { logs: [] as string[], errors: [] as string[], writes: [] as [string, string][] };
    const value: Io = {
      api: fakeGitHub(), now, repo: "ovis-sh/ovis",
      read: () => over.state ?? null,
      write: (path, text) => out.writes.push([path, text]),
      log: (line) => out.logs.push(line), error: (line) => out.errors.push(line),
      ...over,
    };
    return { value, out };
  };

  it("prints what fires, exits 1 and saves the state; a missing state file is a fresh start", () => {
    const { value, out } = io();
    expect(run(["--state", "s.json"], value)).toBe(1);
    expect(out.logs.map((line) => line.split("]")[0])).toEqual(["[main-red-after-rerun", "[queue-wait"]);
    expect(out.writes).toEqual([["s.json", `${JSON.stringify({ offlineSince: {} }, null, 2)}\n`]]);
  });

  it("exits 2 and writes nothing on a failed read, a corrupt state or --state with no file", () => {
    for (const [argv, over] of [
      [["--state", "s.json"], { api: fakeGitHub({ fail: "/actions/runners" }) }],
      [["--state", "s.json"], { state: '{"offlineSince":{"7":"not-a-date"}}' }],
      [["--state", "s.json"], { state: "{}" }],
      [["--state", "s.json"], { state: '{"offlineSince":{"vm-1":"2026-12-11T00:00:00Z"}}' }],
      [["--state", "s.json"], { state: "not json" }],
      [["--state"], {}],
    ] as [string[], Partial<Io> & { state?: string }][]) {
      const { value, out } = io(over);
      expect(run(argv, value)).toBe(2);
      expect(out.writes).toEqual([]);
      expect(out.errors).toHaveLength(1);
    }
  });

  it("reads back the state it writes", () => {
    expect(parseState(`${JSON.stringify({ offlineSince: { 7: "2026-12-11T00:00:00.123Z" } }, null, 2)}\n`)).toEqual({ offlineSince: { 7: "2026-12-11T00:00:00.123Z" } });
  });
});
