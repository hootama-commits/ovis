import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MOVE_ANSWER_FILE, markMoveAnswered, moveAnswered, moveTried } from "./move-history.ts";

const dirs: string[] = [];
const folder = (): string => { const dir = mkdtempSync(join(tmpdir(), "move-history-")); dirs.push(dir); return dir; };
afterEach(() => {
  mock.restore();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("no move was ever tried on a folder with no journal of this server's", () => {
  const dir = folder();
  writeFileSync(join(dir, "runtime-move-9999.json"), JSON.stringify({ id: "other", state: "done", ended: [], left: [] }));
  expect(moveTried(dir, 7421)).toBe(false);
});

test("a done move, set aside after the switch back and its terminals closed, still counts as tried", () => {
  const dir = folder();
  writeFileSync(join(dir, "runtime-move-7421.m1.json"), JSON.stringify({ id: "m1", state: "done", ended: [], left: [] }));
  expect(moveTried(dir, 7421)).toBe(true);
});

test("a move rolled back, still in its journal, counts as tried", () => {
  const dir = folder();
  writeFileSync(join(dir, "runtime-move-7421.json"), JSON.stringify({ id: "m2", state: "rolled_back", reason: "agent_busy", ended: [], left: [] }));
  expect(moveTried(dir, 7421)).toBe(true);
});

test("two servers on one state folder: the one holding a stale view marks again without rewriting or erasing the answer", () => {
  const dir = folder();
  const staleView = moveAnswered(dir);
  markMoveAnswered(dir);
  const kept = statSync(join(dir, MOVE_ANSWER_FILE));
  expect(staleView).toBe(false);
  markMoveAnswered(dir);
  expect(moveAnswered(dir)).toBe(true);
  const after = statSync(join(dir, MOVE_ANSWER_FILE));
  expect([after.ino, after.mtimeMs, after.size]).toEqual([kept.ino, kept.mtimeMs, kept.size]);
});

test("a write that fails never removes an answer, and leaves no half-made one where there was none", () => {
  const dir = folder();
  markMoveAnswered(dir);
  const fresh = folder();
  spyOn(fs, "openSync").mockImplementation((() => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); }) as typeof fs.openSync);
  markMoveAnswered(dir);
  expect(moveAnswered(dir)).toBe(true);
  expect(() => markMoveAnswered(fresh)).toThrow("EACCES");
  expect(moveAnswered(fresh)).toBe(false);
  expect(readdirSync(fresh)).toEqual([]);
});
