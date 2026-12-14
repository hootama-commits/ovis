import { readFileSync } from "node:fs";
import { join } from "node:path";

/** `value` when it is a release or beta version (1.2.3, 1.2.3-beta.4); null otherwise. */
export const releaseVersion = (value: unknown): string | null => typeof value === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}(-beta\.\d{1,6})?$/.test(value) ? value : null;

/** The version `directory`'s package.json names; null without one. */
export function packageVersion(directory: string): string | null {
  try {
    const version = (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : null;
  } catch { return null; }
}

/** The version vite.config.ts stamped into `directory`'s dist/build.json; null without one. */
export function stampedVersion(directory: string): string | null {
  try {
    return releaseVersion((JSON.parse(readFileSync(join(directory, "dist", "build.json"), "utf8")) as { version?: unknown }).version);
  } catch { return null; }
}

/** The commit vite.config.ts stamped into `directory`'s dist/build.json, when it is one; null otherwise. */
export function stampedRevision(directory: string): string | null {
  try {
    const revision = (JSON.parse(readFileSync(join(directory, "dist", "build.json"), "utf8")) as { revision?: unknown }).revision;
    return typeof revision === "string" && /^[0-9a-f]{40,64}$/.test(revision) ? revision : null;
  } catch { return null; }
}

/**
 * The version a build of `directory` says it is (dist/build.json, vite.config.ts: a beta tag's where package.json still
 * names the release before it), else its package.json's: the version of the page it serves, which Settings shows.
 */
export function builtVersion(directory: string): string | null {
  return stampedVersion(directory) ?? packageVersion(directory);
}
