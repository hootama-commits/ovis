import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repo } from "../source-scan.ts";
import { LintSetupError, gitAt, lint, lintCounts, lintReads, readReport, writeMoves } from "../ratchets/lint.ts";
import { LINT_CORRECTNESS } from "../ratchets/measure.ts";

describe("the project a type-aware lint reads a file in", () => {
  const read = (file: string): string => readFileSync(join(repo, file), "utf8");

  // tsgolint takes a file's project from the nearest tsconfig.json and its references alone (a reference only when
  // composite): a file that config excludes, and that only tsconfig.tools.json checks, is linted in an inferred program
  // without the project's types, together with whatever else that lint run left unmatched, so `node:http`'s Server
  // resolved in a run of every folder and was an error type in a run of apps/host alone.
  it("is tsconfig.json for every file the lint reads under the folders it includes: it excludes none of them", () => {
    const reads = lintReads(read("package.json"), read(".oxlintrc.json"));
    const { exclude = [] } = JSON.parse(read("tsconfig.json")) as { exclude?: string[] };
    expect(exclude.filter((entry) => !entry.includes("*") && reads(entry)), "Check these files with tsconfig.json instead of excluding them: type-aware lint finds no other project for them.").toEqual([]);
  });
});

describe("the declarations a type-aware lint reads", () => {
  const LIMIT = 60_000;
  const options = { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler", allowImportingTsExtensions: true };
  /**
   * A checkout as a fresh clone has it, nothing built: src/ imports lib/, a project tsconfig.build.json builds into
   * .tsbuild/, through tsconfig.json's reference with disableSourceOfProjectReferenceRedirect, as the repository's
   * vendor boundary is. src/use.ts is clean once lib's declarations are there, and holds an error type while they are not.
   * Its scripts/typecheck.ts is the repository's in small: the declaration build, then the sources against it.
   */
  const fresh = (lib: string) => {
    const root = mkdtempSync(join(tmpdir(), "ovis-lint-declarations-"));
    const files = {
      "package.json": JSON.stringify({ scripts: { lint: "bun scripts/ratchets/lint.ts --type-aware src" } }),
      ".oxlintrc.json": JSON.stringify({ plugins: ["typescript"], categories: { correctness: "error" } }),
      [LINT_CORRECTNESS]: "{}",
      "tsconfig.json": JSON.stringify({ compilerOptions: { ...options, noEmit: true, disableSourceOfProjectReferenceRedirect: true }, include: ["src"], references: [{ path: "./lib" }] }),
      "tsconfig.build.json": JSON.stringify({ files: [], references: [{ path: "./lib" }] }),
      "lib/tsconfig.json": JSON.stringify({ compilerOptions: { ...options, composite: true, emitDeclarationOnly: true, rootDir: ".", outDir: "../.tsbuild/lib" }, include: ["*.ts"] }),
      "lib/value.ts": lib,
      "src/use.ts": 'import type { Value } from "../lib/value.ts";\nexport type Either = Value | string;\n',
      "scripts/typecheck.ts": [
        'for (const args of [["-b", "tsconfig.build.json", "--emitDeclarationOnly"], ["-p", "tsconfig.json", "--noEmit"]]) {',
        '  const run = Bun.spawnSync([process.execPath, "--bun", "tsc", ...args], { stdout: "inherit", stderr: "inherit" });',
        "  if (run.exitCode !== 0) process.exit(run.exitCode ?? 1);",
        "}",
        "",
      ].join("\n"),
      ".gitignore": "node_modules\n.tsbuild\n",
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
    return root;
  };
  const inFresh = (check: (root: string) => void, lib = "export type Value = { n: number };\n") => () => {
    const root = fresh(lib);
    try {
      check(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const built = (root: string) => existsSync(join(root, ".tsbuild", "lib", "value.d.ts"));
  /** The message of the LintSetupError `run` throws. */
  const setupError = (run: () => unknown): string => {
    let thrown: unknown;
    try {
      run();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LintSetupError);
    return (thrown as Error).message;
  };
  /** A source the declaration build leaves out that does not typecheck: it imports a module that is not there. */
  const unresolved = 'import type { Gone } from "./gone.ts";\nexport type Missing = Gone | string;\n';

  it("are built before lint judges a checkout that has none, which then passes as it does after typecheck", inFresh((root) => {
    // what oxlint alone reports there: the import is an error type while lib's declarations are missing
    const bare = spawnSync(join(repo, "node_modules", ".bin", "oxlint"), ["--type-aware", "src", "--format", "json"], { cwd: root, encoding: "utf8" });
    expect(readReport({ stdout: bare.stdout, stderr: bare.stderr, exitCode: bare.status, signalCode: bare.signal }).map(({ code, message }) => `${code} ${message}`))
      .toEqual(["typescript(no-redundant-type-constituents) 'Value' is an 'error' type that acts as 'any' and overrides all other types in this union type."]);
    expect(built(root)).toBe(false);
    expect(lint(["--type-aware", "src"], root, () => ({}))).toEqual([]);
    expect(built(root)).toBe(true);
    // built once, a second run finds them there and still passes
    expect(lint(["--type-aware", "src"], root, () => ({}))).toEqual([]);
  }), LIMIT);

  it("that do not build stop lint as a setup error, in one line naming the build, before any type rule is judged", inFresh((root) => {
    const message = setupError(() => lint(["--type-aware", "src"], root, () => ({})));
    expect(message.split("\n")).toHaveLength(1);
    expect(message).toContain("tsc -b tsconfig.build.json --emitDeclarationOnly");
    expect(message).toMatch(/value\.ts\(2,14\): error TS2322:/);
  }, 'export type Value = { n: number };\nexport const broken: number = "text";\n'), LIMIT);

  it("are built before the tighten measure counts, so it never counts an error type", inFresh((root) => {
    expect(built(root)).toBe(false);
    expect(lintCounts("correctness", root)).toEqual({});
    expect(built(root)).toBe(true);
  }), LIMIT);

  describe("and the typecheck a command that writes a record runs first", () => {
    it("refuses the tighten measure, in one line, when a file the declaration build leaves out does not typecheck", inFresh((root) => {
      writeFileSync(join(root, "src", "broken.ts"), unresolved);
      const message = setupError(() => lintCounts("correctness", root));
      expect(message.split("\n")).toHaveLength(1);
      expect(message).toContain("scripts/typecheck.ts");
      expect(message).toMatch(/broken\.ts\(1,\d+\): error TS2307:/);
    }), LIMIT);

    it("refuses --moves when the typecheck fails, and writes no record", inFresh((root) => {
      const git = gitAt(root);
      git("init", "-q");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
      const base = git("rev-parse", "HEAD").stdout.trim();
      writeFileSync(join(root, "src", "broken.ts"), unresolved);
      const message = setupError(() => writeMoves(root, { RATCHET_BASE: base }));
      expect(message).toMatch(/broken\.ts\(1,\d+\): error TS2307:/);
      expect(readFileSync(join(root, LINT_CORRECTNESS), "utf8")).toBe("{}");
    }), LIMIT);
  });
});
