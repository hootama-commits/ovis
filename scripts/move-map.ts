import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import defaults from "./ratchets/moves.json";

export interface MoveTree {
  readonly moves: ReadonlyMap<string, string>;
  readonly trackedSet: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
  readonly split: ReadonlySet<string>;
  readonly at: (file: string) => string;
  readonly byHand: string[];
  readonly refused: string[];
}

export const MAP = "scripts/ratchets/moves.json";
const ROWS = "scripts/ratchets/package-files.json";
const inside = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);

function rows(value: unknown): Map<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${MAP}: expected a path map`);
  const result = new Map<string, string>();
  for (const [from, to] of Object.entries(value)) {
    for (const path of [from, to]) {
      if (typeof path !== "string" || !path || posix.isAbsolute(path) || path !== posix.normalize(path) || /(?:^|\/)(?:\.{1,2}|\.git)(?:\/|$)|\\|\/$/.test(path))
        throw new Error(`Invalid repository path in move map: ${path}`);
    }
    result.set(from, to);
  }
  return result;
}

/** Classify before selecting: --only mobile must never take desktop's subtree. */
export function moveMap(root: string, selected: readonly string[], tracked: readonly string[]) {
  const data = existsSync(join(root, MAP)) ? JSON.parse(readFileSync(join(root, MAP), "utf8")) : defaults;
  const prefixes = rows(data.prefixes);
  const files = rows(data.files);
  if (existsSync(join(root, ROWS))) {
    const packages: Record<string, unknown> = JSON.parse(readFileSync(join(root, ROWS), "utf8"));
    for (const [folder, members] of Object.entries(packages)) {
      if (!Array.isArray(members)) throw new Error(`${ROWS}: expected a list of files for ${folder}`);
      for (const path of members) {
        if (typeof path !== "string") throw new Error(`${ROWS}: expected a file name`);
        for (const [from, to] of rows({ [path]: posix.join(folder, posix.basename(path)) })) files.set(from, to);
      }
    }
  }
  for (const file of tracked) {
    if (files.has(file)) continue;
    const match = /^(.*?)\.(?:[\w-]+\.)?test\.(tsx?)$/.exec(file);
    if (!match) continue;
    const source = files.get(`${match[1]}.${match[2]}`) ?? files.get(`${match[1]}.${match[2] === "tsx" ? "ts" : "tsx"}`);
    if (source) files.set(file, posix.join(posix.dirname(source), posix.basename(file)));
  }
  const group = (to: string) => to.split("/")[1];
  const groups = new Set([...prefixes.values(), ...files.values()].map(group));
  for (const name of selected) if (name !== "all" && !groups.has(name)) throw new Error(`Unknown move selection: ${name}`);
  const active = (to: string) => selected.includes("all") || selected.includes(group(to) ?? "");
  const ordered = [...prefixes].sort(([a], [b]) => b.length - a.length);
  function destination(path: string, placed = path): string {
    const match = ordered.find(([from]) => inside(placed, from));
    const to = files.get(path) ?? files.get(placed) ?? (match && match[1] + placed.slice(match[0].length));
    return to && active(to) ? to : path;
  }
  return { destination };
}
