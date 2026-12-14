import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { HOME, fail, folders, importClosure, lineOf, read, relativeImports, repo, roleOf, stripComments, under } from "../../scripts/source-scan.ts";

// The top-level folders by role (scripts/ratchets/roots.json), so a move of one changes roots.json and nothing here.
const { tui, shared, hc, host, web, scripts } = HOME;

// Rules for the terminal screen under tui/. Each failure says what to change; repo-wide rules are
// in scripts/conventions.test.ts.

/** The screen's shipped code: not tests, and not the test tooling under tui/testing/. */
const productCode = (): string[] => under([tui], "**/*.{ts,tsx,mjs,js}").filter((file) => !file.startsWith(`${tui}/testing/`) && !/\.test\.tsx?$/.test(file));

/** Every match of `pattern` in `text` with its comments removed, as `file:line: text`. */
function codeMatches(file: string, text: string, pattern: RegExp): string[] {
  const code = stripComments(text);
  return [...code.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))].map((match) => {
    const line = lineOf(code, match.index);
    return `${file}:${line}: ${code.split("\n")[line - 1]!.trim().slice(0, 160)}`;
  });
}

// The patterns of the rules below, each run on the screen's code and on the files their plants make up.
const STARTS_PROCESS = /\bBun\s*\.\s*(?:spawnSync|spawn|\$)|["'](?:node:)?child_process["']/;
const PROCESS_IO = /\bprocess\s*\.\s*(?:stdin|stdout|env|argv)\b/;
const CLOCK = /\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\b|\bDate\s*\.\s*now\b|\bnew\s+Date\b|\bperformance\s*\.\s*now\b|\bBun\s*\.\s*(?:sleep|sleepSync|nanoseconds)\b/;
const SERVER_CALL = /\bfetch\s*\(|\/api\//;
// spelled in pieces so that this file does not hold the old name the repo-wide scan looks for
const SETTINGS = new RegExp(`\\b(?:${["OVIS_TOKEN", "OVIS_URL", ["HERDR", "WEB", "TOKEN"].join("_")].join("|")})\\b`);
/** Each import of the test tooling under tui/testing/ in `code`, as `file:line: specifier`. */
const testingImports = (file: string, code: string): string[] => relativeImports(file, code)
  .filter(({ target }) => target.startsWith(`${tui}/testing/`)).map(({ line, specifier }) => `${file}:${line}: ${specifier}`);
/** The one route the screen may call on the Ovis server, as ovis-server.ts writes it. */
const WORKTREE_ROUTE = "/api/worktree/${route}-checked";
const strayRoutes = (door: string, code: string): string[] =>
  [...code.matchAll(/\/api\/[^`"'\s)]*/g)].map((match) => match[0]).filter((route) => route !== WORKTREE_ROUTE).map((route) => `${door}: ${route}`);
/** The DOM libraries a tsconfig's "lib" names. */
const domLibs = (lib: readonly string[]): string[] => lib.filter((entry) => entry.toLowerCase().startsWith("dom"));

describe(`import closure of ${tui}/main.ts`, () => {
  // The screen starts small and holds none of the server's module state: what it runs is tui/,
  // shared/ and the files packages/hc and packages/protocol take from server/ (scripts/ratchets/package-files.json),
  // which carry no server state of their own.
  const rows = JSON.parse(read(`${scripts}/ratchets/package-files.json`)) as Record<string, string[]>;
  // the rows of the hc and shared packages
  const PACKAGES = [...folders(hc), ...folders(shared)].filter((folder) => folder in rows);
  const OUTSIDE_ALLOWED = new Set([...PACKAGES.flatMap((folder) => rows[folder]!), "package.json"]);
  const allowed = (path: string) => [tui, shared].includes(roleOf(path) ?? "") || OUTSIDE_ALLOWED.has(path);
  const closure = (entry: string, source: (path: string) => string | undefined) => importClosure(entry, source, allowed);

  it(`stays inside ${tui}/, ${shared}/ and the files ${PACKAGES.join(" and ")} take from the server`, () => {
    const { reached, offenders } = closure(`${tui}/main.ts`, (path) => existsSync(join(repo, path)) ? read(path) : undefined);
    expect(reached).toContain("package.json");
    fail(offenders, `${tui}/main.ts reaches these files outside ${tui}/, ${shared}/ and the ${PACKAGES.join(" and ")} rows of ${scripts}/ratchets/package-files.json: move what the screen needs into ${shared}/ or an hc file that carries no server state, and import it from there. Add a row only for a file that carries no server state (${scripts}/workspace-dag.test.ts then holds what it may import).`);
  });

  it("refuses a reachable import that TypeScript cannot parse", () => {
    const graph: Record<string, string> = {
      [`${tui}/main.ts`]: 'import "./invalid.mjs";',
      [`${tui}/invalid.mjs`]: "import {",
    };
    expect(() => closure(`${tui}/main.ts`, (path) => graph[path])).toThrow(new RegExp(`^${tui}/invalid\\.mjs:\\d+: `));
  });

  it("follows listed server files and reports what they reach, type imports included", () => {
    // an hc file the packages' rows list, at whatever path the rows give it (a move rewrites the rows), and files of the other roles' folders
    const snapshot = PACKAGES.flatMap((folder) => rows[folder]!).find((path) => posix.basename(path) === "snapshot.ts")!;
    expect(snapshot, `the ${PACKAGES.join(" and ")} rows of ${scripts}/ratchets/package-files.json list snapshot.ts`).toBeDefined();
    const core = posix.dirname(snapshot);
    const [main, a, x, unwritten, status, info] = [`${tui}/main.ts`, `${tui}/model/a.ts`, `${shared}/x.ts`, `${host}/herdr-core/not-written-yet.ts`, `${web}/lib/status.ts`, `${core}/worktree-info.ts`];
    const to = (from: string, target: string) => posix.relative(posix.dirname(from), target);
    const graph: Record<string, string> = {
      [main]: `import { a } from "./model/a.ts";\nimport { version } from "${to(main, "package.json")}";`,
      [a]: `export * from "${to(a, x)}";\nimport "${to(a, unwritten)}";`,
      [x]: `import { snapshot } from "${to(x, snapshot)}";\nimport { ops } from "${to(x, `${core}/layout-ops.ts`)}";`,
      [snapshot]: "import { w } from \"./worktrees.ts\";\nimport { info } from \"./worktree-info.ts\";\n// import \"../herdr/commented.ts\";\nimport { call } from \"../herdr/client.ts\";\nimport type { JobProcess } from \"../foreground-job.ts\";",
      [`${core}/worktrees.ts`]: "",
      [info]: `import "${to(info, status)}";`,
    };
    const { reached, offenders } = closure(main, (path) => graph[path]);
    expect(reached).toEqual(expect.arrayContaining([info, `${core}/layout-ops.ts`]));
    expect(offenders).toEqual([
      `${a}:2: ${to(a, unwritten)} (${unwritten})`,
      `${snapshot}:4: ../herdr/client.ts (${posix.dirname(core)}/herdr/client.ts)`,
      `${snapshot}:5: ../foreground-job.ts (${posix.dirname(core)}/foreground-job.ts)`,
      `${info}:1: ${to(info, status)} (${status})`,
    ]);
  });
});

describe("the screen's product code", () => {
  type Source = (file: string) => string;
  const door = `${tui}/core/ovis-server.ts`;
  // Each rule's whole decision over the files it is given: the real check passes the screen's code, a plant made-up files.
  const startsOrTests = (files: readonly string[], source: Source): string[] =>
    files.flatMap((file) => [...codeMatches(file, source(file), STARTS_PROCESS), ...testingImports(file, source(file))]);
  const processIoOutside = (files: readonly string[], source: Source): string[] =>
    files.filter((file) => file !== `${tui}/main.ts` && !file.startsWith(`${tui}/host/`)).flatMap((file) => codeMatches(file, source(file), PROCESS_IO));
  // their waits are deadlines on the caller's clock, named in tui/model/deadlines.ts; the loop owns the one timer
  const clockInPure = (files: readonly string[], source: Source): string[] =>
    files.filter((file) => file.startsWith(`${tui}/input/`) || file.startsWith(`${tui}/model/`)).flatMap((file) => codeMatches(file, source(file), CLOCK));
  const serverCallsOutside = (files: readonly string[], source: Source): string[] =>
    files.flatMap((file) => file === door ? strayRoutes(door, source(door)) : codeMatches(file, source(file), SERVER_CALL));
  const namesSettings = (files: readonly string[], source: Source): string[] => files.flatMap((file) => codeMatches(file, source(file), SETTINGS));

  it(`starts no process and never imports ${tui}/testing/`, () => {
    fail(startsOrTests(productCode(), read),
      `The screen starts no process (no Bun.spawn, Bun.spawnSync, Bun.$ or node:child_process) and never imports ${tui}/testing/: the launcher starts the core, and only test files and the tooling under ${tui}/testing/ start processes.`);
  });

  it(`touches the terminal, environment and arguments only in ${tui}/main.ts and ${tui}/host/`, () => {
    fail(processIoOutside(productCode(), read),
      `Only ${tui}/main.ts and ${tui}/host/ read process.stdin, process.stdout, process.env or process.argv: pass what this code needs in as a value or through the host's interface.`);
  });

  it(`reads no clock and arms no timer in ${tui}/input/ and ${tui}/model/`, () => {
    fail(clockInPure(productCode(), read),
      `${tui}/input/ and ${tui}/model/ read no clock and arm no timer: take the time as an argument from the caller, and name every wait or limit in ${tui}/model/deadlines.ts.`);
  });

  it(`reaches the Ovis server only through ${tui}/core/ovis-server.ts, and only its worktree routes`, () => {
    // herdr's New worktree and Delete worktree checkout... run git, which only the Ovis server does: that one
    // file may call it, on the two checked worktree routes and nothing else
    const doorCode = read(door);
    fail(serverCallsOutside(productCode(), (file) => file === door ? doorCode : read(file)),
      `The screen talks to herdr-core, and to the Ovis server only in ${tui}/core/ovis-server.ts for the checked worktree calls.`);
    expect([...doorCode.matchAll(/\/api\/[^`"'\s)]*/g)].map((match) => match[0])).toEqual([WORKTREE_ROUTE]);
  });

  it("never names the Ovis server's settings", () => {
    fail(namesSettings(productCode(), read),
      `The screen holds no Ovis server token or address: remove these settings from ${tui}/. It reaches herdr-core through its own socket and needs neither.`);
  });

  describe("on files planted here", () => {
    const [model, host, main] = [`${tui}/model/planted.ts`, `${tui}/host/planted.ts`, `${tui}/main.ts`];
    const filesOf = (offenders: readonly string[]): string[] => [...new Set(offenders.map((offender) => offender.slice(0, offender.indexOf(":"))))];

    it("refuse a process start and an import of the test tooling", () => {
      const sources: Record<string, string> = { [model]: "const child = Bun.spawn([\"hc\"]);\nimport { exec } from \"node:child_process\";", [host]: "import { fakeCore } from \"../testing/core.ts\";" };
      expect(startsOrTests(Object.keys(sources), (file) => sources[file]!)).toEqual([`${model}:1: const child = Bun.spawn(["hc"]);`, `${model}:2: import { exec } from "node:child_process";`, `${host}:1: ../testing/core.ts`]);
    });

    it("refuse a read of the terminal, the environment or the arguments outside main.ts and host/", () => {
      expect(filesOf(processIoOutside([main, host, model], () => "const columns = process.stdout.columns;\nconst home = process.env.HOME;"))).toEqual([model]);
    });

    it("refuse a timer and a clock read in model/ and input/ only", () => {
      expect(clockInPure([model, host], () => "setTimeout(tick, 10);\nconst at = Date.now();")).toHaveLength(2);
      expect(filesOf(clockInPure([model, host], () => "setTimeout(tick, 10);"))).toEqual([model]);
    });

    it("refuse a call of the Ovis server outside its door, and a route the door may not call", () => {
      const sources: Record<string, string> = { [model]: "await fetch(base + \"/api/panes\");", [door]: `const url = "${WORKTREE_ROUTE}";\nconst other = "/api/panes";` };
      expect(serverCallsOutside(Object.keys(sources), (file) => sources[file]!)).toEqual([`${model}:1: await fetch(base + "/api/panes");`, `${model}:1: await fetch(base + "/api/panes");`, `${door}: /api/panes`]);
    });

    it("refuse a setting of the Ovis server", () => {
      expect(filesOf(namesSettings([model, host], (file) => file === model ? "const token = env.OVIS_TOKEN;" : "const token = env.HERDR_CORE;"))).toEqual([model]);
    });
  });
});

describe(`the ${tui}/ type-check project`, () => {
  it("has no DOM library", () => {
    // read as plain JSON, so a comment in a tsconfig fails here instead of hiding an entry
    const config = (path: string) => JSON.parse(read(path)) as { extends?: string; compilerOptions?: { lib?: string[] } };
    let path = `${tui}/tsconfig.json`;
    let lib = config(path).compilerOptions?.lib;
    for (let base = config(path).extends; lib === undefined && base !== undefined; base = config(path).extends) {
      path = posix.normalize(posix.join(posix.dirname(path), base));
      lib = config(path).compilerOptions?.lib;
    }
    expect(lib).toBeDefined();
    fail(domLibs(lib ?? []).map((entry) => `${path}: lib ${entry}`),
      `${tui}/tsconfig.json sets its own "lib" without DOM: the screen runs in a terminal, so a DOM type in its closure is a mistake to fix in that code, not a library to add.`);
  });
});

describe("the type-check project's rule, on a lib planted here", () => {
  it("refuses a DOM library", () => {
    expect(domLibs(["ES2022", "DOM.Iterable"])).toEqual(["DOM.Iterable"]);
  });
});
