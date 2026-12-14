import { afterAll, describe, expect, it } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DEPLOY_JOB, DEPLOY_STEP, RECEIPT_LINE, WORKFLOW, checkoutInputs, compareWith, decide, decideSafely, deployCommand, fingerprint, production, productionSettings, type DeployStep, type Inputs, type Pages } from "./relay-deploy-fingerprint.ts";
import { parseWorkflow } from "./shell-workflow-rules.ts";

const repo = join(import.meta.dir, "..");
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

// A copy of apps/relay outside the checkout, at the same depth, so its `../../packages` imports and its packages
// resolve as in the checkout while nothing of the copy shows up in the repository's own file lists.
function relayCopy(): Inputs {
  const root = mkdtempSync(join(tmpdir(), "relay-fingerprint-"));
  made.push(root);
  const relay = join(root, "apps", "relay");
  mkdirSync(join(root, "apps"));
  cpSync(join(repo, "apps/relay"), relay, { recursive: true, filter: (path) => !["node_modules", ".wrangler"].includes(basename(path)) });
  symlinkSync(join(repo, "packages"), join(root, "packages"), "dir");
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
  return { ...checkoutInputs(), relay };
}

const edit = (path: string, change: (text: string) => string) => writeFileSync(path, change(readFileSync(path, "utf8")));
const base = checkoutInputs();
const deployed = async (inputs: Inputs) => ({ known: true as const, fingerprint: await fingerprint(inputs), runId: 1, attempt: 1 });

describe("the deploy decision against the newest receipt", () => {
  it("skips a commit that only moves a file", async () => {
    const receipt = await deployed(base);
    const moved = relayCopy();
    mkdirSync(join(moved.relay, "net"));
    renameSync(join(moved.relay, "address.ts"), join(moved.relay, "net", "address.ts"));
    edit(join(moved.relay, "net", "address.ts"), (text) => text.replaceAll('from "../../', 'from "../../../').replaceAll('from "./', 'from "../'));
    for (const file of ["worker.ts", "bun.ts", "bun-limits.ts"]) edit(join(moved.relay, file), (text) => text.replaceAll('"./address.ts"', '"./net/address.ts"'));
    expect(readFileSync(join(moved.relay, "worker.ts"), "utf8")).toContain('"./net/address.ts"');
    expect(decide(await fingerprint(moved), receipt).deploy).toBe(false);
  });

  it("deploys a change to the Worker's code", async () => {
    const changed = relayCopy();
    edit(join(changed.relay, "worker.ts"), (text) => `${text}\nconsole.log("a changed Worker");\n`);
    expect(decide(await fingerprint(changed), await deployed(base)).deploy).toBe(true);
  });

  it("deploys a production setting, the entry module, the lockfile, the build wrapper and a wrangler bump; not a comment or staging", async () => {
    const receipt = await deployed(base);
    const verdict = async (inputs: Partial<Inputs>) => decide(await fingerprint({ ...base, ...inputs }), receipt).deploy;
    expect(await verdict({ toml: base.toml.replace("  limit = 600", "  limit = 601") })).toBe(true);
    expect(await verdict({ toml: base.toml.replace('compatibility_date = "2026-10-01"', 'compatibility_date = "2026-10-02"') })).toBe(true);
    expect(await verdict({ lock: `${base.lock}\n` })).toBe(true);
    expect(await verdict({ wrapper: `${base.wrapper}\n// changed\n` })).toBe(true);
    const pin = /wrangler@(\d+\.\d+\.\d+)/.exec(base.workflow)![1]!;
    expect(await verdict({ workflow: base.workflow.replaceAll(`wrangler@${pin}`, "wrangler@9.9.9") })).toBe(true);
    expect(await verdict({ toml: `# a note\n${base.toml}` })).toBe(false);
    expect(await verdict({ toml: base.toml.replace('name = "ovis-relay-staging"', 'name = "ovis-relay-staging-2"') })).toBe(false);
    const entry = relayCopy();
    const other = { relay: entry.relay, toml: base.toml.replace('main = "worker.ts"', 'main = "other.ts"') };
    writeFileSync(join(entry.relay, "other.ts"), "export default { fetch: () => new Response(\"other\") };\n");
    expect(await verdict(other)).toBe(true);
    const switched = await deployed({ ...base, ...other });
    writeFileSync(join(entry.relay, "other.ts"), "export default { fetch: () => new Response(\"other, edited\") };\n");
    expect(decide(await fingerprint({ ...base, ...other }), switched).deploy).toBe(true);
  });

  it("deploys a change to what the build wrapper imports", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-fingerprint-root-"));
    made.push(root);
    for (const folder of ["apps", "packages", "node_modules"]) symlinkSync(join(repo, folder), join(root, folder), "dir");
    for (const file of ["bun.lock", "tsconfig.json", WORKFLOW, "scripts/with-relay-build-layout.ts", "scripts/source-scan.ts"]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      cpSync(join(repo, file), join(root, file));
    }
    const receipt = await deployed(base);
    expect(decide(await fingerprint(checkoutInputs(root)), receipt).deploy).toBe(false);
    edit(join(root, "scripts/source-scan.ts"), (text) => `${text}\n// changed\n`);
    expect(decide(await fingerprint(checkoutInputs(root)), receipt).deploy).toBe(true);
  });

  it("asks for approval when the comparison cannot finish", async () => {
    expect(await decideSafely(async () => { throw new Error("GitHub did not answer"); })).toEqual({ deploy: true, reason: "could not compare, so asking for approval: GitHub did not answer" });
    for (const key of ["assets", "site", "build", "alias", "rules", "tsconfig", "find_additional_modules", "base_dir", "no_bundle", "containers"]) {
      await expect(fingerprint({ ...base, toml: `${key} = "x"\n${base.toml}` })).rejects.toThrow(`sets ${key}`);
    }
    for (const other of ["wrangler.json", "wrangler.jsonc"]) {
      const copy = relayCopy();
      writeFileSync(join(copy.relay, other), "{}\n");
      await expect(fingerprint(copy)).rejects.toThrow(`${other} beside wrangler.toml`);
    }
    expect(() => deployCommand(base.workflow.replaceAll(/wrangler@\d+\.\d+\.\d+/g, "wrangler"))).toThrow("pinned wrangler");
    expect(productionSettings(base.toml)["env"]).toBeUndefined();
  });
});

describe("what production holds", () => {
  const step = (runId: number, attempt: number, startedAt: string | null, conclusion: string | null): DeployStep => ({ runId, attempt, jobId: runId * 10 + attempt, startedAt, conclusion });
  // job 31 has a receipt, so only its conclusion can make it unknown
  const receipts: Record<number, string> = { 11: "a".repeat(64), 21: "b".repeat(64), 12: "a".repeat(64), 31: "c".repeat(64) };
  const read = (steps: DeployStep[]) => production(steps, async (s) => receipts[s.jobId] ?? null);

  it("is the receipt of the newest deploy attempt", async () => {
    expect(await read([step(1, 1, "2026-12-01T00:00:00Z", "success"), step(2, 1, "2026-12-02T00:00:00Z", "success")])).toMatchObject({ known: true, fingerprint: "b".repeat(64), runId: 2 });
  });

  it("is what an older run's rerun deployed after a newer run", async () => {
    expect(await read([step(2, 1, "2026-12-02T00:00:00Z", "success"), step(1, 1, "2026-12-01T00:00:00Z", "success"), step(1, 2, "2026-12-03T00:00:00Z", "success")])).toMatchObject({ known: true, runId: 1, attempt: 2 });
  });

  it("is unknown when the newest attempt failed or was cancelled after the one before deployed, or left no receipt", async () => {
    const before = step(1, 1, "2026-12-01T00:00:00Z", "success");
    for (const conclusion of ["failure", "cancelled", null]) {
      const verdict = await read([before, step(3, 1, "2026-12-02T00:00:00Z", conclusion)]);
      expect(verdict.known).toBe(false);
      expect(decide("a".repeat(64), verdict).deploy).toBe(true);
    }
    expect((await read([before, step(4, 1, "2026-12-02T00:00:00Z", "success")])).known).toBe(false);
    expect((await read([])).known).toBe(false);
  });

  it("passes over attempts that never ran the deploy step", async () => {
    expect(await read([step(1, 1, "2026-12-01T00:00:00Z", "success"), step(5, 1, null, null), step(6, 1, "2026-12-09T00:00:00Z", "skipped")])).toMatchObject({ known: true, runId: 1 });
  });

  it("reads a receipt only in the form the deploy job writes it", () => {
    const line = readFileSync(join(repo, WORKFLOW), "utf8").split("\n").find((text) => text.includes("relay-deploy-receipt $("))!;
    expect(line).toContain('::notice title=Relay deploy receipt::relay-deploy-receipt $(cat "$RUNNER_TEMP/relay-fingerprint")');
    expect(RECEIPT_LINE.exec(`relay-deploy-receipt ${"c".repeat(64)}`)?.[1]).toBe("c".repeat(64));
    expect(RECEIPT_LINE.test(`relay-deploy-receipt ${"c".repeat(63)}`)).toBe(false);
  });
});

describe("reading the deploy history", () => {
  // two pages of runs; the newest upload (run 2, attempt 2) is only on the second page of run 2's jobs
  const stale = "a".repeat(64);
  const fresh = "b".repeat(64);
  const job = (id: number, attempt: number, startedAt: string, conclusion = "success") => ({ id, name: DEPLOY_JOB, run_attempt: attempt, steps: [{ name: DEPLOY_STEP, conclusion, started_at: startedAt }] });
  const github = (annotations: Record<number, { message: string }[][]>): Pages => <T>(path: string): T[] => {
    if (path.includes("/workflows/relay-deploy.yml/runs?")) return [{ total_count: 2, workflow_runs: [{ id: 1 }] }, { total_count: 2, workflow_runs: [{ id: 2 }] }] as T[];
    if (path.includes("/runs/1/jobs?filter=all")) return [{ jobs: [job(11, 1, "2026-12-01T00:00:00Z")] }] as T[];
    if (path.includes("/runs/2/jobs?filter=all")) return [{ jobs: [job(21, 1, "2026-12-02T00:00:00Z")] }, { jobs: [job(22, 2, "2026-12-03T00:00:00Z")] }] as T[];
    const id = Number(/check-runs\/(\d+)\/annotations/.exec(path)?.[1]);
    return (annotations[id] ?? [[]]) as T[];
  };
  const receipt = (hash: string) => ({ message: `relay-deploy-receipt ${hash}` });

  it("finds the newest upload on a later page, past a matching stale receipt", async () => {
    const pages = github({ 11: [[receipt(stale)]], 21: [[receipt(stale)]], 22: [[], [receipt(fresh)]] });
    expect(await compareWith(stale, pages, "ovis-sh/ovis")).toMatchObject({ deploy: true });
    expect(await compareWith(fresh, pages, "ovis-sh/ovis")).toMatchObject({ deploy: false });
  });

  it("asks when GitHub's run list is capped or shorter than its total", async () => {
    const capped = (count: number, total: number): Pages => <T>(path: string): T[] => {
      if (path.includes("/workflows/relay-deploy.yml/runs?")) return [{ total_count: total, workflow_runs: Array.from({ length: count }, (_, at) => ({ id: at + 1 })) }] as T[];
      if (path.includes("/jobs?filter=all")) return [{ jobs: [job(Number(/runs\/(\d+)\//.exec(path)![1]) * 10, 1, "2026-12-01T00:00:00Z")] }] as T[];
      return [[receipt(stale)]] as T[];
    };
    expect(await compareWith(stale, capped(1000, 1000), "ovis-sh/ovis")).toMatchObject({ deploy: true });
    expect(await compareWith(stale, capped(3, 5), "ovis-sh/ovis")).toMatchObject({ deploy: true });
    expect(await compareWith(stale, capped(1, 1), "ovis-sh/ovis")).toMatchObject({ deploy: false });
  });

  it("treats two receipts on one job, across pages, as unknown", async () => {
    expect(await compareWith(fresh, github({ 22: [[receipt(fresh)], [receipt(stale)]] }), "ovis-sh/ovis")).toMatchObject({ deploy: true });
  });
});

// GitHub's expression language, as much of it as the deploy job's `if` uses.
function evaluate(expression: string, context: Record<string, unknown>): unknown {
  const tokens = expression.match(/'(?:''|[^'])*'|==|!=|&&|\|\||[!()]|[\w.-]+/g) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  const next = () => tokens[at++]!;
  const lookup = (path: string) => path.split(".").reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], context) ?? "";
  const truthy = (value: unknown) => value !== "" && value !== false && value !== null && value !== 0;
  const primary = (): unknown => {
    const token = next();
    if (token === "!") return !truthy(primary());
    if (token === "(") { const value = or(); next(); return value; }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (peek() === "(") { next(); next(); if (token === "always") return true; throw new Error(`no function ${token}`); }
    return lookup(token);
  };
  const compare = (): unknown => {
    const left = primary();
    if (peek() === "==" || peek() === "!=") { const op = next(); const right = primary(); return (String(left).toLowerCase() === String(right).toLowerCase()) === (op === "=="); }
    return left;
  };
  const and = (): unknown => { let value = compare(); while (peek() === "&&") { next(); const right = compare(); value = truthy(value) ? right : value; } return value; };
  const or = (): unknown => { let value = and(); while (peek() === "||") { next(); const right = and(); value = truthy(value) ? value : right; } return value; };
  const value = or();
  if (at !== tokens.length) throw new Error(`unread: ${tokens.slice(at).join(" ")}`);
  return truthy(value);
}

describe("relay-deploy.yml", () => {
  type Step = { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string> };
  type Job = { needs?: string | string[]; if?: string; environment?: unknown; permissions?: Record<string, string>; outputs?: Record<string, string>; steps?: Step[] };
  const workflow = parseWorkflow(join(repo, WORKFLOW)) as unknown as { on: { push: { paths: string[] } }; jobs: Record<string, Job> };
  const { jobs } = workflow;

  it("asks production only when the comparison finished and said false is the one case it skips", () => {
    const gate = jobs[DEPLOY_JOB]!.if!;
    const run = (over: { ref?: string; event?: string; validate?: string; gates?: string; changes?: string; deploy?: string }) => evaluate(gate, {
      github: { ref: over.ref ?? "refs/heads/main", event_name: over.event ?? "push" },
      needs: { validate: { result: over.validate ?? "success" }, gates: { result: over.gates ?? "success" }, changes: { result: over.changes ?? "success", outputs: over.deploy === undefined ? {} : { deploy: over.deploy } } },
    });
    expect(run({ deploy: "false" })).toBe(false);
    expect(run({ deploy: "true" })).toBe(true);
    expect(run({})).toBe(true);
    expect(run({ deploy: "nonsense" })).toBe(true);
    // GitHub's == ignores case, so the comparison job publishes only an exact lowercase false (next test)
    expect(run({ deploy: "FALSE" })).toBe(false);
    expect(run({ changes: "failure" })).toBe(true);
    expect(run({ changes: "cancelled", deploy: "false" })).toBe(true);
    expect(run({ event: "workflow_dispatch", deploy: "false" })).toBe(true);
    expect(run({ validate: "failure", deploy: "true" })).toBe(false);
    expect(run({ ref: "refs/heads/topic", event: "workflow_dispatch" })).toBe(false);
    // the release gates on this commit (scripts/release-gates-workflow.test.ts), whatever the comparison said
    for (const gates of ["failure", "skipped", "cancelled"]) expect([gates, run({ gates, event: "workflow_dispatch" })]).toEqual([gates, false]);
    expect(jobs[DEPLOY_JOB]!.needs).toEqual(["validate", "gates", "changes"]);
  });

  it("keeps production to the deploy job, and writes the receipt right after the upload", () => {
    expect(Object.entries(jobs).filter(([, job]) => job.environment !== undefined).map(([id]) => id)).toEqual([DEPLOY_JOB]);
    expect(jobs[DEPLOY_JOB]!.environment).toMatchObject({ name: "production" });
    const steps = jobs[DEPLOY_JOB]!.steps!;
    const at = steps.findIndex((step) => step.name === DEPLOY_STEP);
    expect(steps[at]!.id).toBe("deploy");
    expect(steps[at - 1]!.run).toBe('bun scripts/relay-deploy-fingerprint.ts --write "$RUNNER_TEMP/relay-fingerprint"');
    expect(steps[at + 1]!.if).toBe("steps.deploy.outcome == 'success' && steps.fingerprint.outcome == 'success'");
    expect(steps[at - 1]!.env).toBeUndefined();
    expect(steps[at - 1]!.id).toBe("fingerprint");
  });

  it("compares with no secret or environment, builds its fingerprint before any token, and reads only", () => {
    const changes = jobs["changes"]!;
    expect(changes.permissions).toEqual({ contents: "read", actions: "read", checks: "read" });
    expect(changes.outputs).toEqual({ deploy: "${{ steps.answer.outputs.deploy }}" });
    expect(JSON.stringify(changes)).not.toContain("secrets.");
    const steps = changes.steps!;
    const write = steps.findIndex((step) => step.run?.includes("--write"));
    const compare = steps.findIndex((step) => step.id === "compare");
    expect(write).toBeGreaterThan(-1);
    expect(compare).toBe(write + 1);
    expect(steps.slice(0, compare).every((step) => step.env === undefined)).toBe(true);
    expect(steps[compare]!.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    expect(steps[compare]!.run).toBe('bun scripts/relay-deploy-fingerprint.ts --compare "$RUNNER_TEMP/relay-fingerprint"');
    expect(steps[compare + 1]!.id).toBe("answer");
    expect(steps[compare + 1]!.env).toEqual({ ANSWER: "${{ steps.compare.outputs.deploy }}" });
  });

  it.skipIf(process.platform === "win32")("publishes deploy=false only for the comparison's exact lowercase false", () => {
    const script = jobs["changes"]!.steps!.find((step) => step.id === "answer")!.run!;
    const dir = mkdtempSync(join(tmpdir(), "relay-answer-"));
    made.push(dir);
    const answer = (value: string | undefined) => {
      const output = join(dir, `out-${Math.random()}`);
      writeFileSync(output, "");
      const done = Bun.spawnSync(["bash", "-c", script], { env: { PATH: process.env["PATH"] ?? "", GITHUB_OUTPUT: output, ...(value === undefined ? {} : { ANSWER: value }) } });
      expect(done.exitCode).toBe(0);
      return readFileSync(output, "utf8");
    };
    expect(answer("false")).toBe("deploy=false\n");
    for (const value of ["False", "FALSE", "", undefined, "true", " false", "nonsense"]) expect(answer(value)).toBe("deploy=true\n");
  });

  it("starts on every input the fingerprint reads", () => {
    for (const path of ["apps/relay/**", "bun.lock", "package.json", "tsconfig.json", "scripts/with-relay-build-layout.ts", "scripts/source-scan.ts", WORKFLOW, "scripts/relay-deploy-fingerprint.ts"]) {
      expect(workflow.on.push.paths).toContain(path);
    }
  });
});
