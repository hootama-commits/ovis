/**
 * What one CI run of this repository says about flaky tests, for the flake ledger (scripts/flake-ledger.ts):
 * - the records its jobs wrote (scripts/queue-flakes.ts): read from their warnings, or from the job's log when the
 *   warnings say more did not fit;
 * - the jobs that failed in the run's previous attempt and passed in this one, as a rerun of failed jobs (pr-merge's,
 *   or a person's) makes them: a flake of the job, whose failed files its log names (scripts/ci-tests.ts's and
 *   scripts/ci-browser-parallel.ts's FAILED lines), and whose runner numbers its log holds (scripts/runner-resources.ts).
 * Records are read from warnings, never from artifacts: the job that reads them holds an issues: write token. They are
 * text the run's own code wrote, so a record is taken only in its shape and its sizes (MAX_FILE, MAX_TESTS, MAX_TEST,
 * well-formed Unicode); which run, attempt, commit and runner it came from is asked of GitHub, never taken from it.
 */
import { FLAKE_TITLE, LEGACY_FLAKE_TITLE, MAX_LINE_TESTS, MAX_NAME, MORE_PREFIX, RECORD_PREFIX, type FlakeRecord } from "./queue-flakes.ts";
import { INFRA_SUSPECT_PERCENT, resourcesOf, type Resources } from "./runner-resources.ts";

const SUITES: readonly string[] = ["unit", "integration", "browser"];
const TITLES: readonly string[] = [FLAKE_TITLE, LEGACY_FLAKE_TITLE];
export const MAX_FILE = 300;
export const MAX_TESTS = MAX_LINE_TESTS;
export const MAX_TEST = MAX_NAME + 20;
// a relative path of named segments, in any script (a test file may be named `café.test.ts`); no spaces or controls
const FILE = /^[\p{L}\p{M}\p{N}_@+.-]+(?:\/[\p{L}\p{M}\p{N}_@+.-]+)*$/u;
/** A soak's property-test seed, as the variable the file reads it from: `MODEL_SEED=1234`. */
const SEED = /^[A-Z][A-Z0-9_]{0,40}=\d{1,12}$/;

export interface Annotation {
  readonly title: string | null;
  readonly message: string | null;
}

const text = (value: unknown): value is string => typeof value === "string" && value.isWellFormed();
const textOrNull = (value: unknown): value is string | null => value === null || text(value);
const orNull = <T>(value: unknown, is: (value: unknown) => value is T): T | null => (is(value) ? value : null);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;

/** A record line's record, when it has a record's shape; anything else is null. A field the line's writer predates is null. */
export function recordOf(line: string): FlakeRecord | null {
  let value: unknown;
  try { value = JSON.parse(line.slice(RECORD_PREFIX.length)); } catch { return null; }
  if (typeof value !== "object" || value === null) return null;
  const { suite, file, tests, retry, run, attempt, event, sha, runner, job, resources, seed } = value as Record<string, unknown>;
  if (!text(suite) || !SUITES.includes(suite) || !text(file) || file.length > MAX_FILE || !FILE.test(file) || file.split("/").includes("..")) return null;
  if (!Array.isArray(tests) || tests.length > MAX_TESTS || !tests.every((test) => text(test) && test.length <= MAX_TEST)) return null;
  if (!textOrNull(run) || !textOrNull(runner) || !textOrNull(job)) return null;
  // a record from before the field was written says nothing of it, and was a retry that passed; any other value is no record
  if (retry !== undefined && retry !== "passed" && retry !== "failed" && retry !== "not-rerun") return null;
  if (seed !== undefined && (typeof seed !== "string" || !SEED.test(seed))) return null;
  return {
    suite: suite as FlakeRecord["suite"], file, tests, retry: retry ?? "passed",
    run, attempt: orNull(attempt, isCount), event: orNull(event, text), sha: orNull(sha, text), runner, job, resources: resourcesOf(resources),
    ...(seed === undefined ? {} : { seed }),
  };
}

/** A warning's records, one per line that holds one; `unreadable` counts the record lines in any other shape. */
export function recordsOf(annotation: Annotation): { records: FlakeRecord[]; unreadable: number } {
  if (annotation.title === null || !TITLES.includes(annotation.title) || annotation.message === null) return { records: [], unreadable: 0 };
  const lines = annotation.message.split("\n").filter((candidate) => candidate.startsWith(RECORD_PREFIX));
  const records = lines.map(recordOf).filter((record): record is FlakeRecord => record !== null);
  return { records, unreadable: lines.length - records.length };
}

/** Whether a job's warnings say that more records than they hold are in its log. */
export const morePastWarnings = (annotations: readonly Annotation[]): boolean =>
  annotations.some((annotation) => annotation.title !== null && TITLES.includes(annotation.title) && (annotation.message ?? "").split("\n").some((line) => line.startsWith(MORE_PREFIX)));

// after the runner's timestamp, and the lane's name scripts/ci-lanes.ts puts before each line of a lane run beside others
const logLines = (log: string): string[] => log.split(/\r?\n/).map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "").replace(/^\[[\w-]+\] /, ""));

/**
 * The records a job's log holds: its lines that are a record line after the runner's timestamp. A warning's own
 * command line holds its record lines escaped (`%0A`), so none of them is read twice from it.
 */
export function recordsInLog(log: string): { records: FlakeRecord[]; unreadable: number } {
  const lines = logLines(log).filter((line) => line.startsWith(RECORD_PREFIX));
  const records = lines.map(recordOf).filter((record): record is FlakeRecord => record !== null);
  return { records, unreadable: lines.length - records.length };
}

/** The files a failed job's log names as failed: scripts/ci-tests.ts's `FAILED <file>` and `NO RESULT <file>`, a browser lane's `FAILED <script> (exit …`. */
export function failedFilesInLog(log: string): string[] {
  const files = logLines(log).flatMap((line) => {
    const match = /^(?:FAILED|NO RESULT) (\S+\.(?:test\.tsx?|ts))(?: \(exit .*)?$/.exec(line);
    return match ? [match[1]!] : [];
  });
  return [...new Set(files)];
}

/** The runner's numbers a job's log holds: the last line scripts/runner-resources.ts's reportResources printed. */
export function resourcesInLog(log: string): Resources | null {
  const lines = logLines(log).filter((line) => /: runner CPU /.test(line));
  const line = lines.at(-1);
  if (line === undefined) return null;
  const number = (pattern: RegExp): number | null => {
    const match = pattern.exec(line);
    return match ? Number(match[1]) : null;
  };
  const throttledPercent = number(/CPU throttled in ([\d.]+)% of periods/);
  const memorySomeSeconds = number(/memory stalls ([\d.]+)s some/);
  return {
    seconds: number(/; over ([\d.]+)s/) ?? 0,
    throttledPercent,
    throttledSeconds: number(/of periods \(([\d.]+)s\)/),
    memorySomeSeconds,
    memoryFullSeconds: number(/s some, ([\d.]+)s full/),
    memoryScope: memorySomeSeconds === null ? null : /the host's memory stalls/.test(line) ? "host" : "cgroup",
    infraSuspect: throttledPercent !== null && throttledPercent > INFRA_SUSPECT_PERCENT,
  };
}

export interface Job {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly runner_name: string | null;
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
}

/** The jobs of the previous attempt that failed where the same job of this attempt passed; a name two jobs share matches none. */
export function rerunPasses(previous: readonly Job[], current: readonly Job[]): Job[] {
  const once = (jobs: readonly Job[]): Set<string> => {
    const seen = new Map<string, number>();
    for (const job of jobs) seen.set(job.name, (seen.get(job.name) ?? 0) + 1);
    return new Set([...seen].filter(([, count]) => count === 1).map(([name]) => name));
  };
  const unique = once(previous);
  const passedNow = new Set(current.filter((job) => job.conclusion === "success").map((job) => job.name));
  const uniqueNow = once(current);
  return previous.filter((job) => job.conclusion === "failure" && unique.has(job.name) && uniqueNow.has(job.name) && passedNow.has(job.name));
}

/**
 * A job's records with the parts a warning split back together: one record a file and outcome, its tests joined (a
 * long list is written over several lines, and how many tests failed decides how the file is keyed).
 */
export function mergeRecords(records: readonly FlakeRecord[]): FlakeRecord[] {
  const merged = new Map<string, FlakeRecord>();
  for (const record of records) {
    const key = `${record.suite}\n${record.file}\n${record.retry}\n${record.seed ?? ""}`;
    const before = merged.get(key);
    merged.set(key, before === undefined ? record : { ...before, tests: [...new Set([...before.tests, ...record.tests])] });
  }
  return [...merged.values()];
}
