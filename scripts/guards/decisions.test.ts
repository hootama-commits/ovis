import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * docs/decisions/ holds one file per product or structure decision (docs/decisions/README.md). A file that drops a
 * field, grows past 10 lines, skips a number or links to nothing stops being something a reader can trust, so each
 * rule below fails with the file and the fix.
 */
const repo = join(import.meta.dir, "../..");
const FOLDER = "docs/decisions";
const FIELDS = ["Date", "Choice", "Alternatives", "Reason", "Link"] as const;
/** The optional last field: the one tsconfig this decision lets stay without a compiler flag (scripts/guards/tsconfig-flags.ts). */
const FLAG_EXCEPTION = "FlagException";
const TSCONFIG = /(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/;
const MAX_LINES = 10;
const NAME = /^(\d{4})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const LINK = /^https:\/\/github\.com\/ovis-sh\/ovis\/(?:pull|issues)\/\d+$/;

/** What is wrong with one decision file, as `name: problem. Fix: ...` lines; none when it holds. */
function decisionProblems(name: string, text: string, exists: (path: string) => boolean, today: string): string[] {
  const problems: string[] = [];
  const bad = (problem: string, fix: string) => problems.push(`${FOLDER}/${name}: ${problem}. Fix: ${fix}`);
  const number = NAME.exec(name)?.[1];
  if (number === undefined) {
    bad("the file name is not NNNN-short-name.md", "rename it to the next free number and a lower-case, dash-separated name");
    return problems;
  }
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  if (lines.length > MAX_LINES) bad(`it has ${lines.length} lines, more than ${MAX_LINES}`, "keep one line per field and move the detail to the linked pull request");
  const title = /^# D-(\d{4}): \S.*$/.exec(lines[0] ?? "");
  if (title === null) bad("the first line is not `# D-NNNN: title`", `start the file with "# D-${number}: " and the decision in a few words`);
  else if (title[1] !== number) bad(`the title says D-${title[1]} but the file name says ${number}`, "make the two numbers the same");
  const fields = lines.slice(1).filter((line) => line.trim() !== "").map((line) => /^- (\w+): (\S.*)$/.exec(line));
  const names = fields.map((field) => field?.[1]);
  const excepts = names.at(-1) === FLAG_EXCEPTION;
  if (fields.some((field) => field === null) || names.slice(0, excepts ? -1 : undefined).join() !== FIELDS.join()) {
    bad(`the fields are ${JSON.stringify(names.map((field) => field ?? "(not a field)"))}`, `write one "- Field: value" line each for ${FIELDS.join(", ")}, in that order, then at most one ${FLAG_EXCEPTION}, and nothing else`);
    return problems;
  }
  if (excepts) {
    // its shape only: a decision stays as written, and a tsconfig gone since leaves it granting nothing
    // (scripts/guards/tsconfig-flags.ts holds the exceptions in force to real projects)
    const project = fields.at(-1)![2]!;
    const repoPath = /^[\w.-]+(?:\/[\w.-]+)*$/.test(project) && !project.split("/").some((part) => part === "." || part === "..");
    if (!repoPath || !TSCONFIG.test(project)) bad(`the ${FLAG_EXCEPTION} ${JSON.stringify(project)} is not one tsconfig path from the repository root`, "name the one tsconfig the decision lets stay without a flag, as its path from the repository root");
  }
  const value = (field: (typeof FIELDS)[number]) => fields[FIELDS.indexOf(field)]![2]!;
  const date = value("Date");
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    bad(`the date ${JSON.stringify(date)} is not a real YYYY-MM-DD day`, "write the day the decision was taken, as 2026-12-10");
  } else if (date > today) bad(`the date ${date} is after today (${today})`, "write the day the decision was taken");
  const link = value("Link");
  const insideRepo = /^[\w./-]+$/.test(link) && !link.startsWith("/") && !link.split("/").some((part) => part === ".." || part === ".");
  if (!LINK.test(link) && !(insideRepo && exists(link))) {
    bad(`the link ${JSON.stringify(link)} is neither shaped as a pull request or issue of ovis-sh/ovis nor a file git tracks here`, "link the pull request that carried the decision, or a committed file that holds it");
  }
  return problems;
}

function numberingProblems(names: readonly string[]): string[] {
  const numbers = names.map((name) => NAME.exec(name)?.[1]).filter((number): number is string => number !== undefined).sort();
  return numbers.flatMap((number, at) => {
    const want = String(at + 1).padStart(4, "0");
    return number === want ? [] : [`${FOLDER}: expected decision ${want} but found ${number}. Fix: number decisions one after another, with no gap and no repeat`];
  });
}

function gitFiles(...args: string[]): string[] {
  const listed = spawnSync("git", ["ls-files", "-z", ...args], { cwd: repo, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files ${args.join(" ")} failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((file) => file !== "");
}
const entries = gitFiles("--cached", "--others", "--exclude-standard", "--", FOLDER)
  .filter((file) => existsSync(join(repo, file))).map((file) => file.slice(FOLDER.length + 1)).filter((name) => name !== "README.md");
const files = entries.filter((name) => !name.includes("/"));
const committed = new Set(gitFiles("--cached"));
const today = new Date().toISOString().slice(0, 10);
const inRepo = (path: string) => committed.has(path);

describe("docs/decisions", () => {
  it("holds decision files, all at the top of the folder", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(entries.filter((name) => name.includes("/")).map((name) => `${FOLDER}/${name}: a decision lives at the top of ${FOLDER}. Fix: move it up`)).toEqual([]);
  });

  it("gives each decision its fields, at most 10 lines, a real date and a link shaped right or to a committed file", () => {
    expect(files.flatMap((name) => decisionProblems(name, readFileSync(join(repo, FOLDER, name), "utf8"), inRepo, today))).toEqual([]);
  });

  it("numbers decisions one after another", () => {
    expect(numberingProblems(files)).toEqual([]);
  });
});

describe("the decision checks catch what they name", () => {
  const good = "# D-0001: A title\n\n- Date: 2026-12-10\n- Choice: c\n- Alternatives: a\n- Reason: r\n- Link: https://github.com/ovis-sh/ovis/pull/1\n";
  const present = new Set(["CONTRIBUTING.md", "../CONTRIBUTING.md", "./CONTRIBUTING.md", "/CONTRIBUTING.md"]);
  const check = (text: string, name = "0001-a-title.md") => decisionProblems(name, text, (path) => present.has(path), "2026-12-11");

  it("passes a well-formed file", () => {
    expect(check(good)).toEqual([]);
    expect(check(good.replace("https://github.com/ovis-sh/ovis/pull/1", "CONTRIBUTING.md"))).toEqual([]);
  });

  it("takes one FlagException after Link, shaped as a tsconfig path, and refuses it anywhere else or shaped otherwise", () => {
    const excepted = `${good}- FlagException: a/tsconfig.json\n`;
    const decide = (text: string) => decisionProblems("0001-a-title.md", text, (path) => path === "a/tsconfig.json" || path === "CONTRIBUTING.md", "2026-12-11");
    expect(decide(excepted)).toEqual([]);
    // a decision stays as it was: one whose tsconfig is gone since still passes, and the guard simply has no exception for it
    expect(decide(excepted.replace("a/tsconfig.json", "gone/tsconfig.json"))).toEqual([]);
    for (const [text, words] of [
      [excepted.replace("a/tsconfig.json", "CONTRIBUTING.md"), "FlagException"],
      [excepted.replace("a/tsconfig.json", "a/tsconfig.json extra"), "FlagException"],
      [`${excepted}- FlagException: a/tsconfig.json\n`, "the fields are"],
      [good.replace("- Link:", "- FlagException: a/tsconfig.json\n- Link:"), "the fields are"],
    ] as const) expect(decide(text).join("\n")).toContain(words);
  });

  it.each([
    ["a bad file name", good, "0001_A.md", "file name"],
    ["a title number that differs from the file", good.replace("D-0001", "D-0002"), undefined, "the title says D-0002"],
    ["a missing title", good.replace("# D-0001: A title\n", ""), undefined, "first line"],
    ["a missing field", good.replace("- Reason: r\n", ""), undefined, "the fields are"],
    ["fields out of order", good.replace("- Choice: c\n- Alternatives: a\n", "- Alternatives: a\n- Choice: c\n"), undefined, "the fields are"],
    ["an empty field", good.replace("- Choice: c", "- Choice: "), undefined, "the fields are"],
    ["a stray line", good.replace("- Link:", "extra\n- Link:"), undefined, "the fields are"],
    ["more than 10 lines", good.replace("\n- Date", "\n\n\n\n\n\n- Date"), undefined, "more than 10"],
    ["an impossible date", good.replace("2026-12-10", "2026-02-30"), undefined, "not a real"],
    ["a future date", good.replace("2026-12-10", "2027-01-01"), undefined, "after today"],
    ["a link to another repository", good.replace("ovis-sh/ovis/pull/1", "someone/else/pull/1"), undefined, "the link"],
    ["a link to a missing file", good.replace("https://github.com/ovis-sh/ovis/pull/1", "docs/nope.md"), undefined, "the link"],
    ["a link out of the repository", good.replace("https://github.com/ovis-sh/ovis/pull/1", "../CONTRIBUTING.md"), undefined, "the link"],
    ["a link through a dot folder", good.replace("https://github.com/ovis-sh/ovis/pull/1", "./CONTRIBUTING.md"), undefined, "the link"],
    ["an absolute link", good.replace("https://github.com/ovis-sh/ovis/pull/1", "/CONTRIBUTING.md"), undefined, "the link"],
    ["a link to a folder or an uncommitted file", good.replace("https://github.com/ovis-sh/ovis/pull/1", "docs"), undefined, "the link"],
  ])("fails %s", (_, text, name, words) => {
    const problems = check(text, name);
    expect(problems.join("\n")).toContain(words);
    expect(problems.join("\n")).toContain("Fix: ");
  });

  it("takes a committed file as a link, and not a folder or an ignored file that only exists in this checkout", () => {
    const linked = (path: string) => decisionProblems("0001-a-title.md", good.replace("https://github.com/ovis-sh/ovis/pull/1", path), inRepo, "2026-12-11");
    for (const path of ["docs", "node_modules/react/package.json"]) expect(existsSync(join(repo, path))).toBe(true);
    expect(linked("bun.lock")).toEqual([]);
    expect(linked("docs").join("\n")).toContain("the link");
    expect(linked("node_modules/react/package.json").join("\n")).toContain("the link");
  });

  it("fails a gap or a repeat in the numbers", () => {
    expect(numberingProblems(["0001-a.md", "0003-c.md"])).toHaveLength(1);
    expect(numberingProblems(["0001-a.md", "0001-b.md"])).toHaveLength(1);
    expect(numberingProblems(["0002-b.md", "0001-a.md"])).toEqual([]);
  });
});
