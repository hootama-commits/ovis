import { expect, test } from "bun:test";
import { fc } from "../../../../packages/protocol/property.test-helpers.ts";
import { storedCwdCondition } from "./codex-rollout-paths.ts";

const folder = fc.string({ unit: fc.constantFrom("a", "Z", "7", "-", "한", "é"), minLength: 1, maxLength: 10 });

test("Codex's stored cwd lookup covers both drive letter cases without changing folder case (#714)", () => {
  fc.assert(fc.property(folder, folder, fc.boolean(), (parent, child, prefixed) => {
    const suffix = `:\\Site-${parent}\\${child}`;
    const lower = `d${suffix}`;
    const upper = `D${suffix}`;
    const windowsPrefix = "\\\\?\\";
    const cwd = prefixed ? windowsPrefix + lower : lower;
    expect([...storedCwdCondition(cwd).params].sort()).toEqual([lower, upper, windowsPrefix + lower, windowsPrefix + upper].sort());
  }));
});
