import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TYPECHECK_PROJECTS } from "./declarations.ts";
import { repo } from "./source-scan.ts";

/**
 * What `bun run typecheck` promises each environment, shown on a copy of the checkout: each planted use of what an
 * environment lacks fails the project of that environment, and every other project still builds.
 */
/** What the typecheck reads: every source and JSON file of the checkout, wherever it sits (the tests reach across every root). */
const COPIED = /\.(?:[cm]?[jt]sx?|json)$/;

type Plant = { what: string; file: string; code: string; fails: string; error: string };

const PLANTS: Plant[] = [
  { what: "a herdr-core client file the server imports uses the DOM", file: "packages/hc/record.ts", code: "export const planted = () => document.title;",
    fails: "packages/hc/tsconfig.bun.json", error: "TS2584" },
  { what: "an account file the browser imports calls Bun", file: "packages/account/service-wire.ts", code: "export const planted = () => Bun.version;",
    fails: "packages/account/tsconfig.web.json", error: "TS2868" },
  { what: "a relay transport file the browser imports calls Bun", file: "packages/mux/relay-offer.ts", code: "export const planted = () => Bun.version;",
    fails: "packages/mux/tsconfig.web.json", error: "TS2868" },
  { what: "a relay transport file the server imports uses the DOM", file: "packages/mux/relay-mux.ts", code: "export const planted = () => document.title;",
    fails: "packages/mux/tsconfig.bun.json", error: "TS2584" },
  { what: "a wire contract file the browser imports calls Bun", file: "packages/protocol/pane-tokens.ts", code: "export const planted = () => Bun.version;",
    fails: "packages/protocol/tsconfig.web.json", error: "TS2868" },
  { what: "a wire contract file the server imports uses the DOM", file: "packages/protocol/runtime-api.ts", code: "export const planted = () => document.title;",
    fails: "packages/protocol/tsconfig.bun.json", error: "TS2584" },
  { what: "a file of a package with its own projects that the browser imports calls Bun", file: "packages/ghostty-wasm/pool.ts", code: "export const planted = () => Bun.version;",
    fails: "packages/ghostty-wasm/tsconfig.web.json", error: "TS2868" },
  { what: "a file of a package with its own projects that the terminal screen imports uses the DOM", file: "packages/ghostty-wasm/rows.ts", code: "export const planted = () => document.title;",
    fails: "packages/ghostty-wasm/tsconfig.bun.json", error: "TS2584" },
  { what: "a Link contract file the browser imports calls Bun", file: "packages/fap-link/link.ts", code: "export const planted = () => Bun.version;",
    fails: "packages/fap-link/tsconfig.web.json", error: "TS2868" },
  { what: "a Link contract file the server imports uses the DOM", file: "packages/fap-link/socket.ts", code: "export const planted = () => document.title;",
    fails: "packages/fap-link/tsconfig.bun.json", error: "TS2584" },
  { what: "a Link contract test sets an optional property to undefined", file: "packages/fap-link/link.test.ts", code: "export const planted: { optional?: string } = { optional: undefined };",
    fails: "packages/fap-link/tsconfig.bun.json", error: "TS2375" },
  { what: "a crypto file the browser imports calls Bun", file: "packages/crypto/relay-pair-sas.ts", code: "export const planted = () => Bun.version;",
    fails: "packages/crypto/tsconfig.web.json", error: "TS2868" },
  { what: "a crypto file the server imports uses the DOM", file: "packages/crypto/relay-server-proof.ts", code: "export const planted = () => document.title;",
    fails: "packages/crypto/tsconfig.bun.json", error: "TS2584" },
  { what: "the telemetry Worker calls Bun", file: "apps/telemetry/worker.ts", code: "export const planted = () => Bun.version;",
    fails: "apps/telemetry/tsconfig.json", error: "TS2868" },
  { what: "the telemetry Worker uses the DOM", file: "apps/telemetry/worker.ts", code: "export const planted = () => document.title;",
    fails: "apps/telemetry/tsconfig.json", error: "TS2584" },
  { what: "the push relay Worker calls Bun", file: "apps/push-relay/worker.ts", code: "export const planted = () => Bun.version;",
    fails: "apps/push-relay/tsconfig.json", error: "TS2868" },
  { what: "the push relay Worker uses the DOM", file: "apps/push-relay/worker.ts", code: "export const planted = () => document.title;",
    fails: "apps/push-relay/tsconfig.json", error: "TS2584" },
  { what: "the relay Worker calls Bun", file: "apps/relay/worker.ts", code: "export const planted = () => Bun.version;",
    fails: "apps/relay/tsconfig.worker.json", error: "TS2868" },
  { what: "the relay Worker uses the DOM", file: "apps/relay/worker.ts", code: "export const planted = () => document.title;",
    fails: "apps/relay/tsconfig.worker.json", error: "TS2584" },
  { what: "the terminal screen sets an optional property to undefined", file: "apps/tui/model/focus.ts", code: "export const planted: { optional?: string } = { optional: undefined };",
    fails: "apps/tui/tsconfig.json", error: "TS2375" },
  { what: "the command line sets an optional property to undefined", file: "apps/cli/plugin-state.ts", code: "export const planted: { optional?: string } = { optional: undefined };",
    fails: "apps/cli/tsconfig.json", error: "TS2375" },
  { what: "the self-hosted relay server uses the DOM", file: "apps/relay/bun.ts", code: "export const planted = () => document.title;",
    fails: "apps/relay/tsconfig.bun.json", error: "TS2584" },
  { what: "server code uses the DOM", file: "apps/host/index.ts", code: "export const planted = () => document.title;",
    fails: "tsconfig.server.json", error: "TS2584" },
  { what: "server code sets an optional property to undefined", file: "apps/host/index.ts", code: "export const planted: { optional?: string } = { optional: undefined };",
    fails: "tsconfig.server.json", error: "TS2375" },
  { what: "browser code calls Bun", file: "apps/web/src/main.tsx", code: "export const planted = () => Bun.version;",
    fails: "apps/web/tsconfig.web.json", error: "TS2868" },
  { what: "browser code imports a package file that needs Node", file: "apps/web/src/main.tsx", code: 'import "../../../packages/protocol/user-home.ts";',
    fails: "apps/web/tsconfig.web.json", error: "TS6307" },
  { what: "browser code sets an optional property to undefined", file: "apps/web/src/main.tsx", code: "export const planted: { optional?: string } = { optional: undefined };",
    fails: "apps/web/tsconfig.web.json", error: "TS2375" },
  { what: "a browser file the terminal screen imports uses the DOM", file: "apps/web/src/lib/status.ts", code: "export const planted = () => document.title;",
    fails: "apps/tui/tsconfig.json", error: "TS2584" },
];

/**
 * Plants in files only the projects typecheck checks with tsc -p once the build is done hold (TYPECHECK_PROJECTS: the
 * root and the tools project, which the build does not list): each is built as typecheck builds, then checked alone.
 */
const CHECKED_PLANTS: readonly Plant[] = [
  { what: "a server test sets an optional property to undefined", file: "apps/host/account/account-devices.test.ts", code: "export const planted: { optional?: string } = { optional: undefined };",
    fails: "tsconfig.json", error: "TS2375" },
  { what: "a repository script sets an optional property to undefined", file: "scripts/browser-page.ts", code: "export const planted: { optional?: string } = { optional: undefined };",
    fails: "tsconfig.tools.json", error: "TS2375" },
];

const LIMIT = 180_000;

// a bare typecheck: the PC row rule is left to `bun run check` (scripts/typecheck.ts), whatever the caller's environment
const { OVIS_PC_ROW_RULE: _rule, ...inherited } = process.env;
const env = { ...inherited, GOGC: "off", GOMEMLIMIT: "4GiB", GOMAXPROCS: "4" };
const run = (cwd: string, args: string[]) => {
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // how the process ended: a process that could not start, or that a signal ended, did not answer, whatever it printed first
  const exit = { error: result.error?.message, signal: result.signal ?? null, status: result.status };
  return { status: result.status, exit, output: `${result.stdout}${result.stderr}` };
};

/**
 * Copies the sources git tracks in the checkout at `from` into `to` and returns them. Only tracked ones: an untracked
 * file can be another test's fixture, made and removed in the checkout while this copy runs (#6401's Fast checks), and
 * a new file joins once it is added.
 */
const copySources = (from: string, to: string): string[] => {
  const tracked = spawnSync("git", ["ls-files", "-z", "--cached"], { cwd: from, encoding: "utf8" }).stdout.split("\0").filter((file) => COPIED.test(file));
  for (const file of tracked) {
    mkdirSync(join(to, dirname(file)), { recursive: true });
    copyFileSync(join(from, file), join(to, file));
  }
  return tracked;
};

/**
 * Runs a test on a copy of the checkout of its own, so no test sees another's plant or build state. The copy holds
 * sources only: no .tsbuild/ or vendor dist/ comes along, so its first build starts from scratch.
 */
const onCopy = (check: (root: string) => void) => () => {
  const root = mkdtempSync(join(tmpdir(), "ovis-typecheck-plants-"));
  try {
    expect(copySources(repo, root).length).toBeGreaterThan(1000);
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

/** The projects tsconfig.build.json lists, as `tsc -b --verbose` names them: a reference to a directory is its tsconfig.json. */
const buildTargets = (root: string): string[] =>
  (JSON.parse(readFileSync(join(root, "tsconfig.build.json"), "utf8")) as { references: { path: string }[] }).references
    .map(({ path }) => path.replace(/^\.\//, "")).map((path) => path.endsWith(".json") ? path : `${path}/tsconfig.json`).sort();

/**
 * Builds every environment's project (tsconfig.build.json) and says how each fared. `tsc -b` goes on past a project
 * with errors; --verbose opens each project's part of the output with its "Building project" line (a project it skips
 * gets none), and --listEmittedFiles closes it with the project's .tsbuildinfo, written once the project is done. An
 * error with a position belongs to the project whose part it is in; one without, or before any project, belongs to
 * none and is reported as such. --force checks every file again (#5950): `tsc -b` hashes a known file only when its
 * time is newer than the project's .tsbuildinfo, so no build state, file times included, can call a planted project
 * up to date.
 */
const buildAll = (root: string) => {
  const { exit, output } = run(root, ["--bun", "tsc", "-b", "tsconfig.build.json", "--force", "--verbose", "--listEmittedFiles", "--emitDeclarationOnly", "--pretty", "false"]);
  const projects = new Map<string, { finished: boolean; errors: string[] }>();
  const unattributed: string[] = [];
  let current: { finished: boolean; errors: string[] } | undefined;
  for (const line of output.split("\n")) {
    const building = /Building project '(.+)'\.\.\.$/.exec(line);
    if (building) projects.set(building[1]!, current = { finished: false, errors: [] });
    else if (current !== undefined && /^TSFILE: .*\.tsbuildinfo$/.test(line)) current.finished = true;
    else if (current !== undefined && /^\S.*\(\d+,\d+\): error TS\d+:/.test(line)) current.errors.push(line);
    else if (/\berror TS\d+:/.test(line)) unattributed.push(line);
  }
  const started = [...projects.keys()].sort();
  const outcome = {
    exit,
    started,
    finished: started.filter((name) => projects.get(name)!.finished),
    failing: started.filter((name) => projects.get(name)!.errors.length > 0),
    unattributed,
  };
  return { outcome, output, errors: (project: string) => projects.get(project)?.errors ?? [] };
};

it("copies only the files git tracks, so a directory another test makes and removes in the checkout meanwhile is never listed", () => {
  const from = mkdtempSync(join(tmpdir(), "ovis-typecheck-source-"));
  const to = mkdtempSync(join(tmpdir(), "ovis-typecheck-copy-"));
  try {
    writeFileSync(join(from, "kept.ts"), "export {};\n");
    mkdirSync(join(from, ".pc-word-stray"));
    writeFileSync(join(from, ".pc-word-stray", "Screen.tsx"), "export {};\n");
    expect(spawnSync("git", ["init", "-q"], { cwd: from }).status).toBe(0);
    expect(spawnSync("git", ["add", "kept.ts"], { cwd: from }).status).toBe(0);
    expect(copySources(from, to)).toEqual(["kept.ts"]);
    expect(readdirSync(to, { recursive: true })).toEqual(["kept.ts"]);
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

describe("bun run typecheck's environments", () => {
  it("pass bun run typecheck on a copy with nothing planted, keeping the vendor's dist/ to declarations", onCopy((root) => {
    const clean = run(root, [join(root, "scripts", "typecheck.ts")]);
    // a bare typecheck leaves the PC row rule to `bun run check` and says so in one line (scripts/typecheck.ts)
    expect([clean.status, clean.output], "bun run typecheck passes on the copy before anything is planted").toEqual([0, "PC-row rule: run by bun run check\n"]);
    const vendorOut = join(root, "packages", "crypto", "vendor", "paseo-e2ee", "dist");
    expect(readdirSync(vendorOut, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !/\.d\.ts(?:\.map)?$|\.tsbuildinfo$/.test(entry.name)).map((entry) => entry.name),
      "the vendor's dist/ holds declarations only: the build cache (scripts/build-cache.ts) is bypassed for anything else").toEqual([]);
  }), LIMIT);

  // what fails in a plant's test is its plant: the same build, with nothing planted, fails no project
  it("build every project from scratch on a copy with nothing planted", onCopy((root) => {
    const clean = buildAll(root);
    const targets = buildTargets(root);
    expect(clean.outcome, clean.output).toEqual({ exit: { error: undefined, signal: null, status: 0 }, started: targets, finished: targets, failing: [], unattributed: [] });
  }), LIMIT);

  for (const plant of PLANTS) {
    it(`fail only ${plant.fails} when ${plant.what}`, onCopy((root) => {
      appendFileSync(join(root, plant.file), `\n${plant.code}\n`);
      const planted = buildAll(root);
      const targets = buildTargets(root);
      // tsc's exit for errors whose output was not skipped (each project's end is the .tsbuildinfo check); every other project still ran to its end without one
      expect(planted.outcome, planted.output).toEqual({ exit: { error: undefined, signal: null, status: 2 }, started: targets, finished: targets, failing: [plant.fails], unattributed: [] });
      expect(planted.errors(plant.fails).some((line) => line.includes(`error ${plant.error}:`)), planted.output).toBe(true);
    }), LIMIT);
  }

  for (const plant of CHECKED_PLANTS) {
    it(`fail only ${plant.fails} of the checked projects when ${plant.what}`, onCopy((root) => {
      appendFileSync(join(root, plant.file), `\n${plant.code}\n`);
      // the build typecheck runs first completes cleanly, so the plant is the only thing that can fail
      const built = buildAll(root);
      const targets = buildTargets(root);
      expect(built.outcome, built.output).toEqual({ exit: { error: undefined, signal: null, status: 0 }, started: targets, finished: targets, failing: [], unattributed: [] });
      // every checked project ran to its end: the planted one exits non-zero (tsc -p --noEmit answers 1 for diagnostics) with
      // the plant's error and nothing else, every other one exits 0 with none (a tsc a signal ended, or that never started, answers neither)
      for (const [project] of TYPECHECK_PROJECTS) {
        const checked = run(root, ["--bun", "tsc", "-p", project, "--noEmit", "--pretty", "false"]);
        const errors = checked.output.split("\n").filter((line) => /\berror TS\d+:/.test(line));
        if (project === plant.fails) {
          expect([checked.exit.error, checked.exit.signal, (checked.exit.status ?? 0) > 0], checked.output).toEqual([undefined, null, true]);
          expect(errors.length > 0 && errors.every((line) => line.startsWith(`${plant.file}(`) && line.includes(`error ${plant.error}:`)), checked.output).toBe(true);
        } else {
          expect([checked.exit, errors], checked.output).toEqual([{ error: undefined, signal: null, status: 0 }, []]);
        }
      }
    }), LIMIT);
  }
});
