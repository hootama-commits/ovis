import { expect, test } from "bun:test";
import { cellPaint, keepsGlyphColor } from "./cellPaint.ts";
import { STYLE_FAINT, STYLE_INVERSE, STYLE_INVISIBLE } from "./vt.ts";

const colors = { foreground: "#ffffff", background: "#000000" };

test("inverse supplies theme defaults and selection takes over the contrast background", () => {
  const run = { fg: null, bg: null, flags: STYLE_INVERSE };
  const style = { minimumContrastRatio: 4.5, theme: { selectionBackground: "#000000" } };
  const unselected = cellPaint(run, false, style, colors);
  expect(unselected.background).toBe("#ffffff");
  expect(unselected.foreground).toBe("#000000");

  const selected = cellPaint(run, true, style, colors);
  expect(selected.background).toBeNull();
  expect(selected.foreground).toBe("#808080");
  expect(selected.fgAdjusted).toBe(true);
  expect(selected.original).toBe("#000000");
});

test("faint text blends with the background unless it is invisible", () => {
  const run = { fg: null, bg: null, flags: STYLE_FAINT };
  const style = { minimumContrastRatio: 1 };
  const faint = cellPaint(run, false, style, colors);
  expect(faint.ink(faint.foreground)).toBe("#808080");
  const invisible = cellPaint({ ...run, flags: STYLE_FAINT | STYLE_INVISIBLE }, false, style, colors);
  expect(invisible.ink(invisible.foreground)).toBe("transparent");
});

test("box drawing and Powerline keep their own colour where ordinary text does not", () => {
  expect(keepsGlyphColor("─")).toBe(true);
  expect(keepsGlyphColor("\ue0b0")).toBe(true);
  expect(keepsGlyphColor("A")).toBe(false);
});
