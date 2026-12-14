import { posix } from "node:path";
import { applyEdits, modify, parse, type JSONPath, type ParseError } from "jsonc-parser";
import type { MoveTree } from "./move-map.ts";

/** Unlike source scans, tsconfig globs are relative to the project and do not take brace alternatives. */
export function moveTsconfig(file: string, text: string, { at, trackedSet, byHand }: MoveTree): string {
  const errors: ParseError[] = [];
  const config = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) throw new SyntaxError(`${file}: invalid JSONC tsconfig`);
  const from = posix.dirname(file), to = posix.dirname(at(file));
  const relative = (path: string) => posix.relative(to, path) || ".";
  const pathAt = (path: string) => {
    const absolute = posix.join(from, path);
    const next = relative(at(absolute));
    return path.startsWith("./") && !next.startsWith(".") ? `./${next}` : next;
  };
  function writeValue(location: JSONPath, value: string | string[]) {
    text = applyEdits(text, modify(text, location, value, {}));
  }
  function adjust(path: string, location: JSONPath) {
    const next = pathAt(path);
    if (next !== path) writeValue(location, next);
    return next;
  }
  if (typeof config.extends === "string" && config.extends.startsWith(".")) adjust(config.extends, ["extends"]);
  for (const [i, ref] of (config.references ?? []).entries()) adjust(ref.path, ["references", i, "path"]);
  for (const key of Object.keys(config.compilerOptions?.paths ?? {})) {
    for (const [i, path] of config.compilerOptions.paths[key].entries()) adjust(path, ["compilerOptions", "paths", key, i]);
  }
  function appendPaths(key: string, paths: string[]) {
    if (!paths.length) return;
    if (!config[key]) writeValue([key], paths);
    else for (const path of paths) writeValue([key, -1], path);
    config[key] = [...(config[key] ?? []), ...paths];
  }
  const matches = (pattern: string) => {
    const glob = new Bun.Glob(pattern);
    return (file: string) => file.startsWith(`${pattern}/`) || glob.match(file);
  };
  const includes = (base: string, paths: string[]) => {
    const selectors = paths.map((path) => matches(posix.join(base, path)));
    return (file: string) => selectors.some((select) => select(file));
  };
  const membership = (base: string) => {
    const explicit = new Set<string>((config.files ?? []).map((path: string) => posix.join(base, path)));
    const included = includes(base, config.include ?? (config.files ? [] : ["**/*"]));
    const excluded = includes(base, config.exclude ?? []);
    return (path: string) => explicit.has(path) || (included(path) && !excluded(path));
  };
  const before = membership(from);
  const tracked = [...trackedSet];
  for (const key of ["files", "include", "exclude"]) {
    const paths: string[] | undefined = config[key];
    if (!paths) continue;
    const additional = new Set<string>();
    config[key] = paths.map((path, i) => {
      const next = adjust(path, [key, i]);
      if (key === "files") return next;
      const before = posix.join(from, path), after = posix.join(to, next);
      const old = matches(before), moved = matches(after);
      const missing = tracked.filter((file) => old(file) && !moved(at(file))).map((file) => relative(at(file)));
      for (const path of missing) additional.add(path);
      return next;
    });
    appendPaths(key, [...additional].filter((path) => !config[key].includes(path)));
  }
  // Two old roots can become neighbours under one new include (host now contains integrations).
  // Don't silently start checking the neighbour with the wrong environment's libs.
  const projected = membership(to);
  const extra = tracked.filter((path) => !before(path) && projected(at(path)));
  appendPaths("exclude", extra.map((path) => relative(at(path))));
  const after = membership(to);
  for (const path of tracked) {
    const wasIncluded = before(path), isIncluded = after(at(path));
    if (wasIncluded !== isIncluded) byHand.push(`${at(file)}: ${at(path)} ${isIncluded ? "enters" : "falls out of"} the project's include/exclude membership`);
  }
  return text;
}
