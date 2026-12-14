/** The terminal screen's drawing helpers: text fitted to a width, boxes, panels, dialogs and buttons, and the shared colours and looks. */
import type { KnownStatus } from "../../../packages/protocol/attention.ts";
import type { PaneView } from "../core/pane.ts";
import type { CoreView } from "../core/world.ts";
import type { WrittenColor } from "../emulator/index.ts";
import type { ColorDepth } from "../host/index.ts";
import type { CopyLook } from "../model/hints.ts";
import type { ModelState } from "../model/reduce.ts";
import { STRINGS } from "../strings.ts";
import type { TuiColorRole, TuiThemeMode } from "../theme.generated.ts";
import type { CopyView } from "./copy.ts";
import { NO_CELLS, type Rect, type Regions, type SplitCells } from "./geometry.ts";
import { hostLayout, type LaidCell } from "./host-layout.ts";
import type { ShownLink } from "./link-view.ts";
import type { Canvas } from "./paint.ts";
import type { PaneSpot } from "./screen.ts";

export type Colors = Readonly<Record<TuiColorRole, WrittenColor>>;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;

const PRINTABLE_ASCII = /^[\u0020-\u007e]*$/;

/**
 * `text` as the host lays it out (host-layout.ts, never Bun.stringWidth). Printable ASCII takes one cell a character on
 * every host, so it skips the engine: a cold first frame lays out hundreds of such labels.
 */
export function measure(text: string): { cells: readonly LaidCell[]; width: number } {
  if (text === "") return { cells: [], width: 0 };
  if (PRINTABLE_ASCII.test(text)) return { cells: [...text].map((char, col): LaidCell => ({ col, text: char, width: 1 })), width: text.length };
  const laid = hostLayout.layout(text.replace(CONTROL, "\ufffd"));
  return { cells: laid.cells, width: laid.end };
}

export const widthOf = (text: string): number => measure(text).width;

/**
 * Prints `text` from `col` in at most `room` columns, each cell at the width the host gives it; a wide cell that would
 * cross the edge is left out whole. With `ellipsis`, a cut text ends in `…`. Answers the column after the last cell.
 */
export function printFit(canvas: Canvas, col: number, row: number, text: string, room: number, style: number, ellipsis = false): number {
  if (room <= 0 || text === "") return col;
  const { cells, width } = measure(text);
  const cut = width > room;
  const limit = cut && ellipsis && room >= 2 ? room - 1 : room;
  let end = 0;
  for (const cell of cells) {
    if (cell.col + cell.width > limit) break;
    canvas.put(col + cell.col, row, cell.text, cell.width, style);
    end = cell.col + cell.width;
  }
  if (cut && ellipsis && room >= 2) {
    canvas.put(col + end, row, STRINGS.tabsCut, 1, style);
    end += 1;
  }
  return col + end;
}

/** `text` ending at the right edge of `rect` (herdr's right-aligned labels); answers its first column. */
export function printRight(canvas: Canvas, rect: Rect, row: number, text: string, style: number): number {
  const width = Math.min(widthOf(text), rect.width);
  const at = rect.x + rect.width - width;
  printFit(canvas, at, row, text, width, style);
  return at;
}

export function fillSpan(canvas: Canvas, col: number, row: number, width: number, style: number): void {
  for (let c = col; c < col + width; c++) canvas.put(c, row, " ", 1, style);
}

/** A frame of light box-drawing lines around `rect`. */
export function box(canvas: Canvas, rect: Rect, style: number): void {
  if (rect.width < 2 || rect.height < 2) return;
  const right = rect.x + rect.width - 1;
  const bottom = rect.y + rect.height - 1;
  for (let col = rect.x; col <= right; col++) {
    canvas.put(col, rect.y, col === rect.x ? "┌" : col === right ? "┐" : "─", 1, style);
    canvas.put(col, bottom, col === rect.x ? "└" : col === right ? "┘" : "─", 1, style);
  }
  for (let row = rect.y + 1; row < bottom; row++) {
    canvas.put(rect.x, row, "│", 1, style);
    canvas.put(right, row, "│", 1, style);
  }
}

/** A dialog's panel: `rect` filled with the panel background and framed in `border`; answers the cells inside. */
export function panel(canvas: Canvas, rect: Rect, border: WrittenColor, colors: Colors): Rect {
  canvas.fill(canvas.style({ fg: colors.text, bg: colors.bgPanel }));
  if (rect.width < 2 || rect.height < 2) return NO_CELLS;
  box(canvas, rect, canvas.style({ fg: border, bg: colors.bgPanel }));
  return { x: rect.x + 1, y: rect.y + 1, width: rect.width - 2, height: rect.height - 2 };
}

/** What a dialog leaves free of the screen: columns at each side, rows above and below. */
export const DIALOG_MARGIN = { cols: 2, rows: 1 } as const;

/** A dialog with less room than this in either direction is not drawn. */
const DIALOG_LEAST = 4;

/** A dialog of the size it asks for, shrunk to keep the screen's margins free and centred; null when too small to draw. */
export function dialogRect(screenWidth: number, screenHeight: number, width: number, height: number): Rect | null {
  const fitted = { width: Math.min(width, screenWidth - 2 * DIALOG_MARGIN.cols), height: Math.min(height, screenHeight - 2 * DIALOG_MARGIN.rows) };
  if (fitted.width < DIALOG_LEAST || fitted.height < DIALOG_LEAST) return null;
  return { x: Math.floor((screenWidth - fitted.width) / 2), y: Math.floor((screenHeight - fitted.height) / 2), ...fitted };
}

/**
 * Buttons side by side, `spacing` columns apart, the group centred in `area` on its row `line` (its last row when
 * `line` is past it); a button that reaches past the area's right edge is cut there.
 */
export function buttonsCentred(area: Rect, widths: readonly number[], spacing: number, line: number): Rect[] {
  const span = widths.reduce((sum, width, at) => sum + width + (at > 0 ? spacing : 0), 0);
  const first = area.x + Math.max(0, Math.floor((area.width - span) / 2));
  const y = area.y + Math.max(0, Math.min(line, area.height - 1));
  const end = area.x + area.width;
  return widths.map((width, at) => {
    const x = first + widths.slice(0, at).reduce((sum, before) => sum + before + spacing, 0);
    return { x, y, width: Math.max(0, Math.min(width, end - x)), height: 1 };
  });
}

/** A button: its cells filled in its look, its label centred among them (from its first cell when wider). */
export function drawButton(canvas: Canvas, rect: Rect, label: string, style: number): void {
  if (rect.width <= 0) return;
  fillSpan(canvas, rect.x, rect.y, rect.width, style);
  const lead = Math.max(0, Math.floor((rect.width - widthOf(label)) / 2));
  printFit(canvas, rect.x + lead, rect.y, label, rect.width - lead, style);
}

/** Each state's glyph and word (the glyph its own, so a state never shows by colour alone) and its colour. */
export const STATE_LOOK: Readonly<Record<KnownStatus, { glyph: string; word: string; role: TuiColorRole }>> = {
  blocked: { glyph: STRINGS.glyphBlocked, word: STRINGS.stateBlocked, role: "statusBlocked" },
  failed: { glyph: STRINGS.glyphBlocked, word: STRINGS.stateFailed, role: "statusBlocked" },
  done: { glyph: STRINGS.glyphDone, word: STRINGS.stateDone, role: "statusDone" },
  working: { glyph: STRINGS.glyphWorking, word: STRINGS.stateWorking, role: "statusWorking" },
  waiting: { glyph: STRINGS.glyphWorking, word: STRINGS.stateWorking, role: "statusWorking" },
  idle: { glyph: STRINGS.glyphIdle, word: STRINGS.stateIdle, role: "statusIdle" },
  unknown: { glyph: STRINGS.glyphUnknown, word: "", role: "textDim" },
};

/** How far a pane's history is scrolled: rows above the bottom, rows of history in all, rows on screen. */
export interface PaneScroll { readonly offset: number; readonly max: number; readonly viewport: number }

export interface ChromeInput {
  copying?: ReturnType<CopyView["draw"]>;
  /** the copy session's selection and search, for the copy mode's hints */
  copyLook?: CopyLook;
  readonly regions: Regions;
  readonly spots: readonly PaneSpot[];
  readonly splits: readonly SplitCells[];
  readonly state: ModelState;
  readonly world: CoreView;
  readonly panes: ReadonlyMap<string, PaneView>;
  /** each shown pane's history, for its scrollbar (none: nothing scrolled) */
  readonly scroll?: ReadonlyMap<string, PaneScroll>;
  readonly link: ShownLink;
  readonly session: string;
  readonly theme?: TuiThemeMode;
  readonly colors?: ColorDepth;
}

/** The first index of a window of `size` items over `count` that keeps `focus` in its middle. */
export function windowStart(count: number, size: number, focus: number): number {
  return count <= size ? 0 : Math.min(Math.max(0, focus - Math.floor(size / 2)), count - size);
}

/** The sidebar's height shared by its two halves: the workspaces take the upper half and the odd row, the agents the rest. */
export function sidebarHalves(height: number): { workspaces: number; agents: number } {
  const workspaces = Math.max(0, Math.ceil(height / 2));
  return { workspaces, agents: Math.max(0, height) - workspaces };
}

/** A single underline in a style's flags (the engine keeps the underline's kind in bits 8 to 10, single being 1). */
export const UNDERLINE = 1 << 8;

/** The narrow header's switch button: the last columns of both its rows. */
export const SWITCH_COLUMNS = 10;
