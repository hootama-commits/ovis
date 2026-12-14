import { describe, expect, it } from "bun:test";
import {
  BOT, LEDGER_LABEL, MAX_TESTS_A_RUN, OWNER_LABEL, accepted, commentBody, hostType, issueBody, issueByTest, issueMark, jobRerunSightings, keyOf, logSightings, missing,
  fixedAt, heldByLane, openedAndLinked, owned, queueIssueSightings, ranTests, reportBody, sightingsIn, sightingsOf, soakDays, staleItems, toFix, weekGroups, type LedgerIssue, type Origin, type Sighting,
} from "./flake-ledger.ts";
import { mergeRecords } from "./flake-runs.ts";
import { flakeRecord } from "./queue-flakes.ts";

const REPO = "o/r";
const AT = "2026-12-10T12:00:00.000Z";
const origin = (run = 9, at = AT): Origin => ({ run: `https://github.com/${REPO}/actions/runs/${run}/attempts/1`, attempt: 1, event: "pull_request", sha: "abc", runner: "vm-pen-cc-03", at });
const throttled = { seconds: 60, throttledPercent: 12.5, throttledSeconds: 7.5, memorySomeSeconds: 0.4, memoryFullSeconds: 0, memoryScope: "host" as const, infraSuspect: true };
const sighting = (test: string, run = 9, at = AT): Sighting => sightingsOf(flakeRecord("unit", test, [], {}), "ci", origin(run, at))[0]!;
const issue = (number: number, test: string, state: "open" | "closed" = "open", options: { by?: string; labels?: string[] } = {}): LedgerIssue => ({
  number, state, title: `Flaky: ${test}`, body: issueBody(sighting(test)), created_at: "2026-12-01T00:00:00Z",
  user: { login: options.by ?? BOT }, labels: (options.labels ?? [LEDGER_LABEL]).map((name) => ({ name })),
});
const bot = (body: string) => ({ body, user: { login: BOT } });

describe("the flaky tests to fix", () => {
  const now = Date.parse(AT);
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
  const queued = (test: string, at: string): Sighting => ({ ...sighting(test, 9, at), event: "merge_group" });

  it("are those seen twice in a week, or once in a merge queue run, most seen first, with their issue, owner and whether a lane took them", () => {
    const sightings = [
      sighting("scripts/twice.test.ts", 1, daysAgo(1)), sighting("scripts/twice.test.ts", 2, daysAgo(6)),
      queued("scripts/queue.test.ts", daysAgo(2)),
      // folded in from pr-merge's flakes.log, which held merge queue runs only
      { ...sighting("scripts/log.test.ts", 3, daysAgo(3)), event: null, source: "pr-merge-log" as const },
      sighting("scripts/once.test.ts", 4, daysAgo(1)),
      // twice, but the first is older than the week
      sighting("scripts/old.test.ts", 5, daysAgo(8)), sighting("scripts/old.test.ts", 6, daysAgo(1)),
    ];
    const issues = [issue(41, "scripts/twice.test.ts", "open", { labels: [LEDGER_LABEL, OWNER_LABEL] }), issue(42, "scripts/queue.test.ts", "closed", { labels: [LEDGER_LABEL, OWNER_LABEL] })];
    expect(toFix(sightings, issues, now)).toEqual([
      { test: "scripts/twice.test.ts", issue: 41, sightings: 2, inQueue: 0, owner: OWNER_LABEL, taken: true, fixedAt: null },
      { test: "scripts/log.test.ts", issue: null, sightings: 1, inQueue: 1, owner: "-", taken: false, fixedAt: null },
      { test: "scripts/queue.test.ts", issue: 42, sightings: 1, inQueue: 1, owner: OWNER_LABEL, taken: false, fixedAt: null },
    ]);
  });

  it("count no sighting dated after the report's moment", () => {
    const later = new Date(now + 3_600_000).toISOString();
    expect(toFix([sighting("scripts/a.test.ts", 1, daysAgo(1)), sighting("scripts/a.test.ts", 2, later)], [], now)).toEqual([]);
    expect(weekGroups([sighting("scripts/a.test.ts", 1, daysAgo(1)), sighting("scripts/a.test.ts", 2, later)], daysAgo(7), AT).byTest.map(({ sightings }) => sightings)).toEqual([1]);
    // GitHub's whole seconds against a clock's milliseconds: the instant counts, not the text
    expect(weekGroups([sighting("scripts/a.test.ts", 1, "2026-12-10T12:00:00Z")], daysAgo(7), "2026-12-10T12:00:00.500Z").byTest).toHaveLength(1);
  });

  it("take an open issue for a lane's only when someone other than the workflow reopened it last", () => {
    const reopened = (login: string, at: string) => ({ event: "reopened", created_at: at, actor: { login } });
    expect(heldByLane([reopened("a-lane", daysAgo(2))])).toBe(true);
    expect(heldByLane([reopened("a-lane", daysAgo(3)), reopened(BOT, daysAgo(1))])).toBe(false);
    expect(heldByLane([])).toBe(false);
    // a reopening that names no one cannot be told: no one's claim, and not closed either
    expect(heldByLane([{ event: "reopened", created_at: daysAgo(1), actor: null }])).toBeNull();
  });

  it("mark a test whose fix merged with no sighting since as fixed, watching; one seen after its fix is still to fix", () => {
    const sightings = [queued("scripts/fixed.test.ts", daysAgo(3)), queued("scripts/again.test.ts", daysAgo(3)), queued("scripts/again.test.ts", daysAgo(1))];
    const issues = [issue(41, "scripts/fixed.test.ts", "closed"), issue(42, "scripts/again.test.ts", "closed")];
    const fixes = new Map([[41, daysAgo(2)], [42, daysAgo(2)]]);
    expect(toFix(sightings, issues, now, fixes).map(({ test, fixedAt }) => [test, fixedAt])).toEqual([["scripts/again.test.ts", null], ["scripts/fixed.test.ts", daysAgo(2)]]);
  });

  it("take a test's fix from the latest pull request of the repository that referred to its issue and merged", () => {
    const ref = (repo: string, merged: string | null, open = false) => ({ event: "cross-referenced", created_at: AT, source: { issue: { state: open ? "open" : "closed", repository_url: `https://api.github.com/repos/${repo}`, pull_request: { merged_at: merged } } } });
    expect(fixedAt([ref(REPO, "2026-12-08T00:00:00Z"), ref(REPO, "2026-12-09T00:00:00Z"), ref(REPO, null, true), ref("x/y", "2026-12-10T00:00:00Z")], REPO)).toBe("2026-12-09T00:00:00Z");
    expect(fixedAt([ref(REPO, null, true)], REPO)).toBeNull();
  });

  it("head the daily report", () => {
    const body = reportBody([], weekGroups([], AT), REPO, 7, AT, [], [
      { test: "scripts/a.test.ts", issue: 41, sightings: 2, inQueue: 1, owner: OWNER_LABEL, taken: false, fixedAt: null },
      { test: "scripts/b.test.ts", issue: 42, sightings: 1, inQueue: 1, owner: OWNER_LABEL, taken: false, fixedAt: "2026-12-09T00:00:00Z" },
    ]);
    expect(body.indexOf("### Flaky tests to fix: 1")).toBeLessThan(body.indexOf("### Fixed, watching: 1"));
    expect(body.indexOf("### Fixed, watching: 1")).toBeLessThan(body.indexOf("### Taken flakes older than"));
    expect(body).toContain(`| [#42](https://github.com/${REPO}/issues/42) | \`scripts/b.test.ts\` | 1 | 2026-12-09T00:00:00Z |`);
    expect(body).toContain(`| [#41](https://github.com/${REPO}/issues/41) | \`scripts/a.test.ts\` | 2 | 1 | \`${OWNER_LABEL}\` | no |`);
    expect(reportBody([], weekGroups([], AT), REPO, 7, AT, [], [], [43, 44])).toContain("Whether a fix merged could not be read for #43, #44");
    const many = reportBody([], weekGroups([], AT), REPO, 7, AT, [], [], Array.from({ length: 10_000 }, (_, n) => 10_000 + n));
    expect(many).toContain("#10019 and 9980 more: listed here");
    expect(many.length).toBeLessThan(60_000);
    expect(reportBody([], weekGroups([], AT), REPO, 7, AT, [], [], [], [45])).toContain("Who holds #45 could not be read");
  });

  it("say how many fixed tests a long report leaves out", () => {
    const watched = Array.from({ length: 2000 }, (_, n) => ({ test: `scripts/t${n}.test.ts`, issue: n + 1, sightings: 1, inQueue: 1, owner: OWNER_LABEL, taken: false, fixedAt: "2026-12-09T00:00:00Z" }));
    const body = reportBody([], weekGroups([], AT), REPO, 7, AT, [], watched);
    expect(body).toContain("### Fixed, watching: 2000");
    expect(body).toMatch(/\n\d+ more\.\n/);
  });
});

describe("host types", () => {
  it("names the machine each kind of runner runs on", () => {
    expect(["GitHub Actions 1000123", "vm-pen-cc-03", "herdr-ci-devswha-ThinkStation-P620-pr-2", "herdr-ci-devswha-System-Product-Name-appb-1", "herdr-ci-ovis-parts-4", "eamac-ovis-mac-2", "ovis-winvm", "who-knows", null].map(hostType))
      .toEqual(["hosted", "pen-vm", "p620", "old-desktop", "hosthatch", "eamac", "winvm", "other", "unknown"]);
  });
});

describe("sightings", () => {
  it("take where they were seen from GitHub, never from the record's own fields", () => {
    const record = { ...flakeRecord("unit", "scripts/a.test.ts", ["one"], {}, throttled), run: "https://github.com/evil/x/actions/runs/1", runner: "@someone", event: "push", sha: "forged" };
    expect(sightingsOf(record, "ci", origin())[0]).toMatchObject({
      test: "scripts/a.test.ts > one", run: `https://github.com/${REPO}/actions/runs/9/attempts/1`, runner: "vm-pen-cc-03", hostType: "pen-vm", event: "pull_request", sha: "abc",
      throttledPercent: 12.5, memoryScope: "host", infraSuspect: true,
    });
  });

  it("are one of the whole file when it named no test or more than three, keeping at most ten names and the count", () => {
    const many = Array.from({ length: 12 }, (_, n) => `t${n}`);
    expect(sightingsOf(flakeRecord("unit", "scripts/a.test.ts", many, {}), "ci", origin()).map(({ test, tests, testCount }) => [test, tests.length, testCount])).toEqual([["scripts/a.test.ts", 10, 12]]);
    expect(sightingsOf(flakeRecord("browser", "scripts/x-regression.ts", [], {}), "ci", origin()).map(({ test }) => test)).toEqual(["scripts/x-regression.ts"]);
  });

  it("of a long list a warning split over lines key the file once its parts are joined again", () => {
    const parts = [flakeRecord("unit", "scripts/a.test.ts", ["one", "two"], {}), flakeRecord("unit", "scripts/a.test.ts", ["three", "four"], {})];
    expect(mergeRecords(parts).flatMap((record) => sightingsOf(record, "ci", origin())).map(({ test }) => test)).toEqual(["scripts/a.test.ts"]);
  });

  it("of a job that passed rerun are its failed files, the job when its log names none, and not a file its failed attempt recorded", () => {
    const job = { id: 1, name: "Fast checks", conclusion: "failure", runner_name: "herdr-ci-ovis-parts-2" };
    const log = "2026-12-10T00:00:00Z FAILED scripts/a.test.ts\n2026-12-10T00:00:00Z FAILED scripts/b.test.ts";
    expect(jobRerunSightings(job, log, origin()).map(({ test }) => test)).toEqual(["scripts/a.test.ts", "scripts/b.test.ts"]);
    expect(jobRerunSightings(job, log, origin(), new Set(["scripts/a.test.ts"])).map(({ test }) => test)).toEqual(["scripts/b.test.ts"]);
    expect(jobRerunSightings(job, log, origin(), new Set(["scripts/a.test.ts", "scripts/b.test.ts"]))).toEqual([]);
    expect(jobRerunSightings(job, "no names", origin()).map(({ test }) => test)).toEqual(["job: Fast checks"]);
  });
});

describe("the issues the ledger owns", () => {
  it("are the workflow token's, labelled, with a key: a labelled issue someone else opened is not taken over", () => {
    expect(owned(issue(41, "scripts/a.test.ts"))).toBe(true);
    expect(owned(issue(41, "scripts/a.test.ts", "open", { by: "someone" }))).toBe(false);
    expect(owned(issue(41, "scripts/a.test.ts", "open", { labels: ["bug"] }))).toBe(false);
    expect(owned({ ...issue(41, "scripts/a.test.ts"), pull_request: {} })).toBe(false);
    expect(issueByTest([issue(40, "scripts/a.test.ts", "open", { by: "someone" }), issue(43, "scripts/a.test.ts"), issue(42, "scripts/a.test.ts")]).get("scripts/a.test.ts")?.number).toBe(42);
  });

  it("read a key only from a mark on a line of its own", () => {
    expect(keyOf(`text\n${issueMark("scripts/a.test.ts > it's `x`")}\n`)).toBe("scripts/a.test.ts > it's `x`");
    expect(keyOf(`quoted ${issueMark("scripts/a.test.ts")}`)).toBeNull();
  });

  it("say what the test did, and that it was in a soak run of main only when the run's metadata says so", () => {
    expect(issueBody(sighting("scripts/a.test.ts"))).toContain("failed, then passed when run again.");
    expect(issueBody({ ...sighting("scripts/a.test.ts"), retry: "failed" })).toContain("failed, and failed again when run again.");
    expect(issueBody({ ...sighting("scripts/a.test.ts"), retry: "not-rerun", source: "soak" })).toContain("failed, and was not run again in a soak run of main.");
    expect(issueBody({ ...sighting("scripts/a.test.ts"), retry: "failed" })).not.toContain("soak");
  });
});

describe("what a run records", () => {
  it("is the sightings of the first tests by name, the same set on a replay, with a count of the rest", () => {
    const many = Array.from({ length: MAX_TESTS_A_RUN + 3 }, (_, n) => sighting(`scripts/t${String(n).padStart(2, "0")}.test.ts`));
    const first = accepted([...many].reverse());
    expect(first.sightings.length).toBe(MAX_TESTS_A_RUN);
    expect(first.dropped).toBe(3);
    expect(accepted(many).sightings.map(({ test }) => test)).toEqual(first.sightings.map(({ test }) => test));
    expect(first.sightings.map(({ test }) => test)).toContain("scripts/t00.test.ts");
  });

  it("writes a sighting once: one test in one attempt of one run, whatever outcome a second record of it gives", () => {
    const one = sighting("scripts/a.test.ts");
    expect(accepted([one, one, { ...one, retry: "job-rerun" }]).sightings).toEqual([one]);
    expect(missing([one, sighting("scripts/a.test.ts", 10)], [one]).map(({ run }) => run)).toEqual([origin(10).run]);
  });

  it("reads back the last marked block of a comment of the workflow's token or a maintainer, not one an outsider wrote", () => {
    const one = sighting("scripts/a.test.ts");
    const other = sighting("scripts/a.test.ts", 10);
    expect(sightingsIn([bot(commentBody(one, REPO)), { body: commentBody(other, REPO), user: { login: "someone" }, author_association: "NONE" }, { body: commentBody(one, REPO), user: { login: "devswha" }, author_association: "OWNER" }]))
      .toEqual([one, one]);
    const forged = { ...one, runner: "<!-- flake-sighting -->\n```json\n{\"test\":\"x\",\"at\":\"y\"}\n```" };
    expect(sightingsIn([bot(commentBody(forged, REPO))])).toEqual([forged]);
    expect(sightingsIn([bot(commentBody(one, REPO))], "scripts/other.test.ts")).toEqual([]);
    expect(sightingsIn([bot(commentBody({ ...one, retry: "invented" as Sighting["retry"] }, REPO))])).toEqual([]);
    // a block in another shape, in a comment otherwise as the recorder writes it
    const stored = (value: unknown) => bot(commentBody(one, REPO).replace(JSON.stringify(one), JSON.stringify(value)));
    const unplaced: Record<string, unknown> = { ...one };
    delete unplaced["run"];
    delete unplaced["attempt"];
    expect(sightingsIn([stored(one)])).toEqual([one]);
    expect(sightingsIn([stored(unplaced)])).toEqual([]);
    expect(sightingsIn([stored({ ...one, memoryScope: "elsewhere" })])).toEqual([]);
    expect(sightingsIn([stored({ ...one, testCount: -1 })])).toEqual([]);
  });

  it("links a run page of this repository only, and keeps every run-written text in one code span", () => {
    const elsewhere = { ...sighting("scripts/a.test.ts"), run: "https://github.com/evil/x/actions/runs/1", event: "@team" };
    expect(commentBody(elsewhere, REPO)).toContain("Seen in `https://github.com/evil/x/actions/runs/1`");
    expect(commentBody(elsewhere, REPO)).toContain("(attempt 1, `@team`)");
    expect(commentBody({ ...sighting("scripts/a.test.ts"), runner: "a`b\nc" }, REPO)).toContain("Runner `a'b c`");
    expect(commentBody(sighting("scripts/a.test.ts"), REPO)).toContain(`Seen in https://github.com/${REPO}/actions/runs/9/attempts/1 `);
  });
});

describe("the reports", () => {
  it("group the week's sightings by test, with their host types, and by host type, with their tests", () => {
    const list = [sighting("scripts/a.test.ts"), { ...sighting("scripts/a.test.ts", 10), hostType: "p620", infraSuspect: true }, sighting("scripts/b.test.ts"), sighting("scripts/old.test.ts", 1, "2026-11-01T00:00:00Z")];
    const { byTest, byHost } = weekGroups(list, "2026-12-03T00:00:00Z");
    expect(byTest).toEqual([
      { key: "scripts/a.test.ts", sightings: 2, infraSuspect: 1, others: ["p620", "pen-vm"] },
      { key: "scripts/b.test.ts", sightings: 1, infraSuspect: 0, others: ["pen-vm"] },
    ]);
    expect(byHost.map(({ key, sightings }) => [key, sightings])).toEqual([["pen-vm", 2], ["p620", 1]]);
  });

  it("count a pull request of this repository opened or merged since the issue last opened, and no other mention", () => {
    const pr = (repo: string, state: string, merged: string | null, at = "2026-12-05T00:00:00Z") =>
      ({ event: "cross-referenced", created_at: at, source: { issue: { state, repository_url: `https://api.github.com/repos/${repo}`, pull_request: { merged_at: merged } } } });
    const old = issue(41, "scripts/a.test.ts");
    expect(openedAndLinked(old, [pr(REPO, "closed", null)], REPO)).toEqual({ openedAt: "2026-12-01T00:00:00Z", linked: false });
    expect(openedAndLinked(old, [pr(REPO, "open", null)], REPO).linked).toBe(true);
    expect(openedAndLinked(old, [pr(REPO, "closed", "2026-12-02T00:00:00Z")], REPO).linked).toBe(true);
    expect(openedAndLinked(old, [pr("other/repo", "open", null)], REPO).linked).toBe(false);
    const reopened = openedAndLinked(old, [pr(REPO, "closed", "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z"), { event: "reopened", created_at: "2026-12-09T00:00:00Z" }], REPO);
    expect(reopened).toEqual({ openedAt: "2026-12-09T00:00:00Z", linked: false });
  });

  it("list open flakes past 72 hours with no such pull request, and fit the issue body's limit", () => {
    const now = Date.parse("2026-12-10T00:00:00Z");
    const items = staleItems([
      { issue: { ...issue(41, "scripts/a.test.ts"), labels: [{ name: LEDGER_LABEL }, { name: OWNER_LABEL }] }, openedAt: "2026-12-01T00:00:00Z", linked: false },
      { issue: issue(42, "scripts/b.test.ts"), openedAt: "2026-12-01T00:00:00Z", linked: true },
      { issue: issue(43, "scripts/c.test.ts"), openedAt: "2026-12-09T00:00:00Z", linked: false },
      { issue: issue(44, "scripts/d.test.ts", "closed"), openedAt: "2026-12-01T00:00:00Z", linked: false },
    ], now);
    expect(items).toEqual([{ number: 41, test: "scripts/a.test.ts", openedAt: "2026-12-01T00:00:00Z", owner: OWNER_LABEL }]);
    expect(reportBody(items, weekGroups([], AT), REPO, 7, AT)).toContain("### Taken flakes older than 72 hours with no linked pull request: 1");
    const huge = Array.from({ length: 2000 }, (_, n) => ({ number: n, test: `scripts/${"x".repeat(150)}${n}.test.ts`, openedAt: AT, owner: OWNER_LABEL }));
    const wide = weekGroups(huge.map((item) => ({ ...sighting(item.test), hostType: `host-${item.number % 9}` })), "2026-12-01T00:00:00Z");
    const body = reportBody(huge, wide, REPO, 7, AT);
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain("Taken flakes older than 72 hours with no linked pull request: 2000");
  });
});

describe("the soak's runs", () => {
  it("count a run only when a soak job of it ran: not one refused, nor one whose admission failed", () => {
    const run = (id: number, conclusion: string) => ({ id, created_at: "2026-12-10T01:00:00Z", conclusion });
    const job = (name: string, conclusion: string | null, started = true) => ({ name, conclusion, started_at: started ? "2026-12-10T01:01:00Z" : null });
    const jobs = new Map([
      [1, [job("Admit the soak", "success"), job("Soak (unit)", "failure")]],
      [2, [job("Admit the soak", "failure"), job("Soak (unit)", "skipped", false)]],
      [3, [job("Admit the soak", "success"), job("Soak (unit)", "success")]],
    ]);
    expect(ranTests([run(1, "failure"), run(2, "failure"), run(3, "success")], jobs).map(({ conclusion }) => conclusion)).toEqual(["failure", "success"]);
  });

  it("count a run once by the latest attempt that ran tests: a later refused attempt does not undo it", () => {
    const at = (name: string, conclusion: string | null, attempt: number, started = true) => ({ name, conclusion, started_at: started ? "2026-12-10T01:01:00Z" : null, run_attempt: attempt });
    const jobs = new Map([[1, [at("Admit the soak", "success", 1), at("Soak (unit)", "failure", 1), at("Admit the soak", "success", 2), at("Soak (unit)", "skipped", 2, false)]],
      [2, [at("Soak (unit)", "failure", 1), at("Soak (unit)", "success", 2)]]]);
    expect(ranTests([{ id: 1, created_at: "2026-12-10T01:00:00Z" }, { id: 2, created_at: "2026-12-10T02:00:00Z" }], jobs).map(({ conclusion }) => conclusion)).toEqual(["failure", "success"]);
  });

  it("call a run cancelled for the merge queue cancelled, not failed, unless a part of it failed; one that never started is no run", () => {
    const job = (name: string, conclusion: string, started = true) => ({ name, conclusion, started_at: started ? "2026-12-10T01:01:00Z" : null });
    const jobs = new Map([
      [1, [job("Soak (unit)", "success"), job("Soak (integration 1)", "cancelled")]],
      [2, [job("Soak (unit)", "failure"), job("Soak (integration 1)", "cancelled")]],
      // one part done, the rest cancelled before they started: not a finished run
      [3, [job("Soak (unit)", "success"), job("Soak (browser 1)", "cancelled", false), job("Soak (browser 2)", "cancelled", false)]],
      [4, [job("Admit the soak", "success"), job("Soak (unit)", "cancelled", false)]],
    ]);
    const runs = [1, 2, 3, 4].map((id) => ({ id, created_at: `2026-12-10T0${id}:00:00Z` }));
    expect(ranTests(runs, jobs).map(({ conclusion }) => conclusion)).toEqual(["cancelled", "failure", "cancelled"]);
  });

  it("take a cancelled attempt's own word when the parts it never started are not listed, but not a later attempt's for an earlier one", () => {
    const at = (conclusion: string, attempt: number, started = true) => ({ name: "Soak (unit)", conclusion, started_at: started ? "2026-12-10T01:01:00Z" : null, run_attempt: attempt });
    // the same listed parts: attempt 1 ran one part; attempt 2 was refused (its parts skipped), the run's conclusion is its own
    const listed = [at("success", 1), at("skipped", 2, false)];
    const jobs = new Map([[1, [at("success", 1)]], [2, listed], [3, listed]]);
    expect(ranTests([
      { id: 1, created_at: "2026-12-10T01:00:00Z", run_attempt: 1, conclusion: "cancelled" },
      // attempt 1 finished, then was run again and refused: still a finished run
      { id: 2, created_at: "2026-12-10T02:00:00Z", run_attempt: 2, conclusion: "cancelled", attempts: new Map([[1, "success"]]) },
      // attempt 1 was cancelled, then run again and refused: still cancelled
      { id: 3, created_at: "2026-12-10T03:00:00Z", run_attempt: 2, conclusion: "cancelled", attempts: new Map([[1, "cancelled"]]) },
    ], jobs).map(({ conclusion }) => conclusion)).toEqual(["cancelled", "success", "cancelled"]);
  });
});

describe("the soak's numbers", () => {
  it("count each day's finished soak runs and the tests the soak saw before any other run did", () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    const runs = [
      { created_at: "2026-12-10T01:00:00Z", conclusion: "success" }, { created_at: "2026-12-10T05:00:00Z", conclusion: "failure" },
      { created_at: "2026-12-11T01:00:00Z", conclusion: "success" }, { created_at: "2026-12-11T11:00:00Z", conclusion: null },
      { created_at: "2026-12-11T06:00:00Z", conclusion: "cancelled" },
    ];
    const soak = (test: string, at: string): Sighting => ({ ...sighting(test, 1, at), source: "soak" });
    const list = [soak("scripts/new.test.ts", "2026-12-10T05:10:00Z"), soak("scripts/new.test.ts", "2026-12-11T01:10:00Z"), sighting("scripts/old.test.ts", 1, "2026-12-10T00:00:00Z"), soak("scripts/old.test.ts", "2026-12-11T01:20:00Z")];
    expect(soakDays(runs, list, 2, now)).toEqual([
      { day: "2026-12-10", runs: 2, failedRuns: 1, cancelledRuns: 0, newFlakes: 1 },
      { day: "2026-12-11", runs: 1, failedRuns: 0, cancelledRuns: 1, newFlakes: 0 },
    ]);
    const body = reportBody([], weekGroups([], AT), "o/r", 7, AT, soakDays(runs, list, 2, now));
    expect(body).toContain("| 2026-12-10 | 2 | 1 | 0 | 1 |");
    expect(body).toContain("| 2026-12-11 | 1 | 0 | 1 | 0 |");
  });
});

describe("folding the old stores in", () => {
  it("reads pr-merge's flakes.log, this repository's lines only, a job without a file as the job", () => {
    const log = [
      "2026-11-30T15:29:23Z\tdevswha/ovis\t46437734257\t1\tBrowser regression (other scripts 1/3)\tscripts/deep-link-demo-regression.ts:686\t5df4ea407",
      "2026-12-10T05:30:01Z\tovis-sh/ovis\t48476035043\t1\tIntegration and browser\t-\t4d4872b2c",
      "2026-12-10T05:30:01Z\tsomeone/fork\t1\t1\tFast checks\tscripts/x.test.ts:1\tabc",
    ].join("\n");
    expect(logSightings(log, "ovis-sh/ovis", ["ovis-sh/ovis", "devswha/ovis"]).map(({ test, run, at }) => [test, run, at])).toEqual([
      ["scripts/deep-link-demo-regression.ts", "https://github.com/ovis-sh/ovis/actions/runs/46437734257/attempts/1", "2026-11-30T15:29:23Z"],
      ["job: Integration and browser", "https://github.com/ovis-sh/ovis/actions/runs/48476035043/attempts/1", "2026-12-10T05:30:01Z"],
    ]);
  });

  it("reads the old tracking issue by each comment's key as written, from the bot or a maintainer, and says no more than a hand-written one does", () => {
    const old = (key: string, shown: string, run: string, by = BOT, association = "NONE", id = 1) => ({
      body: `\`${key.split(" > ")[0]}\` (unit) failed, then passed when run again, in a merge queue run. That did not fail the job; fix the race so it stops.\n\n- Test: \`${shown}\`\n- Run: ${run}\n- Runner: \`vm-pen-cc-04\`, job \`fast\`\n\n<!-- queue-flake: ${encodeURIComponent(key)} -->`,
      user: { login: by }, author_association: association, created_at: "2026-12-07T00:00:00Z", html_url: `https://github.com/ovis-sh/ovis/issues/5454#issuecomment-${id}`,
    });
    const run = "https://github.com/ovis-sh/ovis/actions/runs/1/attempts/2";
    const byHand = {
      body: "Seen again, the queue run passed only after a rerun of the job: [run](https://github.com/ovis-sh/ovis/actions/runs/48/job/9)\n\n<!-- queue-flake: scripts/m.test.ts > keeps the draft when the tab is hidden -->",
      user: { login: "devswha" }, author_association: "OWNER", created_at: "2026-12-08T00:00:00Z", html_url: "https://github.com/ovis-sh/ovis/issues/5454#issuecomment-9",
    };
    const comments = [
      old("scripts/a.test.ts > it's `x`", "it's 'x'", run),
      ...["1", "2", "3", "4"].map((test) => old(`scripts/crash.test.ts > ${test}`, test, run)),
      byHand,
      old("scripts/b.test.ts > x", "x", run, "someone"),
      { ...byHand, body: "<!-- queue-flake:   -->", html_url: "https://github.com/ovis-sh/ovis/issues/5454#issuecomment-10" },
      { ...byHand, body: "<!-- queue-flake:  -->", html_url: "https://github.com/ovis-sh/ovis/issues/5454#issuecomment-11" },
      { ...byHand, body: "Seen once more by hand.\n\n<!-- queue-flake: scripts/m.test.ts > keeps the draft when the tab is hidden -->", html_url: "https://github.com/ovis-sh/ovis/issues/5454#issuecomment-12" },
    ];
    const { sightings, unresolved, marked } = queueIssueSightings(comments, "ovis-sh/ovis");
    expect(sightings.map(({ test, retry, suite, event, run: page }) => [test, retry, suite, event, page])).toEqual([
      ["scripts/m.test.ts > keeps the draft when the tab is hidden", "reported", "unknown", null, "https://github.com/ovis-sh/ovis/actions/runs/48"],
      ["scripts/m.test.ts > keeps the draft when the tab is hidden", "reported", "unknown", null, null],
      ["scripts/a.test.ts > it's `x`", "passed", "unit", "merge_group", run],
      ["scripts/crash.test.ts", "passed", "unit", "merge_group", run],
    ]);
    expect(sightings[0]!.link).toBe("https://github.com/ovis-sh/ovis/issues/5454#issuecomment-9");
    expect([marked, unresolved]).toEqual([9, ["https://github.com/ovis-sh/ovis/issues/5454#issuecomment-10", "https://github.com/ovis-sh/ovis/issues/5454#issuecomment-11"]]);
    // two hand reports of one test with no run are two sightings, told apart by their comments
    expect(accepted(sightings).sightings.length).toBe(sightings.length);
    expect(sightings.find(({ test }) => test === "scripts/crash.test.ts")?.links?.length).toBe(4);
  });
});
