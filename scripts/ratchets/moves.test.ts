import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { HOME, read } from "../source-scan.ts";
import { claimedTwice, gitIn, raisedAbove, renamesSince } from "./count-moves.ts";
import { DIRECT_CONTEXTS, FIXED_SLEEPS, FIXED_WAITS, type MovedCount, SUPPRESSION_COUNTS, countMoves, writeMoves } from "./moves.ts";

const { host, scripts } = HOME;
const ROOTS = `${scripts}/ratchets/roots.json`;

/** A tree of files by path, each its lines; null takes the path out. */
type Tree = Record<string, string[] | null>;

/**
 * Each move-aware count with two files it reads, the files its scope needs, and its `at`-th item as lines: `value`
 * goes into the counted line, so another value is the same item changed on the way.
 */
const KINDS: { name: string; count: MovedCount; files: [string, string, string, string]; scope: Tree; item: (at: number, value?: number) => string[] }[] = [
  {
    name: "fixed sleeps", count: FIXED_SLEEPS, files: [`${host}/core/a.ts`, `${host}/core/b.ts`, `${host}/core/c.ts`, `${host}/core/d.ts`], scope: { [ROOTS]: [read(ROOTS)] },
    item: (at, value = at) => [`export async function pause${at}(): Promise<void> {`, `  await Bun.sleep(${value + 1}0);`, "}"],
  },
  {
    name: "marked fixed waits", count: FIXED_WAITS, files: [`${host}/core/a.ts`, `${host}/core/b.ts`, `${host}/core/c.ts`, `${host}/core/d.ts`], scope: { [ROOTS]: [read(ROOTS)] },
    item: (at, value = at) => [`export async function settle${at}(): Promise<void> {`, `  // fixed wait: a settle gap herdr needs, ${at}`, `  await Bun.sleep(${value + 1}0);`, "}"],
  },
  {
    name: "direct contexts", count: DIRECT_CONTEXTS, files: [`${scripts}/a-regression.ts`, `${scripts}/b-regression.ts`, `${scripts}/c-regression.ts`, `${scripts}/d-regression.ts`], scope: { [ROOTS]: [read(ROOTS)] },
    item: (at, value = at) => [`export async function open${at}(browser: { newContext(options: object): Promise<unknown> }): Promise<void> {`, `  await browser.newContext({ locale: "en-${value}" });`, "}"],
  },
  {
    name: "suppressions", count: SUPPRESSION_COUNTS, files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
    scope: { "package.json": [JSON.stringify({ scripts: { lint: "oxlint src" } })], ".oxlintrc.json": ["{}"], [ROOTS]: [JSON.stringify({ tools: "tools" })] },
    item: (at, value = at) => [`export const value${at} = ${value} as number; // eslint-disable-line`],
  },
];

/**
 * A repository whose base commit holds `scope`, `start` and `before` as the count's record, and a change on top, made
 * by `moves` (git mv) and `change`, committed, with the record left as the base has it. `body` reads it, and the
 * repository goes once it returns.
 */
function inChanged(count: MovedCount, scope: Tree, { start, before, change, moves = [] }: { start: Tree; before: Record<string, number>; change: Tree; moves?: [string, string][] }, body: (repo: Changed) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ovis-moves-"));
  try {
    body(changed(root, count, scope, { start, before, change, moves }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type Changed = { text: () => string; record: () => Record<string, number>; write: () => string[]; next: (change: Tree) => void; renames: () => ReadonlyMap<string, string>; check: () => { over: string[]; raised: string[]; copied: string[] } };

function changed(root: string, count: MovedCount, scope: Tree, { start, before, change, moves }: { start: Tree; before: Record<string, number>; change: Tree; moves: [string, string][] }): Changed {
  const git = (...args: string[]) => gitIn(root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args);
  const put = (tree: Tree) => {
    for (const [file, lines] of Object.entries(tree)) {
      if (lines === null) {
        rmSync(join(root, file), { force: true });
        continue;
      }
      mkdirSync(join(root, posix.dirname(file)), { recursive: true });
      writeFileSync(join(root, file), `${lines.join("\n")}\n`);
    }
  };
  git("init", "-q", "-b", "work");
  put({ ...scope, ...start, [count.json]: [JSON.stringify(before, null, 2)] });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD").stdout.trim();
  for (const [from, to] of moves) {
    mkdirSync(join(root, posix.dirname(to)), { recursive: true });
    git("mv", from, to);
  }
  const commit = (tree: Tree) => {
    put(tree);
    git("add", "-A");
    git("commit", "-q", "-m", "change");
  };
  commit(change);
  const text = (): string => readFileSync(join(root, count.json), "utf8");
  const record = (): Record<string, number> => JSON.parse(text()) as Record<string, number>;
  return {
    text, record,
    write: () => writeMoves(root, base, [count]),
    /** a further change on top, the record left as the writer wrote it */
    next: commit,
    renames: () => renamesSince(base, root),
    /**
     * What the conventions check refuses: a file above its entry, an entry raised above the base's by more than moved,
     * and, for a count that lets one base entry go to one file only, two entries that take one.
     */
    check: () => {
      const now = record();
      const renames = renamesSince(base, root);
      return {
        over: Object.entries(count.counts(root)).filter(([file, found]) => found > (now[file] ?? 0)).map(([file]) => file),
        raised: raisedAbove(now, before, renames, (files) => countMoves(base, count.moved, before, root)(files, now)),
        copied: count.oneTaker ? claimedTwice(now, before, renames) : [],
      };
    },
  };
}

describe.each(KINDS)("writing the moves of $name", ({ count, files: [a, b, c, d], scope, item }) => {
  const items = (...at: number[]): string[] => at.flatMap((one) => item(one));
  const three = { start: { [a]: items(0, 1, 2) }, before: { [a]: 3 } };

  it("writes a byte-identical move from a file into a new one, and the check then passes; a second run changes nothing", () => {
    inChanged(count, scope, { ...three, change: { [a]: items(0), [b]: items(1, 2) } }, (repo) => {
      expect(repo.write()).toEqual([count.json]);
      expect(repo.record()).toEqual({ [a]: 1, [b]: 2 });
      expect(repo.check()).toEqual({ over: [], raised: [], copied: [] });
      const written = repo.text();
      expect(repo.write()).toEqual([]);
      expect(repo.text()).toBe(written);
    });
  });

  it("writes no entry for a fresh item in a new file, so the check still fails", () => {
    inChanged(count, scope, { ...three, change: { [b]: items(9) } }, (repo) => {
      expect(repo.write()).toEqual([]);
      expect(repo.record()).toEqual({ [a]: 3 });
      expect(repo.check().over).toEqual([b]);
    });
  });

  it("writes nothing for an item whose lines changed on the way, only the old file's fall", () => {
    inChanged(count, scope, { ...three, change: { [a]: items(0, 1), [b]: item(2, 99) } }, (repo) => {
      expect(repo.write()).toEqual([count.json]);
      expect(repo.record()).toEqual({ [a]: 2 });
      expect(repo.check().over).toEqual([b]);
    });
  });

  it("writes from the base each run, so a move it already wrote is not spent again on a copy made later", () => {
    inChanged(count, scope, { start: { [a]: items(0), [d]: items(1) }, before: { [a]: 1, [d]: 1 }, change: { [a]: [], [b]: items(0) } }, (repo) => {
      repo.write();
      expect(repo.record()).toEqual({ [d]: 1, [b]: 1 });
      expect(repo.check()).toEqual({ over: [], raised: [], copied: [] });
      // the moved item copied on to a third file, and another file's own item taken out
      repo.next({ [c]: items(0), [d]: [] });
      repo.write();
      expect(repo.record()).toEqual({ [b]: 1 });
      expect(repo.check()).toEqual({ over: [c], raised: [], copied: [] });
      const written = repo.text();
      expect(repo.write()).toEqual([]);
      expect(repo.text()).toBe(written);
    });
  });

  it("drops the entry an earlier run gave a file that is gone since, its item moved on to another file", () => {
    inChanged(count, scope, { start: { [a]: items(0, 1) }, before: { [a]: 2 }, change: { [a]: items(0), [b]: items(1) } }, (repo) => {
      repo.write();
      expect(repo.record()).toEqual({ [a]: 1, [b]: 1 });
      repo.next({ [b]: null, [c]: items(1) });
      repo.write();
      expect(repo.record()).toEqual({ [a]: 1, [c]: 1 });
      expect(repo.check()).toEqual({ over: [], raised: [], copied: [] });
      const written = repo.text();
      expect(repo.write()).toEqual([]);
      expect(repo.text()).toBe(written);
    });
  });

  it("writes the record again from the base after a move is partly taken back by hand, and the check passes each time", () => {
    inChanged(count, scope, { ...three, change: { [a]: items(0), [b]: items(1, 2) } }, (repo) => {
      repo.write();
      expect(repo.record()).toEqual({ [a]: 1, [b]: 2 });
      expect(repo.check()).toEqual({ over: [], raised: [], copied: [] });
      repo.next({ [a]: items(0, 2), [b]: items(1) });
      repo.write();
      expect(repo.record()).toEqual({ [a]: 2, [b]: 1 });
      expect(repo.check()).toEqual({ over: [], raised: [], copied: [] });
      const written = repo.text();
      expect(repo.write()).toEqual([]);
      expect(repo.text()).toBe(written);
    });
  });

  it("moves a renamed file's entry to its new path", () => {
    inChanged(count, scope, { ...three, moves: [[a, c]], change: {} }, (repo) => {
      expect(repo.write()).toEqual([count.json]);
      expect(repo.record()).toEqual({ [c]: 3 });
      expect(repo.check()).toEqual({ over: [], raised: [], copied: [] });
    });
  });
});

describe("writing the moves of a count whose base entry goes to one file only", () => {
  const [{ count, files: [a, b], scope }] = KINDS.filter(({ count }) => count === SUPPRESSION_COUNTS) as [(typeof KINDS)[number]];
  const plain = Array.from({ length: 8 }, (_, at) => `export const plain${at} = "plain ${at}";`);
  const silenced = (at: number) => `export const value${at} = ${at} as number; // eslint-disable-line`;

  it("refuses to split a file's entry with a copy of it that the file loads, which the check forbids", () => {
    const stub = `import "./${b.slice(b.lastIndexOf("/") + 1)}";`;
    inChanged(count, scope, { start: { [a]: [...plain, silenced(0), silenced(1)] }, before: { [a]: 2 }, change: { [a]: [stub, silenced(0)], [b]: [...plain, silenced(1)] } }, (repo) => {
      expect(repo.renames()).toEqual(new Map([[b, a]]));
      repo.write();
      expect(repo.record()).toEqual({ [a]: 1 });
      expect(repo.check()).toEqual({ over: [b], raised: [], copied: [] });
    });
  });
});
