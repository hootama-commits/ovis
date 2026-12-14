import { posix } from "node:path";

/** Project a glob's tracked members, not just its spelling. Only accept a replacement whose union is identical. */
export function movePatterns(tracked: readonly string[], at: (path: string) => string) {
  const after = tracked.map(at);
  const origins = new Map(after.map((path, index) => [path, tracked[index]]));
  const cache = new Map<string, string[] | null>();
  return function project(pattern: string): string[] | null {
    if (cache.has(pattern)) return cache.get(pattern) ?? null;
    const matcher = new Bun.Glob(pattern);
    const before = tracked.filter((file) => matcher.match(file));
    const want = new Set(before.map(at));
    const fixed = pattern.split(/[*?{[]/, 1)[0] ?? "";
    const cut = fixed.lastIndexOf("/") + 1;
    const tail = pattern.slice(cut);
    const dir = fixed.slice(0, cut - 1);
    const candidates = new Set<string>();
    for (const part of /^\{([^{}]+)\}\/(.*)$/.exec(pattern)?.[1]?.split(",") ?? []) {
      const inner = project(part + pattern.slice(pattern.indexOf("}") + 1));
      for (const choice of inner ?? []) candidates.add(choice);
    }
    const primary = dir ? `${at(dir)}/${tail}` : pattern;
    candidates.add(primary);
    if (!before.length) {
      const glob = new Bun.Glob(primary);
      const value = after.some((file) => glob.match(file)) ? null : [primary];
      cache.set(pattern, value);
      return value;
    }
    for (const path of before) {
      const dest = at(path);
      // A converging root (e.g. host now also holds integrations) can make primary too broad.
      // Prefer whole subtrees to pinning every one of their current members.
      if (tail.startsWith("**")) {
        const home = posix.dirname(dest);
        for (let parent = home; parent !== "."; parent = posix.dirname(parent)) candidates.add(`${parent}/${tail}`);
      }
      const suffix = path.slice(cut);
      if (dir && dest.endsWith(`/${suffix}`)) candidates.add(dest.slice(0, -suffix.length) + tail);
      candidates.add(`${posix.dirname(dest)}/${posix.basename(tail)}`);
    }
    // Prefer broad patterns, so new files will still participate. A single stray file may have its own package row.
    const result: string[] = [];
    const missing = new Set(want);
    const safe = [...candidates].flatMap((candidate) => {
      const glob = new Bun.Glob(candidate);
      const matches = after.filter((file) => glob.match(file));
      return matches.length && matches.every((file) => want.has(file)) ? [{ candidate, matches }] : [];
    }).sort((a, b) => b.matches.length - a.matches.length);
    for (const { candidate, matches } of safe) {
      if (!missing.size) break;
      if (!matches.some((file) => missing.has(file))) continue;
      result.push(candidate);
      for (const file of matches) missing.delete(file);
    }
    // A file from an explicit split can share its destination folder with another root's moved
    // files. At that boundary only the file itself is a faithful positive selector. Never do this
    // to cover unrelated resident source. A workspace manifest is metadata: keep it out of the union.
    for (const path of missing) {
      const local = new Bun.Glob(`${posix.dirname(path)}/${posix.basename(tail)}`);
      const others = after.filter((file) => local.match(file) && !want.has(file));
      if (others.length && others.every((file) => origins.get(file) !== file || /^(?:apps|packages)\/[^/]+\/package\.json$/.test(file))) {
        result.push(path);
        missing.delete(path);
      }
    }
    const value = missing.size ? null : result;
    cache.set(pattern, value);
    return value;
  };
}
