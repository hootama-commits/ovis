import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { lintFolderList } from "../ratchets/measure.ts";

/**
 * `bun run lint` names its folders by hand, and the suppression ratchet reads the same list (scripts/ratchets/measure.ts
 * reads `bun scripts/ratchets/lint.ts <flags> <folders>`, or `oxlint <flags> <folders>`). A workspace left off it is
 * never linted and its disable comments are never counted.
 */
const repo = join(import.meta.dir, "../..");
type Manifest = { workspaces: string[]; scripts: Record<string, string> };

function lintScopeProblems(manifest: Manifest, isFolder: (path: string) => boolean): string[] {
  let folders: string[];
  try {
    folders = lintFolderList(JSON.stringify(manifest));
  } catch (error) {
    return [`${(error as Error).message}. Fix: keep that shape, scripts/ratchets/measure.ts reads it`];
  }
  const covered = (path: string) => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
  return [
    ...folders.filter((folder) => !isFolder(folder)).map((folder) => `the lint script names ${folder}, which is no folder here. Fix: drop it from the lint script`),
    ...[...manifest.workspaces, "scripts"].filter((path) => !covered(path)).map((path) => `${path} is not linted. Fix: add ${path} to the lint script in package.json`),
  ];
}

describe("the lint script", () => {
  it("lints every workspace and scripts/, and names only folders that exist", () => {
    const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as Manifest;
    expect(lintScopeProblems(manifest, (path) => existsSync(join(repo, path)) && statSync(join(repo, path)).isDirectory())).toEqual([]);
  });

  it("fails a workspace left off the list, a folder that is gone, and another command", () => {
    const manifest: Manifest = { workspaces: ["apps/a", "apps/b", "packages/c"], scripts: { lint: "oxlint --deny-warnings apps/a packages scripts gone" } };
    const isFolder = (path: string) => path !== "gone";
    expect(lintScopeProblems(manifest, isFolder)).toEqual([
      "the lint script names gone, which is no folder here. Fix: drop it from the lint script",
      "apps/b is not linted. Fix: add apps/b to the lint script in package.json",
    ]);
    expect(lintScopeProblems({ ...manifest, scripts: { lint: "eslint ." } }, isFolder)[0]).toContain("the lint script is not `bun scripts/ratchets/lint.ts <flags> <folders>`");
    expect(lintScopeProblems({ ...manifest, scripts: { lint: "oxlint apps packages scripts" } }, isFolder)).toEqual([]);
    expect(lintScopeProblems({ ...manifest, scripts: { lint: "bun scripts/ratchets/lint.ts --type-aware apps packages scripts" } }, isFolder)).toEqual([]);
    expect(lintScopeProblems({ ...manifest, scripts: { lint: "bun scripts/ratchets/lint.ts --type-aware apps/a packages scripts" } }, isFolder)).toEqual(["apps/b is not linted. Fix: add apps/b to the lint script in package.json"]);
  });
});
