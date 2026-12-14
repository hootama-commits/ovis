import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coveringRun, lastGreenProblem } from "./ci-queue-covered.ts";

const REPO = "ovis-sh/ovis";
const SHA = "a".repeat(40);
const own = { GITHUB_REPOSITORY: REPO, GITHUB_SHA: SHA, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/ci.yml@refs/heads/main` };

describe("ci-queue-covered.ts", () => {
  it("asks GitHub nothing outside ci.yml's own run of a push to main", async () => {
    const asked: string[] = [];
    const get = async (url: string) => { asked.push(url); return Response.json({}); };
    for (const env of [
      { ...own, GITHUB_EVENT_NAME: "merge_group" },
      { ...own, GITHUB_EVENT_NAME: "workflow_call" },
      { ...own, GITHUB_REF: "refs/heads/topic" },
      // a workflow that calls ci.yml (a Release run, relay-deploy) names itself here, whatever its name says
      { ...own, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release-validate.yml@refs/heads/main` },
      { ...own, GITHUB_WORKFLOW_REF: `someone/ovis/.github/workflows/ci.yml@refs/heads/main` },
      { ...own, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/ci.yml@refs/heads/topic` },
      { ...own, GITHUB_SHA: "abc" },
    ]) expect((await coveringRun(env, get)).run).toBeNull();
    expect(asked).toEqual([]);
  });

  it("covers nothing when GitHub does not answer, and asks for this commit's merge queue runs of ci.yml", async () => {
    const asked: string[] = [];
    const get = async (url: string) => { asked.push(url); return new Response("down", { status: 502 }); };
    await expect(coveringRun(own, get)).rejects.toThrow("GitHub answered 502");
    expect(asked).toEqual([`https://api.github.com/repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${SHA}&event=merge_group&per_page=100`]);
    const none = async () => Response.json({ total_count: 0, workflow_runs: [] });
    expect(await coveringRun(own, none)).toEqual({ run: null, why: "0 merge queue runs of ci.yml passed this commit, not one" });
  });

  it("covers a commit only when main's last passed commit is the group's base or after it", () => {
    // main: a, b, c; the merge queue group that passed c was built on b
    const dir = mkdtempSync(join(tmpdir(), "ci-queue-covered-"));
    try {
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).stdout.trim();
      git("init", "-q", "-b", "main");
      const [a, b, c] = ["a", "b", "c"].map((name) => { git("commit", "-q", "--allow-empty", "-m", name); return git("rev-parse", "HEAD"); });
      const isAncestor = (older: string, newer: string) => spawnSync("git", ["merge-base", "--is-ancestor", older, newer], { cwd: dir }).status === 0;
      // b's own CI did not pass: a to b was never compared, so c's push runs in full
      expect(lastGreenProblem(b!, a, isAncestor)).toContain("comes before");
      expect(lastGreenProblem(b!, b, isAncestor)).toBeNull();
      expect(lastGreenProblem(a!, b, isAncestor)).toBeNull();
      expect(lastGreenProblem(b!, "", isAncestor)).toBe("main has no passed commit to start from");
      expect(lastGreenProblem(b!, c, isAncestor)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
