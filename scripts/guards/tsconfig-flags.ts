// Every project `bun run typecheck` checks has these four compiler flags on, through its own options or its `extends`
// chain. A project still without one is listed in scripts/guards/tsconfig-flags.json: exactOptionalPropertyTypes by
// name until it turns it on, or under exceptions with the one-line reason it stays off for good and the docs/decisions/
// record that decided it (both kept as written), any other flag with the reason it stays off. A tsconfig typecheck does not reach is under notRun, with a reason
// naming the workflow that checks it. The list only shrinks, and only this command writes it: it drops an entry only
// when its file is gone, or typecheck checks the project with the flag on (a notRun tsconfig: typecheck now reaches
// it), never adds one, and refuses (exit 2) while a listed project exists but typecheck does not check it. scripts/guards/tsconfig-flags.test.ts refuses a record that differs from what it
// writes, an unlisted project without a flag, and an exception the base commit did not list.
//
//   bun scripts/guards/tsconfig-flags.ts --write                       rewrites the record from the projects typecheck reaches now
//   bun scripts/guards/tsconfig-flags.ts --except <project> --decision <file> <reason>
//       moves a project listed without exactOptionalPropertyTypes to exceptions with that one-line reason and decision
//       record, then writes
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { repo } from "../source-scan.ts";

export const FLAGS = ["strict", "noUncheckedIndexedAccess", "verbatimModuleSyntax", "exactOptionalPropertyTypes"] as const;
export const RECORD = "scripts/guards/tsconfig-flags.json";
export const WRITE = "bun scripts/guards/tsconfig-flags.ts --write";
export const EXCEPT = "bun scripts/guards/tsconfig-flags.ts --except <project> --decision <docs/decisions/file.md> <reason>";
const DECISIONS = "docs/decisions/";
/** A decision's path as the record keeps it: docs/decisions/NNNN-name.md (docs/decisions/README.md), forward slashes only. */
const DECISION_PATH = /^docs\/decisions\/\d{4}-[a-z0-9-]+\.md$/;

/** A lasting exception: the one-line reason, and the docs/decisions/ record that decided it, which names the project. */
export type Exception = { reason: string; decision: string };

export type FlagRecord = {
  /** The projects still without exactOptionalPropertyTypes. */
  withoutExactOptionalPropertyTypes: string[];
  /** The projects that stay without exactOptionalPropertyTypes for good, each with its reason and decision, kept as written. */
  exceptions: Record<string, Exception>;
  /** The projects still without another of the flags, and why. */
  withoutOtherFlags: Record<string, { flags: string[]; why: string }>;
  /** The tracked tsconfig files `bun run typecheck` does not check, and what does. */
  notRun: Record<string, string>;
};

type Config = { extends?: string | string[]; compilerOptions?: Record<string, unknown>; references?: { path: string }[]; files?: unknown; include?: unknown };

/** A tsconfig as JSONC, refused when it is not one: nothing is read past a config whose shape is not tsc's. */
function readConfig(root: string, file: string): Config {
  const errors: ParseError[] = [];
  const config: unknown = parse(readFileSync(join(root, file), "utf8"), errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) throw new SyntaxError(`${file}: ${errors.map(({ error, offset }) => `${printParseErrorCode(error)} at ${offset}`).join(", ")}`);
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw new SyntaxError(`${file}: not a JSON object`);
  const { extends: parents, compilerOptions, references, ...lists } = config as Record<string, unknown>;
  const isPath = (value: unknown): boolean => typeof value === "string";
  for (const name of ["files", "include", "exclude"]) {
    if (lists[name] !== undefined && !(Array.isArray(lists[name]) && lists[name].every(isPath))) throw new SyntaxError(`${file}: ${name} is not a list of paths`);
  }
  if (parents !== undefined && !isPath(parents) && !(Array.isArray(parents) && parents.every(isPath))) throw new SyntaxError(`${file}: extends is not a path or a list of paths`);
  if (compilerOptions !== undefined && (typeof compilerOptions !== "object" || compilerOptions === null || Array.isArray(compilerOptions))) throw new SyntaxError(`${file}: compilerOptions is not an object`);
  if (references !== undefined && !(Array.isArray(references) && references.every((reference) => isPath((reference as { path?: unknown } | null)?.path)))) throw new SyntaxError(`${file}: references is not a list of { path }`);
  return config as Config;
}

/** The tsconfig files in the Git index under `root`, and with `withNew` the new ones git does not ignore too. */
function trackedConfigs(root: string, withNew: boolean): string[] {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", ...withNew ? ["--others", "--exclude-standard"] : []], { cwd: root, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((file) => /(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/.test(file)).sort();
}

/** The file a reference or an `extends` names: a folder means its tsconfig.json. */
function configAt(from: string, path: string, folderMeansConfig: boolean): string {
  if (!path.startsWith(".")) throw new Error(`${from} extends ${path}: only relative paths are read here`);
  const file = posix.normalize(posix.join(posix.dirname(from), path));
  if (file.endsWith(".json")) return file;
  return folderMeansConfig ? posix.join(file, "tsconfig.json") : `${file}.json`;
}

/** The options `file` checks with, its `extends` chain applied as tsc applies it: the nearer config wins per option. */
function effective(root: string, file: string): { options: Record<string, unknown>; files: unknown; include: unknown } {
  const config = readConfig(root, file);
  const parents = config.extends === undefined ? [] : [config.extends].flat().map((path) => effective(root, configAt(file, path, false)));
  const merged = parents.reduce((base, parent) => ({
    options: { ...base.options, ...parent.options },
    files: parent.files ?? base.files,
    include: parent.include ?? base.include,
  }), { options: {}, files: undefined, include: undefined } as { options: Record<string, unknown>; files: unknown; include: unknown });
  return { options: { ...merged.options, ...config.compilerOptions }, files: config.files ?? merged.files, include: config.include ?? merged.include };
}

/** A solution checks no file of its own (`"files": []`, no include): it only lists the projects it builds. */
export const isSolution = (root: string, file: string): boolean => {
  const { files, include } = effective(root, file);
  return Array.isArray(files) && files.length === 0 && include === undefined;
};

/**
 * Every tsconfig `bun run typecheck` reaches: the very lists it runs, from the checkout's scripts/declarations.ts (the
 * declaration build's `tsc -b` projects and the `tsc -p` ones), then their references, which `tsc -b` builds first. A
 * config it names that is missing or is not a tsconfig fails, so nothing is judged on a walk that lost one.
 */
export function reached(root: string): string[] {
  const { DECLARATION_BUILD, TYPECHECK_PROJECTS } = require(join(root, "scripts", "declarations.ts")) as { DECLARATION_BUILD?: readonly string[]; TYPECHECK_PROJECTS?: readonly (readonly [string, string])[] };
  if (!Array.isArray(DECLARATION_BUILD) || !Array.isArray(TYPECHECK_PROJECTS)) throw new Error(`${root}/scripts/declarations.ts exports no DECLARATION_BUILD and TYPECHECK_PROJECTS: bun run typecheck's projects cannot be read`);
  const queue = [...DECLARATION_BUILD.filter((arg) => arg.endsWith(".json")), ...TYPECHECK_PROJECTS.map(([project]) => project)];
  const seen = new Set<string>();
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { path } of readConfig(root, file).references ?? []) queue.push(configAt(file, path, true));
  }
  return [...seen].sort();
}

/**
 * What typecheck checks in the checkout at `root`: the tsconfigs it reaches, the projects among them with their options,
 * the tracked tsconfigs (new ones included), and those in the Git index alone, as a clean checkout has them.
 */
function checkout(root: string): { run: string[]; options: Map<string, Record<string, unknown>>; tracked: string[]; indexed: string[] } {
  const run = reached(root);
  const options = new Map(run.filter((file) => !isSolution(root, file)).map((project) => [project, effective(root, project).options]));
  return { run, options, tracked: trackedConfigs(root, true), indexed: trackedConfigs(root, false) };
}

const byKey = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0);

/** The listed projects whose file exists but typecheck does not check as a project: the writer cannot tell their flags. */
function unchecked(root: string, record: FlagRecord, options: ReadonlyMap<string, unknown>): string[] {
  const listed = new Set([...record.withoutExactOptionalPropertyTypes, ...Object.keys(record.exceptions), ...Object.keys(record.withoutOtherFlags)]);
  return [...listed].filter((project) => !options.has(project) && existsSync(join(root, project))).sort()
    .map((project) => `${project} is listed in ${RECORD} and exists, but bun run typecheck does not check it as a project: check it from scripts/declarations.ts or tsconfig.build.json, or delete it; the writer drops no entry it cannot see checked.`);
}

/**
 * The record `--write` writes from `record`: each entry that is still true, sorted, and nothing else. A listed project
 * goes only when its file is gone or typecheck checks it with the flag on; one that exists unchecked makes it throw. A
 * notRun tsconfig stays while it is in the Git index, exists, and typecheck does not reach it, so a file left on disk
 * but untracked or ignored writes what a clean checkout writes. Nothing is ever added: a project newly without a flag
 * is offenders' to report.
 */
export function written(root: string, record: FlagRecord): FlagRecord {
  const { run, options, indexed } = checkout(root);
  const refused = unchecked(root, record, options);
  if (refused.length > 0) throw new Error(refused.join("\n"));
  const lacks = (project: string, flag: string): boolean => options.has(project) && options.get(project)![flag] !== true;
  return {
    withoutExactOptionalPropertyTypes: [...new Set(record.withoutExactOptionalPropertyTypes)]
      .filter((project) => lacks(project, "exactOptionalPropertyTypes") && record.exceptions[project] === undefined).sort(),
    exceptions: Object.fromEntries(Object.entries(record.exceptions).sort(byKey).filter(([project]) => lacks(project, "exactOptionalPropertyTypes"))),
    withoutOtherFlags: Object.fromEntries(Object.entries(record.withoutOtherFlags).sort(byKey)
      .map(([project, { flags, why }]) => [project, { flags: [...new Set(flags)].filter((flag) => lacks(project, flag)), why }] as const)
      .filter(([, { flags }]) => flags.length > 0)),
    notRun: Object.fromEntries(Object.entries(record.notRun).sort(byKey).filter(([file]) => indexed.includes(file) && existsSync(join(root, file)) && !run.includes(file))),
  };
}

/** The record as it is written: two-space JSON, each flags list on one line. */
export function recordText(record: FlagRecord): string {
  return `${JSON.stringify(record, null, 2).replace(/"flags": \[[^\]]*\]/g, (flags) => flags.replace(/\s*\n\s*/g, "").replaceAll(",", ", "))}\n`;
}

/** What the writer cannot fix between the projects' flags and the record, one line per change to make. */
export function offenders(root: string, record: FlagRecord): string[] {
  const { run, options, tracked } = checkout(root);
  const out: string[] = [];
  for (const [project, set] of options) {
    const listed = [
      ...(record.withoutExactOptionalPropertyTypes.includes(project) || record.exceptions[project] !== undefined ? ["exactOptionalPropertyTypes"] : []),
      ...(record.withoutOtherFlags[project]?.flags ?? []),
    ];
    for (const flag of FLAGS) {
      if (set[flag] !== true && !listed.includes(flag)) out.push(`${project} lacks ${flag}: turn it on and fix the errors it shows (the record in ${RECORD} takes no new entries).`);
    }
  }
  for (const [project, { reason, decision }] of Object.entries(record.exceptions)) {
    if (!oneLine(reason)) out.push(`${project} is excepted in ${RECORD} without a one-line reason: say in one line why it stays without exactOptionalPropertyTypes.`);
    if (!decides(root, decision, project)) out.push(undecided(project, decision));
  }
  for (const [project, { flags }] of Object.entries(record.withoutOtherFlags)) {
    for (const flag of flags) {
      if (flag === "exactOptionalPropertyTypes" || !FLAGS.includes(flag as (typeof FLAGS)[number])) out.push(`${project} lists ${flag} under withoutOtherFlags in ${RECORD}: list only ${FLAGS.slice(0, 3).join(", ")} there.`);
    }
  }
  for (const file of tracked) {
    if (!run.includes(file) && record.notRun[file] === undefined) out.push(`${file} is a tsconfig bun run typecheck does not reach: check it from scripts/typecheck.ts, or say under notRun in ${RECORD} what checks it.`);
  }
  for (const [file, why] of Object.entries(record.notRun)) {
    if (tracked.includes(file) && !run.includes(file) && !checkedBy(root, file, why)) out.push(`${file} is under notRun in ${RECORD} without the workflow that checks it: name that .github/workflows file in its reason; the workflow must name ${file} or its folder.`);
  }
  return out;
}

/** Whether `why` names a workflow file that exists and names `file` or its folder. */
function checkedBy(root: string, file: string, why: string): boolean {
  const folder = posix.dirname(file);
  return (why.match(/\.github\/workflows\/[\w.-]+\.ya?ml/g) ?? []).some((workflow) => {
    if (!existsSync(join(root, workflow))) return false;
    const text = readFileSync(join(root, workflow), "utf8");
    return text.includes(file) || (folder !== "." && text.includes(folder));
  });
}

/** A reason the record keeps: something said, on one line. */
const oneLine = (reason: string): boolean => typeof reason === "string" && reason.trim() !== "" && !/[\r\n]/.test(reason);

/**
 * Whether `decision` is a file under docs/decisions/ in the checkout whose FlagException field (docs/decisions/README.md)
 * is exactly `project`: the field grants the exception, and a mention anywhere else in the record grants nothing.
 */
function decides(root: string, decision: string, project: string): boolean {
  // the canonical repo path alone, the one the record keeps: nothing that reaches the file another way
  if (typeof decision !== "string" || !DECISION_PATH.test(decision) || posix.normalize(decision) !== decision) return false;
  const path = join(root, decision);
  if (!existsSync(path)) return false;
  const granted = readFileSync(path, "utf8").split("\n").flatMap((line) => /^- FlagException: (\S+)$/.exec(line)?.[1] ?? []);
  return granted.length === 1 && granted[0] === project;
}

const undecided = (project: string, decision: string): string =>
  `${project}'s exception in ${RECORD} names ${decision}, which is not a decision file under ${DECISIONS} whose FlagException field is ${project}: record the decision there with that field (docs/decisions/README.md).`;

/** The record in `text`; one written before exceptions existed has none. */
export const parseRecord = (text: string): FlagRecord => {
  const record = JSON.parse(text) as Omit<FlagRecord, "exceptions"> & { exceptions?: Record<string, Exception> };
  return { ...record, exceptions: record.exceptions ?? {} };
};

/** Everything wrong with the record `text` in the checkout at `root`: offenders, and a record that is not what the writer writes from it. */
export function problems(root: string, text: string): string[] {
  const record = parseRecord(text);
  const out = offenders(root, record);
  const refused = unchecked(root, record, checkout(root).options);
  if (refused.length > 0) return [...out, ...refused];
  if (recordText(written(root, record)) !== text) out.push(`${RECORD} is not what \`${WRITE}\` writes from it: run that and commit the result (it drops the entries that are no longer true and adds none).`);
  return out;
}

/**
 * Rewrites the record in the checkout at `root` as the writer writes it; whether it changed. The new record is written
 * whole to a sibling file under a fresh name and renamed over the old, so a failed write leaves the old bytes.
 */
export function writeRecord(root: string, rename: (from: string, to: string) => void = renameSync, change: (record: FlagRecord) => FlagRecord = (record) => record): boolean {
  const path = join(root, RECORD);
  const text = readFileSync(path, "utf8");
  const next = recordText(written(root, change(parseRecord(text))));
  if (next === text) return false;
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, next, { flag: "wx" });
    rename(temp, path);
  } catch (error) {
    // EEXIST: "wx" found the name taken by something not this call's, which stays; any other failure left this call's own file
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") rmSync(temp, { force: true });
    throw error;
  }
  return true;
}

/**
 * Moves `project` from withoutExactOptionalPropertyTypes to exceptions with `reason`, then writes the record as --write
 * does; whether it changed. Only a project already listed can become an exception, so the record still never grows.
 */
export function exceptProject(root: string, project: string, reason: string, decision: string): boolean {
  if (!oneLine(reason)) throw new Error(`${project} needs a one-line reason to stay without exactOptionalPropertyTypes for good.`);
  return writeRecord(root, renameSync, (record) => {
    if (!record.withoutExactOptionalPropertyTypes.includes(project)) {
      throw new Error(`${project} is not listed under withoutExactOptionalPropertyTypes in ${RECORD}: only a project already without the flag becomes an exception.`);
    }
    if (!decides(root, decision, project)) throw new Error(undecided(project, decision));
    return { ...record, withoutExactOptionalPropertyTypes: record.withoutExactOptionalPropertyTypes.filter((listed) => listed !== project), exceptions: { ...record.exceptions, [project]: { reason, decision } } };
  });
}

if (import.meta.main) {
  const [mode, project, flag, decision, ...words] = process.argv.slice(2);
  const write = mode === "--write" && project === undefined;
  if (!write && !(mode === "--except" && project !== undefined && flag === "--decision" && decision !== undefined && words.length > 0)) {
    console.error(`usage: ${WRITE}\n       ${EXCEPT}`);
    process.exit(2);
  }
  try {
    const changed = write ? writeRecord(repo) : exceptProject(repo, project!, words.join(" "), decision!);
    console.log(changed ? `tsconfig-flags: wrote ${RECORD}` : "tsconfig-flags: no change");
  } catch (error) {
    console.error(`tsconfig-flags: wrote nothing, ${RECORD} is as it was: ${(error as Error).message.replaceAll("\n", " ")}`);
    process.exit(2);
  }
}
