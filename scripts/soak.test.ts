import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordOf } from "./flake-runs.ts";
import { sightingsOf } from "./flake-ledger.ts";
import { activeRuns, activity, ciJobs, decide, dispatchTick, toCancel, HEARTBEAT_AHEAD_S, HEARTBEAT_MAX_AGE_S, MIN_IDLE, MIN_IDLE_BUSY, parseHeartbeat, preempted, QUEUE_WAIT_S, queueWaiting, type Activity } from "./soak-dispatch.ts";
import { PARTS, seedRecord, settleAll, shardFrom, shardOf, stepOf, TUI_SEEDED, uiSuites, ZOOM_COPIES, zoomDir, zoomLanes, ZOOM_SCRIPT } from "./soak-part.ts";
import { recordLines } from "./queue-flakes.ts";

const repo = join(import.meta.dir, "..");
const ciYaml = readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8");
const NOW = 1_800_000_000_000;
const beat = (ageS: number, idleCi: number, idle = 12, online = 30) => parseHeartbeat(`${NOW / 1000 - ageS} ${online} ${idle} ${idleCi}`);
const quiet: Activity = { ciQueued: 0, ciStartedSince: 0, queueRuns: 0, soakRuns: 0 };

describe("when a soak run starts", () => {
  it("takes half of the free CI-only runners once at least 4 are free, counting jobs queued for them or started since the heartbeat", () => {
    expect(MIN_IDLE).toBe(4);
    expect(decide(beat(60, 4), NOW, quiet)).toMatchObject({ start: true, slots: 2 });
    expect(decide(beat(60, 9), NOW, quiet)).toMatchObject({ start: true, slots: 4 });
    expect(decide(beat(60, 3), NOW, quiet)).toMatchObject({ start: false });
    expect(decide(beat(60, 9), NOW, { ...quiet, ciQueued: 2, ciStartedSince: 3 })).toMatchObject({ start: true, slots: 2 });
    expect(decide(beat(60, 9), NOW, { ...quiet, ciQueued: 4, ciStartedSince: 2 })).toMatchObject({ start: false });
  });

  it("starts nothing on a heartbeat that is stale, ahead of the clock, malformed or does not add up", () => {
    expect(decide(beat(HEARTBEAT_MAX_AGE_S, 9), NOW, quiet)).toMatchObject({ start: true });
    expect(decide(beat(HEARTBEAT_MAX_AGE_S + 1, 9), NOW, quiet)).toMatchObject({ start: false, why: expect.stringContaining("old") });
    expect(decide(parseHeartbeat(`${NOW / 1000 - HEARTBEAT_MAX_AGE_S} 30 12 9`), NOW + 1, quiet)).toMatchObject({ start: false });
    expect(decide(beat(-HEARTBEAT_AHEAD_S, 9), NOW, quiet)).toMatchObject({ start: true });
    expect(decide(beat(-HEARTBEAT_AHEAD_S - 1, 9), NOW, quiet)).toMatchObject({ start: false, why: expect.stringContaining("ahead") });
    for (const text of [null, "", "1 2 3", "1 2 3 4 5", "1e9 30 12 9", "0x10 30 12 9", "1.5 30 12 9", "-1 30 12 9", " 1 30 12 9 x"]) {
      expect(decide(parseHeartbeat(text), NOW, quiet)).toMatchObject({ start: false });
    }
    expect(decide(beat(60, 12, 12, 4), NOW, quiet)).toMatchObject({ start: false, why: expect.stringContaining("add up") });
    expect(decide(beat(60, 9, 4), NOW, quiet)).toMatchObject({ start: false, why: expect.stringContaining("add up") });
  });

  it("counts the CI-only jobs queued, and those started since the heartbeat's stamp less the lead its clock may have", () => {
    const stamp = NOW / 1000;
    const job = (status: string, startedAgoS: number | null, labels = ["self-hosted", "ovis-vm-ci"], runner: string | null = startedAgoS === null ? null : "vm-pen-cc-21") =>
      ({ status, labels, started_at: startedAgoS === null ? null : new Date(NOW - startedAgoS * 1000).toISOString(), runner_name: runner });
    const heartbeat = parseHeartbeat(`${stamp} 30 12 9`);
    expect(ciJobs([
      job("queued", null), job("queued", null, ["self-hosted", "ovis-vm"]),
      // seen started 50 s before a stamp that may run 60 s ahead: the heartbeat may not have counted it
      job("in_progress", 50), job("in_progress", HEARTBEAT_AHEAD_S + 1), job("completed", 10),
    ], heartbeat)).toEqual({ ciQueued: 1, ciStartedSince: 1 });
    // a job asking for the Linux runners' common label may take a CI-only VM, which carries it too
    expect(ciJobs([job("queued", null, ["self-hosted", "ovis-linux"]), job("in_progress", 5, ["self-hosted", "ovis-linux"]), job("queued", null, ["ubuntu-24.04"])], heartbeat))
      .toEqual({ ciQueued: 1, ciStartedSince: 1 });
  });

  describe("a started job against the CI-only VMs", () => {
    const heartbeat = parseHeartbeat(`${NOW / 1000} 30 12 9`);
    const started = (labels: string[], runner: string | null | undefined) => ({ status: "in_progress", labels, started_at: new Date(NOW - 5_000).toISOString(), runner_name: runner });
    const counted = (job: ReturnType<typeof started>) => ciJobs([job], heartbeat).ciStartedSince;

    it("holds none when a pool runner took it for the common label", () => {
      expect(counted(started(["self-hosted", "ovis-linux"], "herdr-ci-devswha-ThinkStation-P620-pr-2"))).toBe(0);
      expect(counted(started(["self-hosted", "ovis-linux"], "herdr-ci-ovis-parts-4"))).toBe(0);
    });

    it("holds one on a pen VM for the CI-only label or the common one, and none for ovis-vm, which no CI-only VM carries", () => {
      expect(counted(started(["self-hosted", "ovis-linux"], "vm-pen-cc-20"))).toBe(1);
      expect(counted(started(["self-hosted", "ovis-vm-ci"], "vm-pen-cc-03"))).toBe(1);
      expect(counted(started(["self-hosted", "ovis-vm"], "vm-pen-cc-41"))).toBe(0);
    });

    it("holds one when its runner is not known to be a pool runner: no name yet, or another name", () => {
      for (const runner of [null, undefined, "", "ci-only-vm-7"]) {
        expect(counted(started(["self-hosted", "ovis-vm-ci"], runner))).toBe(1);
        expect(counted(started(["self-hosted", "ovis-linux"], runner))).toBe(1);
      }
      // the CI-only label holds one whatever the name, a pool-like one too
      expect(counted(started(["self-hosted", "ovis-vm-ci"], "herdr-ci-odd"))).toBe(1);
      // a hosted job holds none
      expect(counted(started(["ubuntu-24.04"], "GitHub Actions 1000123"))).toBe(0);
    });

    it("keeps the soak out at the busy queue's edge when a nameless CI-only job just started", () => {
      // 8 idle CI-only runners at the heartbeat, one CI-only job started since with no runner name yet: 7 free, under 8
      const seen = ciJobs([started(["self-hosted", "ovis-vm-ci"], null)], parseHeartbeat(`${NOW / 1000} 30 12 8`));
      expect(decide(parseHeartbeat(`${NOW / 1000} 30 12 8`), NOW, { ...quiet, ...seen, queueRuns: 1 })).toMatchObject({ start: false });
    });
  });

  it("finds the active runs on every page of the status lists and on the newest page unfiltered, however old their update", async () => {
    const run = (id: number, status: string, path = ".github/workflows/ci.yml", event = "merge_group") => ({ id, status, path, event, updated_at: "2026-01-01T00:00:00Z" });
    const calls: string[][] = [];
    const api = async (args: string[]) => {
      calls.push(args);
      if (args[1]!.includes("status=in_progress")) return JSON.stringify([{ workflow_runs: [run(1, "in_progress")] }, { workflow_runs: [run(2, "in_progress")] }]);
      if (args[1]!.includes("status=queued")) return JSON.stringify([{ workflow_runs: [] }]);
      return JSON.stringify({ workflow_runs: [run(3, "queued"), run(1, "in_progress"), run(4, "completed")] });
    };
    expect((await activeRuns("o/r", api)).map(({ id }) => id).sort()).toEqual([1, 2, 3]);
    // gh refuses --slurp without --paginate: the unfiltered page is asked for without either
    for (const args of calls) expect(args.includes("--slurp")).toBe(args.includes("--paginate"));
  });

  it("shares a busy merge queue only once at least 8 CI-only runners are free, and still takes half of them", () => {
    expect(MIN_IDLE_BUSY).toBe(8);
    expect(decide(beat(60, 7), NOW, { ...quiet, queueRuns: 1 })).toMatchObject({ start: false, why: expect.stringContaining("merge queue") });
    expect(decide(beat(60, 8), NOW, { ...quiet, queueRuns: 2 })).toMatchObject({ start: true, slots: 4 });
    // the queue's own jobs, queued or just started, are not free
    expect(decide(beat(60, 10), NOW, { ...quiet, queueRuns: 1, ciQueued: 1, ciStartedSince: 2 })).toMatchObject({ start: false });
  });

  it("waits while another soak run is queued or running", () => {
    expect(decide(beat(60, 9), NOW, { ...quiet, soakRuns: 1 })).toMatchObject({ start: false, why: expect.stringContaining("soak") });
  });
});

describe("the merge queue comes first", () => {
  const job = (status: string, queuedAgoS: number, labels = ["self-hosted", "ovis-vm-ci"]) =>
    ({ status, labels, started_at: null, created_at: new Date(NOW - queuedAgoS * 1000).toISOString() });

  it("counts the merge queue jobs a CI-only runner may take that have waited at least a minute", () => {
    expect(QUEUE_WAIT_S).toBe(60);
    expect(queueWaiting([
      job("queued", QUEUE_WAIT_S), job("queued", QUEUE_WAIT_S + 30, ["self-hosted", "ovis-linux"]),
      // just made: a free runner may take it in a moment
      job("queued", QUEUE_WAIT_S - 1),
      job("queued", 600, ["ubuntu-24.04"]), job("in_progress", 600),
    ], NOW)).toBe(2);
  });

  it("starts no soak while a merge queue job waits, so that the job that had one cancelled does not let in the next", () => {
    // the same waiting job: the soak it waited behind is gone, and 9 runners idle less that job leave 8 free
    const waiting: Activity = { ...quiet, queueRuns: 1, ciQueued: 1, queueWaiting: 1 };
    expect(decide(beat(60, 9), NOW, waiting)).toMatchObject({ start: false, why: expect.stringContaining("waited") });
    // once it has a runner, the soak may come back
    expect(decide(beat(60, 9), NOW, { ...waiting, ciQueued: 0, queueWaiting: 0 })).toMatchObject({ start: true, slots: 4 });
  });

  it("cancels every soak run once a merge queue job waits, and nothing otherwise", () => {
    expect(preempted({ ...quiet, soakRuns: 1, soakRunIds: [7], queueWaiting: 1 })).toEqual([7]);
    expect(preempted({ ...quiet, soakRuns: 1, soakRunIds: [7], queueWaiting: 0 })).toEqual([]);
    expect(preempted({ ...quiet, queueWaiting: 3 })).toEqual([]);
  });

  it("cancels for a waiting queue job without reading the other runs' jobs, so that one it cannot read keeps nothing waiting", async () => {
    const run = (id: number, path: string, event: string) => ({ id, status: "in_progress", path, event, updated_at: "2026-01-01T00:00:00Z" });
    const runs = [run(1, ".github/workflows/ci.yml", "merge_group"), run(2, ".github/workflows/soak.yml", "workflow_dispatch"), run(3, ".github/workflows/ci.yml", "pull_request")];
    const asked: string[] = [];
    const api = async (args: string[]) => {
      const path = args[1]!;
      if (path.includes("/actions/runs?")) return path.includes("status=") ? JSON.stringify([{ workflow_runs: runs }]) : JSON.stringify({ workflow_runs: runs });
      asked.push(path);
      if (path.includes("runs/3/")) throw new Error("HTTP 502");
      return JSON.stringify([{ jobs: [job("queued", 120)] }]);
    };
    expect(await toCancel("o/r", api, NOW)).toEqual([2]);
    expect(asked).toEqual(["repos/o/r/actions/runs/1/jobs?filter=latest&per_page=100"]);
    // two queue runs, one whose jobs cannot be read: the other's waiting job is enough, in either order; neither, an error
    for (const order of [[4, 5], [5, 4]]) {
      const queues = [...order.map((id) => run(id, ".github/workflows/ci.yml", "merge_group")), run(2, ".github/workflows/soak.yml", "workflow_dispatch")];
      const two = async (args: string[]) => {
        const path = args[1]!;
        if (path.includes("/actions/runs?")) return path.includes("status=") ? JSON.stringify([{ workflow_runs: queues }]) : JSON.stringify({ workflow_runs: queues });
        if (path.includes("runs/5/")) throw new Error("HTTP 502");
        return JSON.stringify([{ jobs: [job("queued", 120)] }]);
      };
      expect(await toCancel("o/r", two, NOW)).toEqual([2]);
      const none = async (args: string[]) => (args[1]!.includes("runs/4/") ? JSON.stringify([{ jobs: [] }]) : two(args));
      await expect(toCancel("o/r", none, NOW)).rejects.toThrow("HTTP 502");
    }
    // no soak running: nothing to read beyond the run lists
    const idle = async (args: string[]) => (args[1]!.includes("/jobs") ? Promise.reject(new Error("not asked")) : JSON.stringify(args[1]!.includes("status=") ? [{ workflow_runs: [runs[0]] }] : { workflow_runs: [runs[0]] }));
    expect(await toCancel("o/r", idle, NOW)).toEqual([]);
  });

  it("cancels in the same tick when a queue job crosses its minute between the first read and the admission's", async () => {
    const run = (id: number, path: string, event: string) => ({ id, status: "in_progress", path, event, updated_at: "2026-01-01T00:00:00Z" });
    const runs = [run(1, ".github/workflows/ci.yml", "merge_group"), run(2, ".github/workflows/soak.yml", "workflow_dispatch")];
    const api = async (args: string[]) => {
      const path = args[1]!;
      if (path.includes("/actions/runs?")) return path.includes("status=") ? JSON.stringify([{ workflow_runs: runs }]) : JSON.stringify({ workflow_runs: runs });
      return JSON.stringify([{ jobs: path.includes("runs/1/") ? [job("queued", QUEUE_WAIT_S - 1)] : [] }]);
    };
    // the job is 59 s old at the first read and 61 s old at the second
    const clock = [NOW, NOW + 2_000, NOW + 2_000];
    let reads = 0;
    expect(await dispatchTick("o/r", beat(60, 12), api, () => clock[Math.min(reads++, clock.length - 1)]!)).toEqual({ act: "cancel", ids: [2] });
    // the same, with a pull request's job list that cannot be read in the admission's read: still cancelled
    const withPr = [...runs, run(3, ".github/workflows/ci.yml", "pull_request")];
    const failing = async (args: string[]) => {
      const path = args[1]!;
      if (path.includes("/actions/runs?")) return path.includes("status=") ? JSON.stringify([{ workflow_runs: withPr }]) : JSON.stringify({ workflow_runs: withPr });
      if (path.includes("runs/3/")) throw new Error("HTTP 502");
      return JSON.stringify([{ jobs: path.includes("runs/1/") ? [job("queued", QUEUE_WAIT_S - 1)] : [] }]);
    };
    reads = 0;
    expect(await dispatchTick("o/r", beat(60, 12), failing, () => clock[Math.min(reads++, clock.length - 1)]!)).toEqual({ act: "cancel", ids: [2] });
    // no queue job waiting: the read that failed admits nothing
    const noWait = async (args: string[]) => (args[1]!.includes("runs/1/") ? JSON.stringify([{ jobs: [] }]) : failing(args));
    reads = 0;
    await expect(dispatchTick("o/r", beat(60, 12), noWait, () => NOW)).rejects.toThrow("HTTP 502");
  });

  it("reads which runs are the soak's and which waiting jobs are the merge queue's", async () => {
    const run = (id: number, path: string, event: string) => ({ id, status: "in_progress", path, event, updated_at: "2026-01-01T00:00:00Z" });
    const runs = [run(1, ".github/workflows/ci.yml", "merge_group"), run(2, ".github/workflows/soak.yml", "workflow_dispatch"), run(3, ".github/workflows/ci.yml", "pull_request")];
    const api = async (args: string[]) => {
      const path = args[1]!;
      if (path.includes("/actions/runs?")) return path.includes("status=") ? JSON.stringify([{ workflow_runs: runs }]) : JSON.stringify({ workflow_runs: runs });
      // a pull request's job waits as long, but the queue's alone counts
      const id = Number(/runs\/(\d+)\/jobs/.exec(path)![1]);
      return JSON.stringify([{ jobs: id === 2 ? [] : [job("queued", 120)] }]);
    };
    expect(await activity("o/r", parseHeartbeat(`${NOW / 1000} 30 12 9`), null, api, () => NOW)).toMatchObject({ queueRuns: 1, soakRuns: 1, soakRunIds: [2], queueWaiting: 1, ciQueued: 2 });
    // the clock is read once the jobs are listed: a queue job that crossed its minute while they were read counts
    let listed = false;
    const slow = async (args: string[]) => {
      if (args[1]!.includes("/jobs")) { listed = true; return JSON.stringify([{ jobs: args[1]!.includes("runs/1/") ? [job("queued", QUEUE_WAIT_S - 1)] : [] }]); }
      return api(args);
    };
    expect((await activity("o/r", parseHeartbeat(`${NOW / 1000} 30 12 9`), null, slow, () => (listed ? NOW + 2_000 : NOW))).queueWaiting).toBe(1);
  });
});

describe("the soak's parts", () => {
  const ui = uiSuites(ciYaml);

  it("are exactly unit, the three integration shards, the UI suites and the six other browser shards, the seeds and the zoom card", () => {
    const yaml = Bun.YAML.parse(readFileSync(join(repo, ".github/workflows/soak.yml"), "utf8")) as { jobs: { soak: { strategy: { matrix: { part: string[] } } } } };
    expect(yaml.jobs.soak.strategy.matrix.part).toEqual([...PARTS]);
    expect(new Set(PARTS).size).toBe(PARTS.length);
    for (const part of PARTS) expect(() => stepOf(part, ui)).not.toThrow();
    expect(() => stepOf("browser 7/6", ui)).toThrow();
    expect(() => stepOf("browser 5/5", ui)).toThrow();
    expect(PARTS.filter((part) => part.startsWith("integration ")).map((part) => stepOf(part, ui).env["INTEGRATION_SHARD"])).toEqual(["1/3", "2/3", "3/3"]);
    expect(PARTS.filter((part) => /^browser \d/.test(part)).map((part) => stepOf(part, ui).env["BROWSER_SHARD"])).toEqual(["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"]);
    expect(PARTS.filter((part) => part.startsWith("tui seeds ")).map((part) => stepOf(part, ui).env["SOAK_SHARD"])).toEqual(["1/2", "2/2"]);
    expect(PARTS.filter((part) => part.startsWith("zoom card ")).map((part) => stepOf(part, ui).env["SOAK_SHARD"])).toEqual(["1/3", "2/3", "3/3"]);
    for (const whole of ["tui seeds", "zoom card", "tui seeds 3/2", "zoom card 4/3"]) expect(() => stepOf(whole, ui)).toThrow();
  });

  it("split the seeded files and the zoom rounds so that every one is run by exactly one shard", () => {
    const halves = [1, 2].map((k) => shardOf(TUI_SEEDED, k, 2));
    expect(halves.flat().sort((a, b) => a.file.localeCompare(b.file))).toEqual([...TUI_SEEDED].sort((a, b) => a.file.localeCompare(b.file)));
    // fewer items than shards: a shard left empty runs nothing, the others still hold each item once
    expect([1, 2, 3].map((k) => shardOf(["only"], k, 3))).toEqual([["only"], [], []]);
    const rounds = Array.from({ length: 10 }, (_, index) => index + 1);
    const thirds = [1, 2, 3].map((k) => shardOf(rounds, k, 3));
    expect(thirds).toEqual([[1, 4, 7, 10], [2, 5, 8], [3, 6, 9]]);
  });

  it("settle the zoom card's lanes all before a rejection, so that none outlives the build they share", async () => {
    const order: string[] = [];
    // lane 2 ends on a real file read, which settles only after every promise reaction already queued has run: a
    // settleAll that rejected with lane 1 would settle before it
    const dir = mkdtempSync(join(tmpdir(), "soak-settle-"));
    try {
      writeFileSync(join(dir, "lane-2"), "0");
      const lane2 = readFile(join(dir, "lane-2"), "utf8").then((text) => { order.push("lane 2 finishes"); return Number(text); });
      const lane1 = Promise.reject(new Error("lane 1 could not start"));
      const outcome = settleAll([lane1, lane2]).then(() => "resolved", (error: Error) => { order.push("settled"); return error.message; });
      expect(await outcome).toBe("lane 1 could not start");
      expect(order).toEqual(["lane 2 finishes", "settled"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(await settleAll([Promise.resolve(1), Promise.resolve(2)])).toEqual([1, 2]);
  });

  it("read the shard from SOAK_SHARD: the whole when it is unset, an error for one that names no shard", () => {
    expect(shardFrom(undefined)).toEqual({ k: 1, n: 1 });
    expect(shardFrom("")).toEqual({ k: 1, n: 1 });
    expect(shardFrom("2/3")).toEqual({ k: 2, n: 3 });
    for (const bad of ["0/2", "1/0", "3/2", "oops", "1/2/3", " 1/2", "10/12"]) expect(() => shardFrom(bad)).toThrow("names no shard");
  });

  it("take ci.yml's UI suites as its browser-main job lists them, and leave them out of the other browser shards", () => {
    expect(ui.split(",")).toContain("scripts/ui-regression.ts");
    expect(stepOf("browser ui", ui).env).toEqual({ BROWSER_SCRIPTS: ui, BROWSER_WORKERS: "2" });
    expect(stepOf("browser 3/6", ui).env).toMatchObject({ BROWSER_EXCLUDE: ui, BROWSER_SHARD: "3/6" });
  });

  it("seed each TUI property test through the variable the file reads, and record a failing seed with the file as its key", () => {
    for (const { file, variable } of TUI_SEEDED) expect(readFileSync(join(repo, file), "utf8")).toContain(`process.env["${variable}"]`);
    const record = seedRecord("apps/tui/model/keymap.property.test.ts", "MODEL_SEED", "1234", "(fail) keymap > a binding holds [seed 1234] [2.0ms]\n", {}, null);
    expect(record).toMatchObject({ retry: "not-rerun", seed: "MODEL_SEED=1234", tests: ["keymap > a binding holds [seed 1234]"] });
    const read = recordLines(record).map(recordOf);
    expect(read).toEqual([record]);
    const origin = { run: null, attempt: 1, event: "workflow_dispatch", sha: null, runner: null, at: "2026-12-11T00:00:00Z" };
    const twoSeeds = [read[0]!, { ...read[0]!, seed: "MODEL_SEED=99" }].flatMap((one) => sightingsOf(one, "soak", origin));
    expect(twoSeeds.map(({ test, seed }) => [test, seed])).toEqual([["apps/tui/model/keymap.property.test.ts", "MODEL_SEED=1234"], ["apps/tui/model/keymap.property.test.ts", "MODEL_SEED=99"]]);
  });

  it("run the zoom card in four copies at once, each round of each in a folder of its own", async () => {
    expect(readFileSync(join(repo, ZOOM_SCRIPT), "utf8")).toContain("zoom");
    expect(ZOOM_COPIES).toBe(4);
    const started: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let allIn!: () => void;
    const fourIn = new Promise<void>((resolve) => { allIn = resolve; });
    const lanes = zoomLanes([1, 2], "/ci", async (dir) => {
      started.push(dir);
      if (started.length === ZOOM_COPIES) allIn();
      await gate;
      return dir.endsWith("round-2") && dir.includes("zoom-3") ? 1 : 0;
    });
    // all four copies are running before any one ends: the gate opens only once they are
    await fourIn;
    expect(started.length).toBe(ZOOM_COPIES);
    open();
    expect(await lanes).toBe(1);
    expect(new Set(started).size).toBe(started.length);
    expect(started.sort()).toEqual([1, 2, 3, 4].flatMap((copy) => [1, 2].map((round) => zoomDir("/ci", copy, round))).sort());
  });
});
