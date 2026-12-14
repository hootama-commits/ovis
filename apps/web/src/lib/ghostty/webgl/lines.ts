import { STYLE_STRIKE, STYLE_UNDERLINE_MASK } from "../vt.ts";

/** lines one cell may draw in the WebGL2 layer's line pass; its GPU slot holds this many per column */
export const LINES_PER_CELL = 2;

export type CellLine = "underline" | "strike" | "predicted";
const NONE: readonly CellLine[] = Object.freeze([]);

/**
 * The lines a cell draws over its text: its underline and its strike, as the DOM rows' text-decoration does. A guessed
 * cell (typing drawn ahead of its echo) draws the faint underline of PaneTerminal.css's .ghostty-predicted in place of its
 * own underline, so it never needs more lines than its slot holds.
 */
export function cellLines(flags: number, predicted: boolean): readonly CellLine[] {
  // most cells draw no line: they share one empty list, nothing is allocated for them
  if (!predicted && (flags & (STYLE_UNDERLINE_MASK | STYLE_STRIKE)) === 0) return NONE;
  const lines: CellLine[] = [];
  if (predicted) lines.push("predicted");
  else if (flags & STYLE_UNDERLINE_MASK) lines.push("underline");
  if (flags & STYLE_STRIKE) lines.push("strike");
  return lines;
}
