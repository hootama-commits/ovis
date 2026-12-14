import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RECORD, advisories, readRecord, verdict, type AuditRecord } from "./deps-audit.ts";

const repo = join(import.meta.dir, "..");
const record = readRecord(readFileSync(join(repo, RECORD), "utf8"));
type Git = (...args: string[]) => { status: number | null; stdout: string; stderr: string };
const gitAt = (cwd: string): Git => (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
const realGit = gitAt(repo);

// The advisories reviewed when the list was introduced; a base commit without the list holds it to these.
const INTRODUCED = ["GHSA-c6wh-w8c3-cv3g", "GHSA-g3hv-75wg-m249", "GHSA-c859-jr93-m5j4", "GHSA-w5hq-g745-h8pq"];

function baseAccepted(env: Record<string, string | undefined> = process.env, git: Git = realGit): Set<string> {
  const named = env["RATCHET_BASE"];
  let at: string | null = null;
  if (named) {
    if (git("cat-file", "-e", `${named}^{commit}`).status !== 0) throw new Error(`RATCHET_BASE ${named} is not in this checkout: fetch it first`);
    at = named;
  } else {
    const found = git("merge-base", "HEAD", "origin/main");
    if (found.status === 0) at = found.stdout.trim();
  }
  if (at === null) throw new Error("no base commit to compare with: set RATCHET_BASE or fetch origin/main");
  const listed = git("ls-tree", "--name-only", at, "--", RECORD);
  if (listed.status !== 0) throw new Error(`git ls-tree ${at} failed: ${listed.stderr}`);
  if (listed.stdout.trim() === "") return new Set(INTRODUCED);
  const shown = git("show", `${at}:${RECORD}`);
  if (shown.status !== 0) throw new Error(`git show ${at}:${RECORD} failed: ${shown.stderr}`);
  return new Set(Object.keys(readRecord(shown.stdout).accepted));
}

const advisory = (id: string, title = "a title") => ({ url: `https://github.com/advisories/${id}`, title, severity: "moderate", vulnerable_versions: "<1.0.0" });
const audit = { glob: [advisory("GHSA-aaaa-bbbb-cccc")], uuid: [advisory("GHSA-dddd-eeee-ffff")] };
const accepted: AuditRecord = { about: "", accepted: { "GHSA-aaaa-bbbb-cccc": { package: "glob", reason: "r" }, "GHSA-dddd-eeee-ffff": { package: "uuid", reason: "r" } } };
const child = (exitCode: number, stdout: unknown, stderr = "") => ({ exitCode, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr });

describe("bun audit against the accepted list", () => {
  it("reads each advisory's GHSA id and package", () => {
    expect(advisories(audit).map(({ id, package: pkg }) => [id, pkg])).toEqual([["GHSA-aaaa-bbbb-cccc", "glob"], ["GHSA-dddd-eeee-ffff", "uuid"]]);
  });

  it("passes a whole answer: exactly the accepted advisories, or a clean tree with an empty list", () => {
    expect(verdict(child(1, audit), accepted).code).toBe(0);
    expect(verdict(child(0, {}), { about: "", accepted: {} }).code).toBe(0);
  });

  it("fails a new advisory and one under another package, naming the fix", () => {
    const fresh = verdict(child(1, { ...audit, minimist: [advisory("GHSA-gggg-hhhh-iiii")] }), accepted);
    expect(fresh.code).toBe(1);
    expect(fresh.lines.join("\n")).toContain("GHSA-gggg-hhhh-iiii");
    expect(fresh.lines.join("\n")).toContain("Fix: update the package");
    expect(verdict(child(1, { lodash: [advisory("GHSA-aaaa-bbbb-cccc")], uuid: audit.uuid }), accepted).code).toBe(1);
  });

  it("fails an accepted advisory bun audit no longer reports, so the list shrinks", () => {
    const stale = verdict(child(1, { glob: audit.glob }), accepted);
    expect(stale.code).toBe(1);
    expect(stale.lines).toEqual([`uuid: GHSA-dddd-eeee-ffff is accepted in ${RECORD} but bun audit no longer reports it. Fix: remove its entry`]);
  });

  it("refuses an answer that is not whole or not well formed (exit 2)", () => {
    for (const bad of [
      child(2, audit),
      child(1, audit, "warn: skipped a registry"),
      child(0, ""),
      child(1, "not json"),
      child(1, [audit.glob, audit.uuid]),
      child(1, { glob: [{ url: "https://example.com/GHSA-aaaa-bbbb-cccc", title: "t", severity: "s" }], uuid: audit.uuid }),
      child(1, { glob: [{ url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc" }], uuid: audit.uuid }),
      child(1, { glob: [], uuid: audit.uuid }),
      child(0, audit),
      child(1, {}),
    ]) expect(verdict(bad, accepted).code).toBe(2);
  });
});

describe(RECORD, () => {
  it("gives every accepted advisory a GHSA id, its package and a reason", () => {
    for (const [id, entry] of Object.entries(record.accepted)) {
      expect(id).toMatch(/^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/);
      expect(entry.package.length).toBeGreaterThan(0);
      expect(entry.reason.length).toBeGreaterThan(0);
    }
  });

  it("accepts no advisory the base commit did not, or the four it was introduced with", () => {
    const before = baseAccepted();
    const added = Object.keys(record.accepted).filter((id) => !before.has(id));
    expect(added, `${RECORD} accepts advisories the base did not: fix them instead (bun update, or an override in package.json)`).toEqual([]);
  });

  it("holds a real base commit without the list to the four it was introduced with, and reads one with it", () => {
    // built in a repository of its own: CI's checkout is one commit deep, so no commit of this one is sure to predate the list
    const root = mkdtempSync(join(tmpdir(), "ovis-deps-audit-base-"));
    try {
      const git = gitAt(root);
      const commit = (files: Record<string, string>): string => {
        for (const [file, text] of Object.entries(files)) {
          mkdirSync(dirname(join(root, file)), { recursive: true });
          writeFileSync(join(root, file), text);
        }
        git("add", "-A");
        git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "c");
        return git("rev-parse", "HEAD").stdout.trim();
      };
      git("init", "-q");
      const before = commit({ "package.json": "{}\n" });
      const after = commit({ [RECORD]: JSON.stringify({ about: "", accepted: { "GHSA-aaaa-bbbb-cccc": { package: "p", reason: "r" } } }) });
      expect(baseAccepted({ RATCHET_BASE: before }, git)).toEqual(new Set(INTRODUCED));
      expect(baseAccepted({ RATCHET_BASE: after }, git)).toEqual(new Set(["GHSA-aaaa-bbbb-cccc"]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds a base without the list to the four it was introduced with, and fails a base it cannot read", () => {
    const answer = (over: Record<string, { status: number; stdout?: string }>): Git => (...args) => ({ stdout: "", stderr: "failed", ...over[args[0]!] ?? { status: 0 } });
    const base = { RATCHET_BASE: "abc" };
    expect(baseAccepted(base, answer({ "ls-tree": { status: 0, stdout: "" } }))).toEqual(new Set(INTRODUCED));
    expect(() => baseAccepted(base, answer({ "ls-tree": { status: 128 } }))).toThrow("git ls-tree abc failed");
    expect(() => baseAccepted(base, answer({ "ls-tree": { status: 0, stdout: RECORD }, show: { status: 128 } }))).toThrow("git show abc");
    expect(baseAccepted(base, answer({ "ls-tree": { status: 0, stdout: RECORD }, show: { status: 0, stdout: JSON.stringify({ about: "", accepted: { "GHSA-aaaa-bbbb-cccc": { package: "p", reason: "r" } } }) } }))).toEqual(new Set(["GHSA-aaaa-bbbb-cccc"]));
    expect(() => baseAccepted({}, answer({ "merge-base": { status: 1 } }))).toThrow("no base commit");
  });
});
