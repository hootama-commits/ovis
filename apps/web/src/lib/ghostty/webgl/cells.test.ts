import { expect, test } from "bun:test";
import { selectionSpans, shownCells, wideGlyph } from "./cells.ts";

const near = (box: ReturnType<typeof wideGlyph>, want: ReturnType<typeof wideGlyph>) => {
  expect([box.left, box.width]).toEqual([want.left, want.width]);
  expect(box.sourceLeft).toBeCloseTo(want.sourceLeft, 6);
  expect(box.source).toBeCloseTo(want.source, 6);
};

test("a wide glyph narrower than its two cells is widened by its fractional advance and centred in them, its whole ink read", () => {
  // 13.4px of ink widened 1.5 times is 20.1px, centred in 28px: from 3.95 to 24.05; all 13.4px of the source are read,
  // so ink in its last, partly covered texel is kept
  near(wideGlyph(13.4, { scale: 1, stretch: 1.5 }, 28, 28), { left: 4, width: 20, sourceLeft: 0, source: 13.4 });
  near(wideGlyph(13.4, { scale: 1, stretch: 1.2 }, 20, 20), { left: 2, width: 16, sourceLeft: 0, source: 13.4 });
  near(wideGlyph(10, { scale: 1.2, stretch: 1.25 }, 28, 28), { left: 7, width: 15, sourceLeft: 0, source: 10 });
});

test("a wide glyph wider than its two cells stays centred, as the DOM row centres it, and is cropped to them on both sides", () => {
  near(wideGlyph(34, { scale: 1, stretch: 1 }, 28, 28), { left: 0, width: 28, sourceLeft: 3, source: 28 });
});

test("a wide glyph on the last column is laid out over its two cells and clipped to the one shown", () => {
  near(wideGlyph(20, { scale: 1, stretch: 1 }, 28, 14), { left: 4, width: 10, sourceLeft: 0, source: 10 });
  near(wideGlyph(34, { scale: 1, stretch: 1 }, 28, 14), { left: 0, width: 14, sourceLeft: 3, source: 14 });
});

test("a cell inside the grid shows all its columns", () => {
  expect(shownCells(0, 1, 80)).toBe(1);
  expect(shownCells(78, 2, 80)).toBe(2);
});

test("a wide cell that starts on the last column shows the half that fits, as the DOM rows clip it", () => {
  expect(shownCells(79, 2, 80)).toBe(1);
});

test("a grid row's selected cells give up their backgrounds over the selection, as the DOM rows paint them", () => {
  expect(selectionSpans(3, [2, 9])).toEqual({ rect: [2, 9], cells: [2, 9] });
  expect(selectionSpans(0, null)).toEqual({ rect: null, cells: null });
});

test("the row over the first shows its strip of the selection under cells painted unselected, as the DOM edge row is", () => {
  expect(selectionSpans(-1, [0, 5])).toEqual({ rect: [0, 5], cells: null });
});

test("a cell past the grid's last column shows nothing", () => {
  expect(shownCells(80, 1, 80)).toBe(0);
  expect(shownCells(81, 2, 80)).toBe(0);
});
