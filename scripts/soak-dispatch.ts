/**
 * When a soak run of main (.github/workflows/soak.yml) may take the CI-only VM runners, and how many of them.
 *   bun scripts/soak-dispatch.ts dispatch --repo owner/name [--dry-run]
 *       a timer on the maintainer's PC, every 5 minutes: cancels a soak run that a merge queue job waits behind, or
 *       starts one when the runners can spare it
 *   bun scripts/soak-dispatch.ts admit --repo owner/name --run <id>
 *       soak.yml's first job, on a Linux pool runner: asks again at the moment the run starts, prints `slots=<n>`
 *       for its matrix, `slots=0` when the runners cannot spare one (its soak jobs are then skipped, and a run whose soak
 *       jobs never started counts as no run, scripts/flake-ledger.ts ranTests)
 * Both read the VM heartbeat, the repository variable CI_VM_RUNNERS (`<epoch> <online> <idle> <idle CI-only>`, written
 * by the runners' heartbeat every few minutes), and the jobs GitHub has now that a CI-only VM may take, those asking for
 * its own label (ovis-vm-ci) or the Linux runners' common one (ovis-linux), which it carries too: those
 * queued, and those started since the heartbeat counted (since HEARTBEAT_AHEAD_S before its stamp, the most its clock may
 * run ahead of GitHub's), are taken from its idle count. A soak may run only when:
 * - the heartbeat is four whole numbers, idle CI-only <= idle <= online, at most HEARTBEAT_MAX_AGE_S old and not ahead
 *   of this clock by more than HEARTBEAT_AHEAD_S;
 * - at least MIN_IDLE CI-only runners are free, MIN_IDLE_BUSY while a merge queue run of CI is queued or running (the
 *   queue is busy most of the day, so a soak may share it), of which it takes half (its `slots`, the most soak jobs at once);
 * - no other soak run is queued or running;
 * - no merge queue job has waited QUEUE_WAIT_S for a runner a soak may hold.
 * The queue comes first: such a waiting job has any soak run cancelled at the next tick, a precaution (the lists show
 * neither why the job waits nor which runner a soak holds), and keeps a new one from starting while it waits. A cancelled
 * soak job is no failure and no sighting.
 * The runs and jobs are read from GitHub's status lists and from its newest runs unfiltered, which list a run the
 * status lists can miss for a minute or two (scripts/ci-runner-route.sh). This is a check at two moments, not a
 * reservation: a merge queue batch that arrives after admission may wait up to a tick, then has the soak cancelled.
 */
import { parseArgs } from "node:util";
import { gh } from "./ci-flakes.ts";

export const HEARTBEAT_MAX_AGE_S = 600;
export const HEARTBEAT_AHEAD_S = 60;
export const MIN_IDLE = 4;
/** Free CI-only runners a soak needs while a merge queue run of CI is queued or running. */
export const MIN_IDLE_BUSY = 8;
/** How long a merge queue job may wait for a runner before a soak run is cancelled for it. */
export const QUEUE_WAIT_S = 60;
export const CI_ONLY_LABEL = "ovis-vm-ci";
/** The Linux runners' common label: the CI-only VMs carry it too, so a job asking for it may take one (scripts/ci-runner-route.sh). */
export const COMMON_LABEL = "ovis-linux";

export interface Heartbeat {
  readonly epoch: number;
  readonly online: number;
  readonly idle: number;
  readonly idleCi: number;
}

/** The heartbeat's four counts, or why it cannot be used. */
export function parseHeartbeat(text: string | null): Heartbeat | string {
  const fields = (text ?? "").trim().split(" ");
  if (fields.length !== 4 || !fields.every((field) => /^\d{1,12}$/.test(field))) return `no heartbeat of four whole numbers: ${JSON.stringify(text)}`;
  const [epoch, online, idle, idleCi] = fields.map(Number) as [number, number, number, number];
  if (!(idleCi <= idle && idle <= online)) return `a heartbeat that does not add up: ${JSON.stringify(text)}`;
  return { epoch, online, idle, idleCi };
}

/** What GitHub has now that the heartbeat does not count. */
export interface Activity {
  /** jobs for the CI-only label, queued */
  readonly ciQueued: number;
  /** jobs for the CI-only label that started at or after the heartbeat counted */
  readonly ciStartedSince: number;
  readonly queueRuns: number;
  readonly soakRuns: number;
  /** the soak runs in progress or queued */
  readonly soakRunIds?: readonly number[];
  /** merge queue CI jobs for a runner a soak may hold, queued for at least QUEUE_WAIT_S */
  readonly queueWaiting?: number;
}

export type Decision = { readonly start: true; readonly slots: number; readonly why: string } | { readonly start: false; readonly why: string };

export function decide(heartbeat: Heartbeat | string, nowMs: number, activity: Activity): Decision {
  if (typeof heartbeat === "string") return { start: false, why: heartbeat };
  const ageMs = nowMs - heartbeat.epoch * 1000;
  if (ageMs > HEARTBEAT_MAX_AGE_S * 1000) return { start: false, why: `the heartbeat is ${Math.floor(ageMs / 1000)}s old` };
  if (-ageMs > HEARTBEAT_AHEAD_S * 1000) return { start: false, why: `the heartbeat is ${Math.ceil(-ageMs / 1000)}s ahead of this clock` };
  if (activity.soakRuns > 0) return { start: false, why: "another soak run is queued or running" };
  if ((activity.queueWaiting ?? 0) > 0) return { start: false, why: `${activity.queueWaiting} merge queue jobs waited ${QUEUE_WAIT_S}s for a runner` };
  const free = heartbeat.idleCi - activity.ciQueued - activity.ciStartedSince;
  const need = activity.queueRuns > 0 ? MIN_IDLE_BUSY : MIN_IDLE;
  const queue = activity.queueRuns > 0 ? `, with ${activity.queueRuns} merge queue runs of CI queued or running` : "";
  if (free < need) return { start: false, why: `${free} CI-only runners free (${heartbeat.idleCi} idle, ${activity.ciQueued} jobs queued for them, ${activity.ciStartedSince} started since), fewer than ${need}${queue}` };
  return { start: true, slots: Math.floor(free / 2), why: `${free} CI-only runners free${queue}` };
}

/** The soak runs to cancel now: all of them, when a merge queue job has waited QUEUE_WAIT_S for a runner they may hold. */
export const preempted = (activity: Activity): readonly number[] => ((activity.queueWaiting ?? 0) > 0 ? activity.soakRunIds ?? [] : []);

export interface Run {
  readonly id: number;
  readonly path: string;
  readonly event: string;
  readonly status: string;
  readonly updated_at: string;
}

export interface JobInfo {
  readonly status: string;
  readonly labels: readonly string[];
  readonly started_at: string | null;
  readonly runner_name?: string | null | undefined;
  readonly created_at?: string;
}


export type Gh = (args: string[]) => Promise<string>;

/**
 * Every run queued or in progress: the status lists, every page, and the newest page of runs unfiltered, which holds a
 * run the status lists can miss for a minute or two. A run they say is active counts however long ago it was updated.
 */
export async function activeRuns(repo: string, api: Gh = gh): Promise<Run[]> {
  const [running, queued, newest] = await Promise.all([
    api(["api", `repos/${repo}/actions/runs?status=in_progress&per_page=100`, "--paginate", "--slurp"]),
    api(["api", `repos/${repo}/actions/runs?status=queued&per_page=100`, "--paginate", "--slurp"]),
    api(["api", `repos/${repo}/actions/runs?per_page=100`]),
  ]);
  const pages = [...(JSON.parse(running) as { workflow_runs: Run[] }[]), ...(JSON.parse(queued) as { workflow_runs: Run[] }[]), JSON.parse(newest) as { workflow_runs: Run[] }];
  const runs = new Map<number, Run>();
  for (const run of pages.flatMap((page) => page.workflow_runs)) {
    if (run.status === "queued" || run.status === "in_progress") runs.set(run.id, run);
  }
  return [...runs.values()];
}

/** The P620 pool's runner names (and the other non-VM pool hosts'): a job one of them took holds no CI-only VM. */
export const POOL_RUNNER_PREFIX = "herdr-ci-";

/**
 * The jobs the heartbeat did not count that hold, or may take, a CI-only VM: those queued for its own label or the common
 * one (any may take one), and those that started at or after its stamp less HEARTBEAT_AHEAD_S (its clock may run that
 * far ahead of GitHub's). A started job for the CI-only label holds one whatever its runner is called. One for the
 * common label holds one unless its runner is known to be a pool runner (herdr-ci-*): a runner GitHub does not name
 * yet, or one named otherwise, counts, the queue's safe side. A job for ovis-vm holds none: the CI-only VMs carry only
 * ovis-vm-ci and ovis-linux, so it can land only on the lane-shared VMs.
 */
export function ciJobs(jobs: readonly JobInfo[], heartbeat: Heartbeat | string): { ciQueued: number; ciStartedSince: number } {
  const since = typeof heartbeat === "string" ? Number.NEGATIVE_INFINITY : (heartbeat.epoch - HEARTBEAT_AHEAD_S) * 1000;
  const asks = (job: JobInfo, wanted: readonly string[]) => job.labels.some((label) => wanted.includes(label.toLowerCase()));
  let ciQueued = 0;
  let ciStartedSince = 0;
  const onPool = (job: JobInfo) => (job.runner_name ?? "").startsWith(POOL_RUNNER_PREFIX);
  for (const job of jobs) {
    if (job.status === "queued" && asks(job, [CI_ONLY_LABEL, COMMON_LABEL])) ciQueued++;
    else if (job.status === "in_progress" && job.started_at !== null && Date.parse(job.started_at) >= since
      && (asks(job, [CI_ONLY_LABEL]) || (asks(job, [COMMON_LABEL]) && !onPool(job)))) ciStartedSince++;
  }
  return { ciQueued, ciStartedSince };
}

const isQueueRun = (run: Run) => run.path === ".github/workflows/ci.yml" && run.event === "merge_group";
const isSoakRun = (run: Run) => run.path === ".github/workflows/soak.yml";

/** Merge queue jobs a CI-only runner may take that have been queued for at least QUEUE_WAIT_S at `nowMs`. */
export const queueWaiting = (jobs: readonly JobInfo[], nowMs: number): number =>
  jobs.filter((job) => job.status === "queued" && job.labels.some((label) => [CI_ONLY_LABEL, COMMON_LABEL].includes(label.toLowerCase()))
    && job.created_at !== undefined && nowMs - Date.parse(job.created_at) >= QUEUE_WAIT_S * 1000).length;

/**
 * The soak runs to cancel now (preempted), read from the active runs and the merge queue runs' jobs alone: the first
 * queue run whose jobs show one waiting is proof enough, so a job list of another run that cannot be read does not keep a
 * waiting queue job behind a soak. Empty when no soak is active; an error only when no readable queue run proved a wait.
 */
export async function toCancel(repo: string, api: Gh = gh, nowMs = Date.now()): Promise<readonly number[]> {
  const runs = await activeRuns(repo, api);
  const soakRunIds = runs.filter(isSoakRun).map((run) => run.id);
  if (soakRunIds.length === 0) return [];
  let failure: unknown = null;
  for (const run of runs.filter(isQueueRun)) {
    try {
      const jobs = (JSON.parse(await api(["api", `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, "--paginate", "--slurp"])) as { jobs: JobInfo[] }[]).flatMap((page) => page.jobs);
      if (queueWaiting(jobs, nowMs) > 0) return soakRunIds;
    } catch (error) { failure ??= error; }
  }
  if (failure !== null) throw failure;
  return [];
}

/** What GitHub has now beside the heartbeat; the run `self` (an admitting soak run) is not counted. */
export async function activity(repo: string, heartbeat: Heartbeat | string, self: number | null = null, api: Gh = gh, now: () => number = Date.now): Promise<Activity> {
  const runs = (await activeRuns(repo, api)).filter((run) => run.id !== self);
  const jobs: JobInfo[] = [];
  const queueJobs: JobInfo[] = [];
  for (const run of runs) {
    const listed = (JSON.parse(await api(["api", `repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, "--paginate", "--slurp"])) as { jobs: JobInfo[] }[]).flatMap((page) => page.jobs);
    jobs.push(...listed);
    if (isQueueRun(run)) queueJobs.push(...listed);
  }
  return {
    ...ciJobs(jobs, heartbeat),
    queueRuns: runs.filter(isQueueRun).length,
    soakRuns: runs.filter(isSoakRun).length,
    soakRunIds: runs.filter(isSoakRun).map((run) => run.id),
    // the clock read after the lists: a queue job that crossed its minute while they were read counts
    queueWaiting: queueWaiting(queueJobs, now()),
  };
}

export type Tick = { readonly act: "cancel"; readonly ids: readonly number[] } | { readonly act: "start"; readonly slots: number; readonly why: string } | { readonly act: "skip"; readonly why: string };

/**
 * One tick of the timer: the queue first (a soak a queue job waits behind is cancelled before anything else is read or
 * started), then the full, fail-closed read for admission, which may itself find a queue job that crossed its minute
 * between the two reads (this tick then cancels too; when that read fails, the queue's own lists are read once more for
 * it). `now` is read at each read.
 */
export async function dispatchTick(repo: string, heartbeat: Heartbeat | string, api: Gh = gh, now: () => number = Date.now): Promise<Tick> {
  const cancel = await toCancel(repo, api, now());
  if (cancel.length > 0) return { act: "cancel", ids: cancel };
  let seen: Activity;
  try {
    seen = await activity(repo, heartbeat, null, api, now);
  } catch (error) {
    // a list it could not read admits nothing; but a queue job that has waited its minute since is still served
    const again = await toCancel(repo, api, now());
    if (again.length > 0) return { act: "cancel", ids: again };
    throw error;
  }
  const late = preempted(seen);
  if (late.length > 0) return { act: "cancel", ids: late };
  // the clock read after the lists, so that their time does not age the heartbeat unseen
  const decision = decide(heartbeat, now(), seen);
  return decision.start ? { act: "start", slots: decision.slots, why: decision.why } : { act: "skip", why: decision.why };
}

async function main(): Promise<void> {
  const [command] = process.argv.slice(2);
  const { values } = parseArgs({ args: process.argv.slice(3), options: { repo: { type: "string" }, run: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  const repo = values.repo;
  if (!repo || (command !== "dispatch" && command !== "admit")) throw new Error("Usage: bun scripts/soak-dispatch.ts dispatch|admit --repo owner/name [--run <id>] [--dry-run]");
  const self = command === "admit" ? Number(values.run) : null;
  if (command === "admit" && !Number.isSafeInteger(self)) throw new Error("admit needs --run <this run's id>");
  // in a run, the variable is the workflow's own copy (the job token cannot read variables); on the PC it is asked for
  let text = process.env["CI_VM_RUNNERS"] ?? null;
  if (command === "dispatch") {
    try { text = (await gh(["api", `repos/${repo}/actions/variables/CI_VM_RUNNERS`, "--jq", ".value"])).trim(); } catch { text = null; }
  }
  const heartbeat = parseHeartbeat(text);
  if (command === "admit") {
    // admission that cannot see the runners fails, and admits nothing
    const seen = await activity(repo, heartbeat, self);
    const decision = decide(heartbeat, Date.now(), seen);
    if (decision.start) { console.log(`slots=${decision.slots}`); console.error(`soak: admitted with ${decision.slots} slots, ${decision.why}`); return; }
    console.error(`soak: refused, ${decision.why}; its soak jobs are skipped`);
    console.log("slots=0");
    return;
  }
  const tick = await dispatchTick(repo, heartbeat);
  const stamp = new Date().toISOString();
  const dry = values["dry-run"];
  if (tick.act === "cancel") {
    for (const id of tick.ids) if (!dry) await gh(["run", "cancel", String(id), "--repo", repo], { attempts: 1 });
    console.log(`${stamp} soak: ${dry ? "would cancel" : "cancelled"} run ${tick.ids.join(", ")}, a merge queue job waited ${QUEUE_WAIT_S}s for a runner`);
    return;
  }
  if (tick.act === "skip") { console.log(`${stamp} soak: skipped, ${tick.why}`); return; }
  if (!dry) await gh(["workflow", "run", "soak.yml", "--repo", repo, "--ref", "main"], { attempts: 1 });
  console.log(`${stamp} soak: ${dry ? "would start" : "started"}, ${tick.why}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
