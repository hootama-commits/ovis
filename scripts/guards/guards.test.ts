import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Guard } from "./guard.ts";

// Every scripts/guards/*.guard.ts, found by file: a new guard joins by being there, with no list to edit.
const FILES = readdirSync(import.meta.dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".guard.ts")).map((entry) => entry.name).sort();

const isGuard = (value: unknown): value is Guard<unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const guard = value as Record<string, unknown>;
  return typeof guard["name"] === "string" && typeof guard["fix"] === "string" && ["check", "real", "plant"].every((key) => typeof guard[key] === "function");
};

/** How a guard module breaks the contract of scripts/guards/guard.ts, each line naming the file; empty when it keeps it. */
function contractProblems(file: string, exports: Record<string, unknown>): string[] {
  const guards = Object.values(exports).filter(isGuard);
  if (guards.length === 0) return [`${file} exports no guard: export a Guard (scripts/guards/guard.ts) from it, or move it out of scripts/guards/.`];
  return guards.flatMap((guard) => {
    const named = `${file} (${guard.name})`;
    if (guard.fix.trim() === "") return [`${named} states no fix sentence.`];
    const fix = `Fix: ${guard.fix}`;
    // spread, so that a hole in a sparse result is an undefined entry that fails below instead of one filter() skips
    const realProblems = [...guard.check(guard.real())].map((problem) => `${named} fails on the real tree: ${String(problem)}`);
    const planted: unknown[] = [...guard.check(guard.plant(guard.real()))];
    if (planted.length === 0) return [...realProblems, `${named} passes its planted violation: plant() must break the rule check() holds.`];
    return [...realProblems, ...planted.filter((problem) => typeof problem !== "string" || !problem.includes(fix))
      .map((problem) => `${named} reports ${typeof problem === "string" ? `a problem without "${fix}": ${problem}` : `${String(problem)} for a problem, not a line with "${fix}"`}`)];
  });
}

describe("every scripts/guards/*.guard.ts passes on the real tree and fails on its plant, with its fix", () => {
  test("there is at least one guard file", () => {
    expect(FILES.length).toBeGreaterThan(0);
  });

  for (const file of FILES) {
    test(file, async () => {
      expect(contractProblems(`scripts/guards/${file}`, await import(pathToFileURL(join(import.meta.dir, file)).href))).toEqual([]);
    });
  }
});

describe("the contract check, on modules planted here", () => {
  const FIX = "Remove the negative number.";
  const keeps: Guard<number[]> = {
    name: "no negative numbers",
    fix: FIX,
    real: () => [1, 2],
    plant: (real) => [...real, -1],
    check: (input) => input.filter((n) => n < 0).map((n) => `${n} is negative. Fix: ${FIX}`),
  };
  const problemsOf = (exports: Record<string, unknown>) => contractProblems("scripts/guards/planted.guard.ts", exports);
  const namesTheFile = (problems: string[]) => {
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("scripts/guards/planted.guard.ts");
  };

  test("passes a module whose guard keeps the contract", () => {
    expect(problemsOf({ keeps, other: "not a guard" })).toEqual([]);
  });

  test("fails a module that exports no guard", () => {
    namesTheFile(problemsOf({ notAGuard: { name: "half", fix: FIX } }));
  });

  test("fails a guard whose plant passes", () => {
    namesTheFile(problemsOf({ guard: { ...keeps, plant: (real: number[]) => real } }));
  });

  test("fails a guard whose problem lacks its fix sentence", () => {
    namesTheFile(problemsOf({ guard: { ...keeps, check: (input: number[]) => input.filter((n) => n < 0).map((n) => `${n} is negative.`) } }));
  });

  test("fails a guard whose plant reports a hole or a non-string for a problem", () => {
    const reporting = (problems: unknown[]) => ({ ...keeps, check: (input: number[]) => (input.some((n) => n < 0) ? problems : []) as string[] });
    namesTheFile(problemsOf({ guard: reporting(new Array<string>(1)) }));
    namesTheFile(problemsOf({ guard: reporting([42]) }));
  });

  test("fails a guard with an empty fix sentence", () => {
    namesTheFile(problemsOf({ guard: { ...keeps, fix: " " } }));
  });

  test("fails a guard that fails on the real tree", () => {
    namesTheFile(problemsOf({ guard: { ...keeps, real: () => [-2] } }));
  });
});
