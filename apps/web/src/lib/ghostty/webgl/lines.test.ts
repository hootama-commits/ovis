import { expect, test } from "bun:test";
import { STYLE_STRIKE, STYLE_UNDERLINE_MASK } from "../vt.ts";
import { cellLines, LINES_PER_CELL } from "./lines.ts";

test("a cell draws its underline and its strike", () => {
  expect(cellLines(STYLE_UNDERLINE_MASK | STYLE_STRIKE, false)).toEqual(["underline", "strike"]);
  expect(cellLines(0, false)).toEqual([]);
});

test("a guessed cell's faint underline takes the place of its own underline, so a cell never needs more than its slot holds", () => {
  expect(cellLines(STYLE_UNDERLINE_MASK | STYLE_STRIKE, true)).toEqual(["predicted", "strike"]);
  expect(cellLines(0, true)).toEqual(["predicted"]);
  for (const flags of [0, STYLE_UNDERLINE_MASK, STYLE_STRIKE, STYLE_UNDERLINE_MASK | STYLE_STRIKE]) {
    for (const predicted of [false, true]) expect(cellLines(flags, predicted).length).toBeLessThanOrEqual(LINES_PER_CELL);
  }
});
