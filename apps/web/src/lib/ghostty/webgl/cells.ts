/**
 * The columns a cell of `cells` columns starting at column `x` shows in a grid `cols` wide: all of them inside the grid,
 * the half that fits for a wide cell on the last column (the DOM rows clip it there), none past the edge.
 */
export function shownCells(x: number, cells: number, cols: number): number {
  return Math.max(0, Math.min(cells, cols - x));
}

/**
 * Where a wide glyph's ink goes, in device pixels from its cell's left edge: laid out as the DOM rows lay it out
 * (glyphBox's fit), its fractional advance `natural` widened by `fit` and centred in its two cells (`full` wide), then
 * clipped to the part of them the grid shows (`shown`, less on the last column). `source` and `sourceLeft` are the part
 * of the glyph's atlas slot that box shows, at the glyph's own size.
 */
export function wideGlyph(natural: number, fit: { readonly scale: number; readonly stretch: number }, full: number, shown: number): { left: number; width: number; sourceLeft: number; source: number } {
  const widen = fit.scale * fit.stretch;
  const drawn = natural * widen;
  const start = (full - drawn) / 2;
  const from = Math.max(0, start), to = Math.min(shown, start + drawn);
  const left = Math.round(from), width = Math.max(0, Math.round(to) - left);
  // the source is the clipped box mapped back at the glyph's own size, kept fractional: no edge texel is dropped
  return { left, width, sourceLeft: (from - start) / widen, source: (to - from) / widen };
}

type Span = readonly [number, number] | null;

/**
 * The selection a row draws, as the DOM draws it: the selection's rectangle under the row (`rect`, layers.ts
 * paintSelection), and the cells painted selected over it (`cells`, which give up their backgrounds and get readable
 * ink). The row over the first (`y` -1) shows its strip of the rectangle under cells painted unselected, as the DOM edge
 * row is built (domRows.ts).
 */
export function selectionSpans(y: number, selected: Span): { rect: Span; cells: Span } {
  return { rect: selected, cells: y < 0 ? null : selected };
}
