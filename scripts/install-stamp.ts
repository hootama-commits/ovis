/**
 * The install stamp. Every `bun install` of this checkout runs package.json's postinstall, which writes into
 * node_modules a SHA-256 of bun.lock and of every patch file (the folders package.json's patchedDependencies name,
 * patches/ always). `bun run check` refuses an install whose stamp is missing or differs: a pull or branch switch
 * that changed the lockfile or a patch leaves node_modules behind, and the checks then fail in ways that do not say so.
 * The refusal judges the checkout check runs on (its working directory), whichever copy of this file it loaded; a
 * folder with no bun.lock has no install of a lockfile to judge (check's own tests run it in such folders).
 *
 * The stamp goes only into node_modules beside this file's checkout, and only when that folder exists. The root
 * manifest is installed only in full checkouts (a developer's, CI's, a source install on a user's PC); the desktop
 * app, the server artifact and the remote bundles are compiled and never install it. A failure to write warns and
 * leaves the install alone.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { refuseHeavyHere } from "./no-heavy-here.ts";

export const INSTALL_FIX = "bun install --frozen-lockfile";
const REPO = join(import.meta.dir, "..");
const stampPath = (root: string): string => join(root, "node_modules", ".cache", "install-stamp");

function filesUnder(root: string, dir: string): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = posix.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(root, path) : [path];
  });
}

export function installHash(root: string): string {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { patchedDependencies?: Record<string, string> };
  const folders = new Set(["patches", ...Object.values(manifest.patchedDependencies ?? {}).map((path) => posix.dirname(path))]);
  const patches = [...new Set([...folders].flatMap((folder) => filesUnder(root, folder)))].sort();
  const hash = createHash("sha256");
  for (const path of ["bun.lock", ...patches]) {
    const bytes = readFileSync(join(root, path));
    hash.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}

export function writeInstallStamp(root: string = REPO): void {
  if (!existsSync(join(root, "node_modules"))) return;
  mkdirSync(dirname(stampPath(root)), { recursive: true });
  writeFileSync(stampPath(root), `${installHash(root)}\n`);
}

/** Why root's node_modules is not the install of its lockfile and patches, in one line, or null. */
export function staleInstall(root: string): string | null {
  if (!existsSync(join(root, "bun.lock"))) return null;
  const fix = `run \`${INSTALL_FIX}\``;
  if (!existsSync(stampPath(root))) return `check: node_modules has no install stamp (installed before the stamp existed, or with --ignore-scripts): ${fix}`;
  try {
    if (readFileSync(stampPath(root), "utf8").trim() === installHash(root)) return null;
  } catch (error) {
    return `check: could not compare node_modules with bun.lock and the patches: ${(error as Error).message}`;
  }
  return `check: node_modules was installed for another bun.lock or patches/: ${fix}`;
}

/** Refuses root's stale install: at check's start, and again once check holds its slot, since the checkout can move while it waits for one. */
export function refuseStaleInstall(root: string, exit: (code: number) => void = process.exit): void {
  const message = staleInstall(root);
  if (message === null) return;
  console.error(message);
  exit(2);
}

/** `bun run check`'s first step, on the checkout it runs on: the no-heavy-here refusal first, then a stale install's. */
export function refuseCheckHere(root: string): void {
  refuseHeavyHere("bun run check");
  refuseStaleInstall(root);
}

// package.json's postinstall: a stamp that cannot be written must not fail the install, so it warns instead
if (import.meta.main) {
  try { writeInstallStamp(); } catch (error) { console.warn(`install-stamp: could not write the install stamp: ${(error as Error).message}`); }
}
