/**
 * Reads the text in images with OCR (tesseract) and fails on what would name a person's own machine: a home path, a
 * tailnet host or a shell prompt's user@host. The maintainer's own account and machine names are checked privately,
 * outside this repository, so no list of them, hashed or not, is kept here.
 *
 *   bun scripts/image-text-scan.ts --base <ref>   the images this branch adds, changes or renames since it left <ref> (image-text.yml)
 *   bun scripts/image-text-scan.ts --all          every image in the repository
 *   bun scripts/image-text-scan.ts <file ...>     these images
 *
 * It exits 1 on a hit, and prints each hit as the image, the kind of hit and the line of the image's text it is on:
 * never the text it matched, which would repeat the leak in the job's log. Only images in the repository are read: a
 * picture attached to a pull request is not.
 */
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";

export const LEAK_FIXTURE = "scripts/fixtures/image-text-scan/leak.png";

const RULES: { rule: string; patterns: RegExp[] }[] = [
  { rule: "home path", patterns: [/\/home\/[A-Za-z0-9_][A-Za-z0-9_.-]*/, /\/Users\/[A-Za-z0-9_][A-Za-z0-9_.-]*/, /\b[A-Za-z]:\\Users\\[^\\\s]+/i] },
  { rule: "tailnet host", patterns: [/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/i] },
  // user@host:~ or user@host:/ (bash's default), and [user@host dir]$ (Fedora's)
  { rule: "shell prompt", patterns: [/\b[a-z_][a-z0-9_-]*@[a-z0-9][a-z0-9.-]*:[~/]/i, /\[[a-z_][a-z0-9_-]*@[a-z0-9][a-z0-9.-]* [^\]]*\][$#]/i] },
];

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
export const isImage = (path: string): boolean => IMAGE.test(path);

/** A hit's kind and the line of the text it is on, counting non-empty lines from 1; 0 for an image that could not be read. */
export interface Hit { rule: string; line: number }

export function textHits(text: string): Hit[] {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return RULES.flatMap(({ rule, patterns }) =>
    lines.flatMap((line, at) => (patterns.some((pattern) => pattern.test(line)) ? [{ rule, line: at + 1 }] : [])));
}

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

// --no-renames makes a renamed image an added one, so a rename, with an edit or into an image's extension, is read too;
// T keeps an image replaced by a symlink, which scanImages then reports
export function changedImages(base: string, cwd: string): string[] {
  const from = git(cwd, "merge-base", base, "HEAD").trim();
  return git(cwd, "diff", "--name-only", "--no-renames", "--diff-filter=AMT", "-z", from, "HEAD").split("\0").filter(isImage);
}

function ocr(path: string, cwd: string): string | null {
  const result = Bun.spawnSync(["tesseract", path, "stdout"], { cwd, stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 ? result.stdout.toString() : null;
}

/**
 * The hits in each image, by its path under `cwd`. An image tesseract cannot read is a hit too, to be looked at by hand,
 * and so is a path that is a symlink or no regular file: a link is never followed, since it can lead out of the checkout.
 */
export function scanImages(paths: string[], cwd: string): (Hit & { path: string })[] {
  return paths.flatMap((path) => {
    if (!lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isFile()) return [{ path, rule: "not a regular file", line: 0 }];
    const text = ocr(path, cwd);
    return text === null ? [{ path, rule: "unreadable", line: 0 }] : textHits(text).map((hit) => ({ path, ...hit }));
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cwd = process.cwd();
  // the fixture shows fake names on purpose, for the test to find; the other modes skip it
  const paths = args[0] === "--all" ? git(cwd, "ls-files", "-z").split("\0").filter(isImage).filter((path) => path !== LEAK_FIXTURE)
    : args[0] === "--base" && args[1] ? changedImages(args[1], cwd).filter((path) => path !== LEAK_FIXTURE)
    : args.length > 0 && !args.some((arg) => arg.startsWith("--")) ? args
    : null;
  if (paths === null) {
    console.error("usage: bun scripts/image-text-scan.ts --base <ref> | --all | <image ...>");
    process.exitCode = 2;
  } else {
    const hits = scanImages(paths, cwd);
    for (const hit of hits) console.log(`${hit.path}: ${hit.rule}${hit.line > 0 ? ` (line ${hit.line})` : ""}`);
    console.log(`${paths.length} image(s) read, ${hits.length} hit(s)`);
    if (hits.length > 0) process.exitCode = 1;
  }
}
