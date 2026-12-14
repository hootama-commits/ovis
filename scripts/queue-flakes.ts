/**
 * Flaky tests are written down in every CI run of this repository, so that each gets an owner and a fix: a unit or
 * integration test file that failed is run once more, alone (scripts/ci-tests.ts), and a browser script once more
 * (scripts/ci-browser-parallel.ts); one that passes then is a flake. Each is a record in a JSON file of the job's
 * artifact (`<CHECK_DIR>/queue-flakes/<suite>.json`), a warning, a line of the job's log and the job summary; the flake
 * ledger (scripts/flake-ledger.ts, run by .github/workflows/queue-flakes.yml once the run ends) reads the warnings back
 * into one issue per flaky test.
 *
 * What a flake does to the job depends on the run. A merge queue run (`merge_group`) tests a pull request that passed
 * its own checks again, on top of main and the ones ahead of it; a flake there would take it out of the queue and
 * rebuild every entry behind it, so there alone a flake does not fail its job. A pull request's run and a push run stay
 * strict: the flake is recorded and the job fails as before, and past MAX_STRICT_RERUNS failed files none is run again
 * (that many failures are a break, not a flake). A soak run of main (`OVIS_SOAK=1`, .github/workflows/soak.yml) records
 * every failure, a file that failed again too. Outside GitHub Actions nothing is run again or recorded.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resourcesLine, type Resources } from "./runner-resources.ts";

export const FLAKE_TITLE = "Flaky test recorded";
/** The title of the records' warnings before every run recorded them; the ledger still reads it. */
export const LEGACY_FLAKE_TITLE = "Flaky test in the merge queue";
/** A line of a warning that holds a record as JSON, which scripts/flake-runs.ts reads back. */
export const RECORD_PREFIX = "ovis-flake: ";
/**
 * GitHub keeps 10 warnings of a step and 4,096 characters of each, so the records go out first (a browser lane's own
 * warnings follow them) and packed: each warning holds as many record lines as fit in MAX_MESSAGE characters, each line
 * at most MAX_LINE (a record of many tests takes several), each test name at most MAX_NAME, a cut one ending in a hash
 * of the whole name so that two long names stay two tests. At most MAX_WARNINGS warnings: when the records need more,
 * the last says how many tests did not fit, on a MORE_PREFIX line, and scripts/flake-runs.ts then reads them from the
 * job's log, where every record line is printed too. The JSON file keeps every record whole.
 */
export const MORE_PREFIX = "ovis-flake-more: ";
export const MAX_WARNINGS = 8;
export const MAX_MESSAGE = 3500;
export const MAX_LINE = 1000;
export const MAX_NAME = 300;
export const MAX_STRICT_RERUNS = 3;
/** The most test names one record line holds; scripts/flake-runs.ts reads no line with more. */
export const MAX_LINE_TESTS = 50;

type Env = Record<string, string | undefined>;

export const passesOnRetry = (env: Env = process.env): boolean => env["GITHUB_EVENT_NAME"] === "merge_group";
export const recordsFlakes = (env: Env = process.env): boolean => env["GITHUB_ACTIONS"] === "true";
export const soakRun = (env: Env = process.env): boolean => env["OVIS_SOAK"] === "1";

export interface FlakeRecord {
  readonly suite: "unit" | "integration" | "browser";
  readonly file: string;
  /** the tests that failed on the first run; empty when the run named none (a crash or a browser script) */
  readonly tests: readonly string[];
  /** what the second run did: "failed" and "not-rerun" (stopped at its time limit, or reruns off) are recorded by a soak run only */
  readonly retry: "passed" | "failed" | "not-rerun";
  /** a soak's property-test seed that made the file fail, `<variable>=<value>` (scripts/soak-part.ts) */
  readonly seed?: string;
  readonly run: string | null;
  readonly attempt: number | null;
  readonly event: string | null;
  readonly sha: string | null;
  readonly runner: string | null;
  readonly job: string | null;
  /** the runner's CPU throttling and memory stalls from the runner's start to the failure (scripts/runner-resources.ts) */
  readonly resources: Resources | null;
}

export type Suite = FlakeRecord["suite"];

export function flakeRecord(suite: Suite, file: string, tests: readonly string[], env: Env = process.env, resources: Resources | null = null, retry: FlakeRecord["retry"] = "passed"): FlakeRecord {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = env;
  return {
    suite,
    file,
    tests,
    retry,
    run: server && repo && run ? `${server}/${repo}/actions/runs/${run}${attempt ? `/attempts/${attempt}` : ""}` : null,
    attempt: attempt && /^\d+$/.test(attempt) ? Number(attempt) : null,
    event: env["GITHUB_EVENT_NAME"] || null,
    sha: env["GITHUB_SHA"] || null,
    runner: env["RUNNER_NAME"] || null,
    job: env["GITHUB_JOB"] || null,
    resources,
  };
}

/** The tests bun reported as failed, by its `(fail) describe > test [12.00ms]` lines, each once and in order. */
export function failedTests(output: string): string[] {
  const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
  return [...new Set([...plain.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)].map((match) => match[1]!.trim()))];
}

export const workflowData = (message: string): string =>
  message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/**
 * A name cut to at most MAX_NAME UTF-16 units (what the reader counts), between code points so that no character is
 * split, ending in the first 8 hex digits of the whole name's SHA-256.
 */
export function cutName(name: string): string {
  let kept = "";
  for (const point of name) {
    if (kept.length + point.length > MAX_NAME - 13) break;
    kept += point;
  }
  return `${kept}... #${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

/** A record as warning lines: its tests, names cut to MAX_NAME, split over as many lines as MAX_LINE needs. */
export function recordLines(record: FlakeRecord): string[] {
  const line = (tests: readonly string[]): string => `${RECORD_PREFIX}${JSON.stringify({ ...record, tests })}`;
  const names = record.tests.map((name) => (name.length > MAX_NAME ? cutName(name) : name));
  if (names.length === 0) return [line([])];
  const lines: string[] = [];
  let chunk: string[] = [];
  for (const name of names) {
    if (chunk.length > 0 && (chunk.length >= MAX_LINE_TESTS || line([...chunk, name]).length > MAX_LINE)) {
      lines.push(line(chunk));
      chunk = [];
    }
    chunk.push(name);
  }
  return [...lines, line(chunk)];
}

/** What the records mean for this run's job, said at the head of each warning and of the summary. */
/** What the records mean for the job; `fails` false when the job decided they fail nothing (a quarantined browser script). */
export function consequence(env: Env = process.env, fails = true): string {
  if (soakRun(env)) return "A soak run of main: every failure is recorded in the flake ledger.";
  if (passesOnRetry(env)) return "Failed, then passed when run again. In a merge queue run that does not fail the job; recorded in the flake ledger so that it gets fixed.";
  if (!fails) return "Failed, then passed when run again. Recorded in the flake ledger; it does not fail this job (quarantined).";
  return "Failed, then passed when run again. Recorded in the flake ledger; the job still fails, as only a merge queue run lets a flake pass.";
}

/** The warnings' messages: the records' lines packed under MAX_MESSAGE characters each, at most MAX_WARNINGS of them. */
export function flakeWarnings(records: readonly FlakeRecord[], path = "the job's queue-flakes JSON file", head = consequence({})): string[] {
  const lines = records.flatMap((record) => recordLines(record).map((line) => ({ line, tests: Math.max(1, (JSON.parse(line.slice(RECORD_PREFIX.length)) as FlakeRecord).tests.length) })));
  const pack = (room: number): { messages: string[]; left: number } => {
    const messages: string[] = [];
    let message = head;
    let index = 0;
    for (; index < lines.length; index++) {
      const { line } = lines[index]!;
      if (message !== head && message.length + 1 + line.length > MAX_MESSAGE) {
        if (messages.length + 1 === room) break;
        messages.push(message);
        message = head;
      }
      message += `\n${line}`;
    }
    return { messages: message === head ? messages : [...messages, message], left: lines.slice(index).reduce((sum, { tests }) => sum + tests, 0) };
  };
  const all = pack(MAX_WARNINGS);
  if (all.left === 0) return all.messages;
  // one warning fewer for the records, and the last one says what did not fit
  const some = pack(MAX_WARNINGS - 1);
  return [...some.messages, `${some.left} more flaky tests did not fit in GitHub's warnings of this step: the flake ledger reads them from this job's log, and ${path} keeps every record.\n${MORE_PREFIX}${some.left}`];
}

/**
 * Writes the records down: `<CHECK_DIR or .ci>/queue-flakes/<suite>.json`, the warnings of flakeWarnings and the job
 * summary. Returns the file's path, or null when there is nothing to record.
 */
export function reportFlakes(suite: Suite, records: readonly FlakeRecord[], env: Env = process.env, log: (line: string) => void = console.log, fails = true): string | null {
  if (records.length === 0) return null;
  const dir = join(env["CHECK_DIR"] || ".ci", "queue-flakes");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${suite}.json`);
  writeFileSync(path, `${JSON.stringify({ records }, null, 2)}\n`);
  if (env["GITHUB_ACTIONS"]) {
    for (const message of flakeWarnings(records, path, consequence(env, fails))) log(`::warning title=${FLAKE_TITLE}::${workflowData(message)}`);
    // every record line in the log as well, for the records past what the warnings hold
    for (const line of records.flatMap(recordLines)) log(line);
  }
  if (env["GITHUB_STEP_SUMMARY"]) {
    const item = (record: FlakeRecord): string => `- \`${record.file}\`${record.tests.length > 0 ? `: ${record.tests.map((name) => `\`${name.replaceAll("`", "'")}\``).join(", ")}` : ""}`
      + `${record.retry === "failed" ? " (failed when run again too)" : record.retry === "not-rerun" ? " (not run again)" : ""}${record.resources ? ` (runner: ${resourcesLine(record.resources)})` : ""}`;
    appendFileSync(env["GITHUB_STEP_SUMMARY"], `### ${FLAKE_TITLE}\n\n${consequence(env, fails)} Recorded in \`${path}\`:\n\n${records.map(item).join("\n")}\n`);
  }
  log(`Recorded ${records.length} flaky ${suite} ${records.length === 1 ? "file" : "files"} in ${path}`);
  return path;
}

export interface FileRun {
  readonly code: number;
  readonly output: string;
}

/** Whether a file's run passed: exit 0 with bun's count lines read (a run that printed none proves nothing). */
export const passed = (run: FileRun): boolean => {
  const plain = run.output.replace(/\x1b\[[0-9;]*m/g, "");
  return run.code === 0 && /^\s*\d+ pass$/m.test(plain) && /^\s*0 fail$/m.test(plain);
};

/**
 * The files that failed (or printed no result), each run once more, alone and one after another, in a GitHub Actions
 * run, and recorded when that passes. They stay failed but in a merge queue run (the module comment says which are run
 * again where); a soak run records the ones that failed again as well.
 */
export async function retryAlone(
  suite: Suite,
  failures: readonly { readonly file: string; readonly output: string; readonly resources?: Resources | null }[],
  rerun: (file: string) => Promise<FileRun>,
  env: Env = process.env,
  log: (line: string) => void = console.log,
): Promise<{ failed: string[]; flakes: FlakeRecord[] }> {
  const all = failures.map(({ file }) => file);
  if (!recordsFlakes(env) || failures.length === 0) return { failed: all, flakes: [] };
  const queue = passesOnRetry(env);
  const soak = soakRun(env);
  if (!queue && !soak && failures.length > MAX_STRICT_RERUNS) {
    log(`\n${suite}: ${failures.length} files failed, more than the ${MAX_STRICT_RERUNS} a strict run runs again: none is, and none is recorded as a flake`);
    return { failed: all, flakes: [] };
  }
  log(`\n${suite}: each of the ${failures.length} failed ${failures.length === 1 ? "file runs" : "files run"} once more, alone; ${queue ? "a merge queue run, so one that passes then does not fail the job" : soak ? "a soak run, so each is recorded" : "one that passes then is recorded, and the job still fails"}`);
  const failed: string[] = [];
  const flakes: FlakeRecord[] = [];
  for (const { file, output, resources } of failures) {
    // a rerun that cannot even start failed again: the rest are still run and reported
    let again: FileRun;
    try { again = await rerun(file); } catch (error) { again = { code: 1, output: `ci-tests: the run again could not start: ${error instanceof Error ? error.message : String(error)}` }; }
    const tests = failedTests(output);
    if (passed(again)) {
      flakes.push(flakeRecord(suite, file, tests, env, resources ?? null));
      if (soak && env["GITHUB_ACTIONS"]) for (const line of recordLines(flakes.at(-1)!)) log(line);
      if (!queue) failed.push(file);
      log(`FLAKY ${file}: failed, then passed when run again alone${tests.length > 0 ? ` (failed first: ${tests.join("; ")})` : ""}; ${queue ? "in a merge queue run that does not fail the job" : "recorded, and the job still fails"}`);
    } else {
      failed.push(file);
      if (soak) {
        flakes.push(flakeRecord(suite, file, tests, env, resources ?? null, "failed"));
        // in the log as soon as it is settled: a later file running the job out of time cannot keep it from the ledger
        if (env["GITHUB_ACTIONS"]) for (const line of recordLines(flakes.at(-1)!)) log(line);
      }
      log(`FAILED AGAIN ${file}: it failed when run again alone too`);
    }
  }
  reportFlakes(suite, flakes, env, log);
  return { failed, flakes };
}
