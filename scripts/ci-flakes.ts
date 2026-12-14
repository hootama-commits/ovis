import { parseArgs } from "node:util";
import { failureSite, TIMEOUT_EXIT_CODE } from "./ci-browser-parallel.ts";

export interface LaneFailure {
  readonly script: string;
  readonly outcome: "failed" | "flaky";
  readonly site: string | null;
  readonly message: string | null;
}

/** Distinct timed-out scripts in one browser job attempt at or above which the attempt counts as runner/host overload rather than individual script flakes. */
export const OVERLOADED_TIMEOUT_SCRIPTS = 4;

export const isTimeoutFailure = (failure: Pick<LaneFailure, "message">): boolean =>
  failure.message !== null && (/^Timed out\b/.test(failure.message) || /\bTimeoutError:/.test(failure.message));

export const overloadedTimeoutCount = (failures: readonly LaneFailure[]): number =>
  new Set(failures.filter(isTimeoutFailure).map((failure) => failure.script)).size;

export const isOverloadedJob = (failures: readonly LaneFailure[]): boolean =>
  overloadedTimeoutCount(failures) >= OVERLOADED_TIMEOUT_SCRIPTS;

export interface OverloadedJob {
  readonly runId: number;
  readonly jobId: number;
  readonly jobName: string;
  readonly branch: string;
  readonly main: boolean;
  readonly createdAt: string;
  readonly timeouts: number;
  readonly scripts: number;
}

function timedOut(header: string): string | null {
  const said = header.match(/Timed out after \d+s/)?.[0];
  if (said !== undefined) return said;
  return new RegExp(`\\(exit ${TIMEOUT_EXIT_CODE}\\b`).test(header) ? "Timed out" : null;
}

export function parseLaneLog(log: string): LaneFailure[] {
  const clean = Bun.stripANSI(log).replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "");
  const headers = [...clean.matchAll(/^(FAILED|FLAKY) (scripts\/[\w.-]+\.ts)(?=[:\s]).*$/gm)];
  return headers.map((header, index) => {
    const body = clean.slice((header.index ?? 0) + header[0].length, headers[index + 1]?.index ?? clean.length);
    const limit = timedOut(header[0]);
    return {
      script: header[2] ?? "",
      outcome: header[1] === "FLAKY" ? "flaky" : "failed",
      ...(limit === null ? failureSite(body) : { site: null, message: `${limit} (the lane's limit)` }),
    };
  });
}

export interface FailureObservation extends LaneFailure {
  readonly main: boolean;
  readonly runId: number;
  readonly branch: string;
  readonly createdAt: string;
}

export interface RankedFailure {
  readonly script: string;
  readonly site: string | null;
  readonly message: string | null;
  failed: number;
  flaky: number;
  main: number;
  runId: number;
  branch: string;
  createdAt: string;
}

export function aggregateFailures(observations: readonly FailureObservation[]): RankedFailure[] {
  const rows = new Map<string, RankedFailure>();
  for (const observation of observations) {
    const key = JSON.stringify([observation.script, observation.site, observation.message]);
    let row = rows.get(key);
    if (!row) {
      row = { script: observation.script, site: observation.site, message: observation.message, failed: 0, flaky: 0, main: 0, runId: observation.runId, branch: observation.branch, createdAt: observation.createdAt };
      rows.set(key, row);
    }
    row[observation.outcome]++;
    if (observation.main) row.main++;
    if (observation.createdAt > row.createdAt || (observation.createdAt === row.createdAt && observation.runId > row.runId)) {
      row.runId = observation.runId;
      row.branch = observation.branch;
      row.createdAt = observation.createdAt;
    }
  }
  return [...rows.values()].sort((a, b) =>
    (b.failed + b.flaky) - (a.failed + a.flaky) ||
    b.createdAt.localeCompare(a.createdAt) ||
    JSON.stringify([a.script, a.site, a.message]).localeCompare(JSON.stringify([b.script, b.site, b.message])));
}

class GhError extends Error {}

/** A write passes `attempts: 1`, since a 5xx may come after the write was done; `input` is its standard input. */
export async function gh(args: string[], { attempts = 3, input }: { attempts?: number; input?: string } = {}): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const child = Bun.spawn(["gh", ...args], { stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (code === 0) return stdout;
    const message = stderr.trim() || stdout.trim();
    if (attempt >= attempts || !/HTTP 5\d\d\b/.test(message)) throw new GhError(message);
  }
}

async function pooled<T, R>(items: readonly T[], visit: (item: T) => Promise<R>): Promise<R[]> {
  const queue = [...items];
  const results: R[] = [];
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) results.push(await visit(item));
    }
  }));
  return results;
}

/** A run of the default branch itself: a fork's pull request from a branch of that name is not one. */
export const isMainRun = (run: { readonly event: string; readonly head_branch: string }, defaultBranch: string): boolean =>
  run.event !== "pull_request" && run.head_branch === defaultBranch;

interface Run {
  readonly id: number;
  readonly run_attempt: number;
  readonly event: string;
  readonly head_branch: string;
  readonly created_at: string;
  readonly check_suite_node_id: string;
}

interface Job {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

async function flaggedFlaky(repo: string, job: Job): Promise<boolean | "unread"> {
  let text: string;
  try { text = await gh(["api", `repos/${repo}/check-runs/${job.id}/annotations?per_page=100`, "--paginate", "--slurp"]); }
  catch (error) {
    if (error instanceof GhError && /HTTP 5\d\d\b/.test(error.message)) return "unread";
    throw error;
  }
  const pages: Annotation[][] = JSON.parse(text);
  return pages.flat().some(isFlakyWarning);
}

interface Annotation { readonly title: string | null }
const isFlakyWarning = (annotation: Annotation): boolean => annotation.title?.startsWith("Flaky browser script") === true;

interface CheckRunAnswer { readonly databaseId: number; readonly annotations: { readonly totalCount: number; readonly nodes: readonly Annotation[] } }

/** GraphQL's answer to suitePageQuery: by alias `s<i>`, one page of the i-th check suite's check runs (jobs of any attempt) with their first annotations. */
interface SuitePagesAnswer {
  readonly data: Readonly<Record<string, { readonly checkRuns?: { readonly pageInfo?: { readonly hasNextPage: boolean; readonly endCursor?: string | null } | null; readonly nodes: readonly CheckRunAnswer[] } } | null>>;
}

/**
 * GitHub refuses a query whose nested connections ask for too many nodes ("Resource limits for this query exceeded"):
 * 20 suites x 100 check runs x 15 annotations did on run 48888165593. A query asks for at most SUITES_PER_QUERY x
 * RUNS_PER_PAGE x (1 + ANNOTATIONS_PER_RUN) = 1,600 nodes however many runs and jobs a day has, and pages on by cursor.
 */
const SUITES_PER_QUERY = 4;
const RUNS_PER_PAGE = 25;
const ANNOTATIONS_PER_RUN = 15;

// checkType ALL: without it a suite lists only its latest attempt's check runs, and the scan reads every attempt
const suitePageQuery = (suites: number): string => {
  const indexes = Array.from({ length: suites }, (_, index) => index);
  const variables = indexes.map((index) => `$id${index}: ID!, $after${index}: String`).join(", ");
  const fields = indexes.map((index) =>
    `s${index}: node(id: $id${index}) { ... on CheckSuite { checkRuns(first: ${RUNS_PER_PAGE}, after: $after${index}, filterBy: {checkType: ALL}) { pageInfo { hasNextPage endCursor } nodes { databaseId annotations(first: ${ANNOTATIONS_PER_RUN}) { totalCount nodes { title } } } } } }`);
  return `query(${variables}) { ${fields.join(" ")} }`;
};

/**
 * Whether each check run carries the flaky warning, by job id (a check run's id is its job's). A run with more
 * annotations than the answer holds, none of them the warning, is left out: its annotations are read through REST.
 */
function flaggedJobs(runs: readonly CheckRunAnswer[]): Map<number, boolean> {
  const flagged = new Map<number, boolean>();
  for (const run of runs) {
    const flaky = run.annotations.nodes.some(isFlakyWarning);
    if (flaky || run.annotations.totalCount <= run.annotations.nodes.length) flagged.set(run.databaseId, flaky);
  }
  return flagged;
}

/**
 * The flaky warnings of the jobs of these check suites, read a page of several suites at a time through GraphQL: one
 * REST request per passed job would spend most of the Actions token's 1,000 REST requests an hour on a day's scan. A
 * job missing from the map (one whose page a server error or GraphQL's rate limit kept from us, or past a page that
 * gave no new cursor to go on from) has its annotations read through REST as before.
 */
export async function flaggedBySuite(suites: readonly string[], api: typeof gh = gh): Promise<Map<number, boolean>> {
  const flagged = new Map<number, boolean>();
  const pages: { readonly suite: string; readonly after: string | null; readonly seen: ReadonlySet<string> }[] = suites.map((suite) => ({ suite, after: null, seen: new Set() }));
  while (pages.length > 0) {
    const batch = pages.splice(0, SUITES_PER_QUERY);
    const variables = batch.flatMap(({ suite, after }, index) => ["-f", `id${index}=${suite}`, ...(after === null ? [] : ["-f", `after${index}=${after}`])]);
    let text: string;
    try { text = await api(["api", "graphql", "-f", `query=${suitePageQuery(batch.length)}`, ...variables]); }
    catch (error) {
      if (error instanceof GhError && /HTTP 5\d\d\b|rate limit/i.test(error.message)) continue;
      throw error;
    }
    const answer: SuitePagesAnswer = JSON.parse(text);
    batch.forEach(({ suite, seen }, index) => {
      const runs = answer.data[`s${index}`]?.checkRuns;
      if (runs === undefined) return;
      for (const [job, flaky] of flaggedJobs(runs.nodes)) flagged.set(job, flaky);
      const next = runs.pageInfo?.hasNextPage === true ? runs.pageInfo.endCursor : null;
      if (typeof next === "string" && !seen.has(next)) pages.push({ suite, after: next, seen: new Set([...seen, next]) });
    });
  }
  return flagged;
}

export interface ScanStats {
  readonly runs: number;
  jobs: number;
  jobsSkipped: number;
  jobsClean: number;
  jobsOverloaded: number;
  logsRead: number;
  runsUnread: number;
  logsUnread: number;
}

export interface Scan {
  readonly repo: string;
  readonly hours: number;
  readonly since: string;
  readonly until: string;
  readonly stats: ScanStats;
  readonly rows: readonly RankedFailure[];
  readonly overloaded: readonly OverloadedJob[];
}

export function sortOverloadedJobs(jobs: readonly OverloadedJob[]): OverloadedJob[] {
  return [...jobs].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt) ||
    b.runId - a.runId ||
    a.jobId - b.jobId);
}

export async function scan(hours: number, repoName?: string): Promise<Scan> {
  if (!Number.isFinite(hours) || hours <= 0) throw new Error("--hours must be a positive number");
  const repo = repoName ?? (await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
  const until = new Date();
  const since = new Date(until.getTime() - hours * 3_600_000).toISOString();
  const runPages: { workflow_runs: Run[] }[] = JSON.parse(await gh([
    "api", `repos/${repo}/actions/workflows/ci.yml/runs?per_page=100&created=${encodeURIComponent(`>=${since}`)}`, "--paginate", "--slurp",
  ]));
  const runs = runPages.flatMap((page) => page.workflow_runs);
  const defaultBranch = (await gh(["api", `repos/${repo}`, "--jq", ".default_branch"])).trim();
  const stats: ScanStats = { runs: runs.length, jobs: 0, jobsSkipped: 0, jobsClean: 0, jobsOverloaded: 0, logsRead: 0, runsUnread: 0, logsUnread: 0 };
  const groups = await pooled(runs, async (run) => {
    const jobs: { run: Run; job: Job }[] = [];
    for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
      let text: string;
      try {
        text = await gh(["api", `repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`, "--paginate", "--slurp"]);
      } catch (error) {
        if (!(error instanceof GhError) || !/HTTP 5\d\d\b/.test(error.message)) throw error;
        stats.runsUnread++;
        continue;
      }
      const pages: { jobs: Job[] }[] = JSON.parse(text);
      for (const job of pages.flatMap((page) => page.jobs)) {
        if (!job.name.startsWith("Browser regression")) continue;
        stats.jobs++;
        if (job.status !== "completed" || (job.conclusion !== "success" && job.conclusion !== "failure")) stats.jobsSkipped++;
        else jobs.push({ run, job });
      }
    }
    return jobs;
  });
  const passed = groups.flat().filter(({ job }) => job.conclusion === "success");
  const suites = await flaggedBySuite([...new Set(passed.map(({ run }) => run.check_suite_node_id))]);
  let allowEscapes = true;
  const overloaded: OverloadedJob[] = [];
  const observations = await pooled(groups.flat(), async ({ run, job }) => {
    const flagged = job.conclusion === "success" ? suites.get(job.id) ?? await flaggedFlaky(repo, job) : true;
    if (flagged === false) {
      stats.jobsClean++;
      return [];
    }
    const args = ["api", `repos/${repo}/actions/jobs/${job.id}/logs`];
    let log: string;
    try {
      try {
        log = await gh(allowEscapes ? [...args, "--allow-escape-sequences"] : args);
      } catch (error) {
        if (!(error instanceof GhError) || !/unknown flag.*allow-escape-sequences/.test(error.message)) throw error;
        allowEscapes = false;
        log = await gh(args);
      }
    } catch (error) {
      if (!(error instanceof GhError) || !/HTTP (404|410|5\d\d)\b/.test(error.message)) throw error;
      if (/HTTP 5\d\d\b/.test(error.message) || flagged === "unread") stats.logsUnread++;
      else stats.jobsSkipped++;
      return [];
    }
    if (!log.trim()) {
      if (flagged === "unread") stats.logsUnread++;
      else stats.jobsSkipped++;
      return [];
    }
    stats.logsRead++;
    const parsed = parseLaneLog(log);
    const main = isMainRun(run, defaultBranch);
    if (isOverloadedJob(parsed)) {
      stats.jobsOverloaded++;
      overloaded.push({
        runId: run.id,
        jobId: job.id,
        jobName: job.name,
        branch: run.head_branch,
        main,
        createdAt: run.created_at,
        timeouts: overloadedTimeoutCount(parsed),
        scripts: new Set(parsed.map((failure) => failure.script)).size,
      });
      return [];
    }
    return parsed.map((failure) => ({
      ...failure, main, runId: run.id, branch: run.head_branch, createdAt: run.created_at,
    }));
  });
  return { repo, hours, since, until: until.toISOString(), stats, rows: aggregateFailures(observations.flat()), overloaded: sortOverloadedJobs(overloaded) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { hours: { type: "string", default: "24" }, repo: { type: "string" }, json: { type: "boolean", default: false } },
  });
  const { since, stats, rows, overloaded } = await scan(Number(values.hours), values.repo);
  if (values.json) {
    console.log(JSON.stringify({ ...stats, rows, overloaded }, null, 2));
    return;
  }
  const overloadedNote = stats.jobsOverloaded > 0 ? `, ${stats.jobsOverloaded} overloaded` : "";
  console.log(`${stats.runs} CI runs since ${since}; browser jobs: ${stats.jobs}, of which ${stats.jobsClean} passed with no second run, ${stats.logsRead} had their log read${overloadedNote} and ${stats.jobsSkipped} were skipped (running, skipped or without a log).`);
  if (stats.jobs === 0) {
    console.log(stats.runsUnread > 0 ? `Nothing was read: ${stats.runsUnread} run attempts' job lists answered a server error.` : "Nothing was read.");
    return;
  }
  const unread = stats.runsUnread + stats.logsUnread;
  if (unread > 0) console.log(`Not read for a server error: ${stats.runsUnread} run attempts' job lists and ${stats.logsUnread} jobs whose log or annotations could not be read.`);
  if (rows.length === 0) {
    const scope = overloaded.length > 0 ? " outside overloaded jobs" : "";
    console.log(unread > 0 ? `No browser script failed or needed a second run${scope} in what could be read.` : `No browser script failed or needed a second run${scope}.`);
  } else {
    console.log("failed\tflaky\ton main\tscript\tsite\tmessage\tmost recent run\tbranch");
    for (const row of rows) console.log([row.failed, row.flaky, row.main, row.script, row.site ?? "-", row.message ?? "-", row.runId, row.branch].join("\t"));
  }
  if (overloaded.length > 0) {
    console.log(`\noverloaded browser jobs (${OVERLOADED_TIMEOUT_SCRIPTS}+ timed-out scripts in one attempt, excluded from script counts):`);
    console.log("timeouts\tscripts\ton main\tjob\trun\tbranch");
    for (const item of overloaded) console.log([item.timeouts, item.scripts, item.main ? "yes" : "no", item.jobName, item.runId, item.branch].join("\t"));
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
