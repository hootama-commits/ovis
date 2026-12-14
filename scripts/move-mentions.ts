import { posix } from "node:path";
import type { MoveTree } from "./move-map.ts";
import { movePatterns } from "./move-pattern.ts";
import { escapePattern as escape } from "./move-source.ts";
import { lineOf } from "./source-scan.ts";

/** Written-out paths are repository-relative only outside a URL, dependency specifier or already resolved source edit. */
export function moveMentions({ at, moves, trackedSet, dirs, split, byHand, refused }: MoveTree) {
  const project = movePatterns([...trackedSet], at);
  const sourceRoots = new Set([...moves.keys()].filter((file) => file.includes("/")).map((path) => path.slice(0, path.indexOf("/"))));
  const rootWords = [...sourceRoots].map(escape).join("|");
  const singleFiles = [...moves.keys()].filter((file) => !file.includes("/")).map(escape).join("|");
  const pathText = new RegExp(`(?<![\\w@$./-])(?<!\\$\\{)((?:\\.\\.?/)*)((${rootWords || "(?!)"})(?:/[\\w.-]+)*/?|(?:${singleFiles || "(?!)"}))(?![\\w-])`, "g");
  const globText = /(?:(?<![\w$])files\s*\(\s*(["'`])([\w{][\w./*,?{}-]*\*[\w./*,?{}-]*)\1\s*\))|(?<=(?:["'`]))([\w{][\w./*,?{}-]*\*[\w./*,?{}-]*)(?=["'`])/g;
  return function mentionsOf(file: string, text: string) {
    let mentions = 0;
    const saved: string[] = [];
    const save = (value: string) => `\uE010${saved.push(value) - 1}\uE011`;
    let next = text.replace(globText, (original, quote, call, literal, offset: number) => {
      const glob: string = call ?? literal;
      if (!glob.split(/[,/{}]/).some((part) => sourceRoots.has(part))) return original;
      const patterns = project(glob);
      if (patterns?.length === 1 && patterns[0] === glob) return save(original);
      if (call && /\.(?:[ \t\r\n]|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*$/.test(text.slice(0, offset))) {
        byHand.push(`${at(file)}:${lineOf(text, offset)}: ${glob} is passed to a qualified files() call; check its glob dialect by hand`);
        return save(original);
      }
      if (!patterns) {
        refused.push(`${file}:${lineOf(text, offset)}: the glob ${glob} has no equivalent over the moved files.`);
        return save(original);
      }
      mentions++;
      if (call) return save(patterns.length === 1 ? `files(${quote}${patterns[0]}${quote})` : `[...new Set([${patterns.map((p) => JSON.stringify(p)).join(", ")}].flatMap((pattern) => files(pattern)))].sort()`);
      if (patterns.length === 1) return save(patterns[0]!);
      const yamlList = /\.ya?ml$/.test(file) && /(^|\n)([ \t]*- )['"]$/.exec(text.slice(0, offset));
      if (yamlList) return save(patterns.join(`${text[offset - 1]}\n${yamlList[2]}${text[offset - 1]}`));
      byHand.push(`${at(file)}:${lineOf(text, offset)}: ${glob} must be split into ${patterns.join(", ")} in its caller's glob dialect`);
      return save(original);
    });
    next = next.replace(pathText, (original, climb: string, path: string, word: string, offset: number) => {
      const base = path.replace(/(?:\/|\.+)$/, "");
      const suffix = path.slice(base.length);
      // Bare names are also commands, JSON keys, package specifiers and user-facing strings.
      const repoContext = file.startsWith(".github/workflows/") && /(?:working-directory:\s*['"]?|hashFiles\(['"]|(?:^|\n)\s*-\s*['"]?)$/.test(next.slice(0, offset));
      if (path === word && !repoContext) return original;
      if (split.has(base) && !repoContext) {
        byHand.push(`${at(file)}:${lineOf(next, offset)}: ${path} spans multiple destinations; choose the subtree(s) intended by this prefix`);
        return original;
      }
      const local = posix.join(posix.dirname(file), climb + base);
      if (!repoContext && local !== base && (trackedSet.has(local) || dirs.has(local))) {
        if (!climb && (trackedSet.has(base) || dirs.has(base))) {
          byHand.push(`${at(file)}:${lineOf(next, offset)}: ${path} exists relative to both the checkout and this file; choose the caller's base`);
          return original;
        }
        const rel = posix.relative(posix.dirname(at(file)), at(local)) || ".";
        const replacement = (climb === "./" && !rel.startsWith(".") ? "./" : "") + rel + (path.endsWith("/") ? "/" : "");
        if (replacement !== original) mentions++;
        return replacement;
      }
      if (!path.includes("/") && path !== word && !repoContext && !climb && !file.endsWith(".md")) {
        byHand.push(`${at(file)}:${lineOf(next, offset)}: bare ${path} can also name a staged asset; not rewritten without a repository base`);
        return original;
      }
      const dest = at(base);
      if (dest === base) return original;
      mentions++;
      return climb + dest + suffix;
    });
    return { mentions, text: next.replace(/\uE010(\d+)\uE011/g, (_, index) => saved[Number(index)]!) };
  };
}
