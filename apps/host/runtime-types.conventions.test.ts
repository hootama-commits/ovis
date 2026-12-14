import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import ts from "typescript-api";
import { HOME, SOURCE_EXTENSIONS, fail, folders, isTestCode, ofRoles, read, repo, resolveSource } from "../../scripts/source-scan.ts";
import { workspaceImports } from "../../scripts/workspace-imports.ts";

/**
 * The types Ovis hands the browser, the terminal screen and herdr-core are its own (packages/protocol/runtime-api.ts),
 * not legacy herdr's: herdr's, generated from its schema, are in LEGACY_TYPES, which only legacy herdr's folder imports
 * (its compat test holds the two equal). No export of the protocol package resolves to a declaration there, however
 * re-exported, and nothing outside that folder imports the file, test code (scripts/source-scan.ts isTestCode) aside.
 */
const { host, shared, scripts } = HOME;
const LEGACY = `${host}/herdr/legacy/`;
const LEGACY_TYPES = `${LEGACY}herdr-api.generated.ts`;
const GENERATED_NAME = "herdr-api.generated.ts";

/** Every file of the repository, tracked or new and not ignored, as git lists it. */
function repositoryFiles(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`);
  return listed.stdout.toString().split("\0").filter((file) => file !== "" && existsSync(join(repo, file))).sort();
}

/** Each workspace package's folder, by its name (`@ovis/host` -> apps/host), from the manifests among `files`. */
function packageFolders(files: readonly string[]): Map<string, string> {
  return new Map(files.filter((file) => file.endsWith("/package.json")).flatMap((file) => {
    const name: unknown = (JSON.parse(read(file)) as { name?: unknown }).name;
    return typeof name === "string" && name.startsWith("@ovis/") ? [[name, posix.dirname(file)] as const] : [];
  }));
}

/**
 * Each import in `code` of a file named GENERATED_NAME, written relative or as a workspace package's subpath
 * (`@ovis/host/…`): static, dynamic, `require`, `import.meta.resolve`, type-only, `import("…")` types and re-exports.
 */
function generatedImports(file: string, code: string, known: ReadonlySet<string>, packages: ReadonlyMap<string, string>): string[] {
  return workspaceImports(file, ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true), packages)
    .filter((use) => use.target !== undefined && (resolveSource(use.target, known) ?? use.target).endsWith(`/${GENERATED_NAME}`))
    .map((use) => `${file}:${use.line}: ${code.split("\n")[use.line - 1]!.trim().slice(0, 160)}`);
}

/** Each export of `files` (paths from `root`) whose declaration, followed through every re-export, is in a file named GENERATED_NAME. */
function generatedExports(files: readonly string[], root: string = repo): string[] {
  const program = ts.createProgram(files.map((file) => join(root, file)), {
    noEmit: true, allowJs: true, allowImportingTsExtensions: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext, skipLibCheck: true, types: [],
  });
  const checker = program.getTypeChecker();
  return files.flatMap((file) => {
    const source = program.getSourceFile(join(root, file));
    const module = source && checker.getSymbolAtLocation(source);
    if (!module) return [];
    return checker.getExportsOfModule(module).flatMap((symbol) => {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      return (target.declarations ?? []).some((declaration) => declaration.getSourceFile().fileName.endsWith(`/${GENERATED_NAME}`)) ? [`${file}: ${symbol.name}`] : [];
    });
  });
}

describe("runtime types", () => {
  it(`exports no type of the protocol package from ${GENERATED_NAME}`, () => {
    const protocol = ofRoles([shared], `**/*.{${SOURCE_EXTENSIONS.map((extension) => extension.slice(1)).join(",")}}`).filter((file) => file.startsWith(`${shared}/`) && !isTestCode(file));
    fail(generatedExports(protocol),
      `The protocol package exports Ovis's own runtime types (${shared}/runtime-api.ts), never legacy herdr's (${LEGACY_TYPES}): declare the type in runtime-api.ts and add it to ${LEGACY}herdr-api.compat.test.ts, which holds it equal to herdr's.`);
    expect(protocol).toContain(`${shared}/runtime-api.ts`);
  });

  it(`imports ${LEGACY_TYPES} only from ${LEGACY}`, () => {
    const all = repositoryFiles();
    const known = new Set(all.filter((file) => SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension))));
    expect(known.has(LEGACY_TYPES)).toBe(true);
    const packages = packageFolders(all);
    expect(packages.get("@ovis/host")).toBe(host);
    const imports = [...known].filter((file) => !file.startsWith(LEGACY) && !isTestCode(file)).flatMap((file) => generatedImports(file, read(file), known, packages));
    fail(imports,
      `Import the runtime's types from ${shared}/runtime-api.ts (or ${shared}/protocol.ts). Legacy herdr's generated types are for ${LEGACY} alone, so that folder can go as one piece.`);
  });

  it("follows a re-export to the declaration it names", () => {
    const root = mkdtempSync(join(tmpdir(), "runtime-types-"));
    try {
      const files: Record<string, string> = {
        [GENERATED_NAME]: "export interface PaneInfo { pane_id: string }\nexport type AgentStatus = \"idle\" | (string & {});",
        "named.ts": `export type { PaneInfo } from "./${GENERATED_NAME}";`,
        "star.ts": "export * from \"./named.ts\";",
        "imported.ts": `import type { AgentStatus } from "./${GENERATED_NAME}";\nexport type { AgentStatus };`,
        "own.ts": "export interface PaneInfo { pane_id: string }\nexport type Status = string;",
        "bridge.mts": "export type { PaneInfo } from \"./named.ts\";",
      };
      for (const [name, code] of Object.entries(files)) writeFileSync(join(root, name), code);
      expect(generatedExports(["named.ts", "star.ts", "imported.ts", "own.ts", "bridge.mts"], root).sort())
        .toEqual(["bridge.mts: PaneInfo", "imported.ts: AgentStatus", "named.ts: PaneInfo", "star.ts: PaneInfo"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds an import of the generated file however it is written", () => {
    const from = `${folders(scripts)[1]}/x.ts`;
    const known = new Set([LEGACY_TYPES, from]);
    const packages = new Map([["@ovis/host", host]]);
    const relative = posix.relative(posix.dirname(from), LEGACY_TYPES);
    const subpath = `@ovis/host/${LEGACY_TYPES.slice(host.length + 1)}`;
    const found = (code: string) => generatedImports(from, code, known, packages).length;
    expect(found(`import type { PaneInfo } from "${relative}";`)).toBe(1);
    expect(found(`type Pane = import("${subpath}").PaneInfo;`)).toBe(1);
    expect(found(`import type Legacy = require("${subpath}");\nexport type Pane = Legacy.PaneInfo;`)).toBe(1);
    expect(found(`export type { PaneInfo } from "${subpath}";`)).toBe(1);
    expect(found(`const types = await import("${relative}");`)).toBe(1);
    expect(found(`// "${subpath}" was where these came from\nexport type Pane = { pane_id: string };`)).toBe(0);
  });
});
