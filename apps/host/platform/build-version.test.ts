import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtVersion, stampedVersion } from "./build-version.ts";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** a checkout whose package.json names 0.5.16 and whose build stamped `stamped` into dist/build.json */
function checkout(stamped: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-build-version-"));
  made.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.5.16" }));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "build.json"), JSON.stringify({ version: stamped }));
  return dir;
}

it("reads a stamped release version", () => {
  expect(stampedVersion(checkout("0.5.17"))).toBe("0.5.17");
});

it("reads a stamped beta version over the release package.json names", () => {
  const dir = checkout("0.5.17-beta.3");
  expect([stampedVersion(dir), builtVersion(dir)]).toEqual(["0.5.17-beta.3", "0.5.17-beta.3"]);
});

it("takes no malformed stamp and falls back to package.json", () => {
  for (const stamped of ["0.5", "v0.5.17", "0.5.17-rc.1", "0.5.17\n", 517, null]) {
    const dir = checkout(stamped);
    expect([stampedVersion(dir), builtVersion(dir)]).toEqual([null, "0.5.16"]);
  }
});
