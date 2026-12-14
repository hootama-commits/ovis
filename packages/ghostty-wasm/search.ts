/**
 * Text and matches in an engine's kept rows, in screen points: the text of a range, the word or line under a point,
 * and the module's search over the screen and the history. The engine hands in its memory, its terminal and its
 * searcher, and guards each call.
 */
import { AT, check, type EngineMemory } from "./memory.ts";
import { UTF8, UTF8_ENC } from "./module.ts";
import { gridRef } from "./rows.ts";
import type { ScreenPoint, ScreenRange } from "./types.ts";

function screenPoint(mem: EngineMemory, terminal: number, ref: number): ScreenPoint {
  const out = mem.scratch + AT.coordinate, coordinate = mem.f.GhosttyPointCoordinate;
  check(mem.x.ghostty_terminal_point_from_grid_ref(terminal, ref, mem.e.GhosttyPointTag.SCREEN, out), "point_from_grid_ref");
  const dv = mem.view();
  return { x: dv.getUint16(out + coordinate.x, true), y: dv.getUint32(out + coordinate.y, true) };
}

function rangeOf(mem: EngineMemory, terminal: number, selection: number): ScreenRange {
  const s = mem.f.GhosttySelection;
  return { start: screenPoint(mem, terminal, selection + s.start), end: screenPoint(mem, terminal, selection + s.end) };
}

/** The text of a range, soft wraps joined and trailing blanks dropped; "" when either end is outside the kept rows. */
export function textOf(mem: EngineMemory, terminal: number, range: ScreenRange): string {
  const x = mem.x, scratch = mem.scratch;
  const selection = scratch + AT.selection, s = mem.f.GhosttySelection;
  if (!gridRef(mem, terminal, range.start, scratch + AT.refStart) || !gridRef(mem, terminal, range.end, scratch + AT.refEnd)) return "";
  const dv = mem.view();
  const refBytes = mem.module.sizes.GhosttyGridRef;
  new Uint8Array(x.memory.buffer).copyWithin(selection + s.start, scratch + AT.refStart, scratch + AT.refStart + refBytes);
  new Uint8Array(x.memory.buffer).copyWithin(selection + s.end, scratch + AT.refEnd, scratch + AT.refEnd + refBytes);
  dv.setUint8(selection + s.rectangle, 0);
  const options = scratch + AT.formatOptions, o = mem.f.GhosttyTerminalSelectionFormatOptions;
  dv.setUint32(options + o.size, mem.module.sizes.GhosttyTerminalSelectionFormatOptions, true);
  dv.setUint32(options + o.emit, mem.e.GhosttyFormatterFormat.PLAIN, true);
  dv.setUint8(options + o.unwrap, 1);
  dv.setUint8(options + o.trim, 1);
  dv.setUint32(options + o.selection, selection, true);
  const outPtr = scratch + AT.outPtr, outLen = scratch + AT.outLen;
  dv.setUint32(outPtr, 0, true);
  dv.setUint32(outLen, 0, true);
  check(x.ghostty_terminal_selection_format_alloc(terminal, 0, options, outPtr, outLen), "selection format");
  const ptr = mem.view().getUint32(outPtr, true), len = mem.view().getUint32(outLen, true);
  const text = UTF8.decode(new Uint8Array(x.memory.buffer, ptr, len));
  x.ghostty_free(0, ptr, len);
  return text;
}

/** the word under a point, as a double click selects it; null on a blank */
export function wordAt(mem: EngineMemory, terminal: number, point: ScreenPoint): ScreenRange | null {
  const options = mem.scratch + AT.selectOptions, o = mem.f.GhosttyTerminalSelectWordOptions;
  if (!gridRef(mem, terminal, point, options + o.ref)) return null;
  const dv = mem.view();
  dv.setUint32(options + o.size, mem.module.sizes.GhosttyTerminalSelectWordOptions, true);
  dv.setUint32(options + o.boundary_codepoints, 0, true);
  dv.setUint32(options + o.boundary_codepoints_len, 0, true);
  const selection = mem.scratch + AT.selection;
  const result = mem.x.ghostty_terminal_select_word(terminal, options, selection);
  if (result === mem.e.GhosttyResult.NO_VALUE) return null;
  check(result, "select_word");
  return rangeOf(mem, terminal, selection);
}

/** the line under a point, as a triple click selects it (a soft-wrapped line whole); null on a blank row */
export function lineAt(mem: EngineMemory, terminal: number, point: ScreenPoint): ScreenRange | null {
  const options = mem.scratch + AT.selectOptions, o = mem.f.GhosttyTerminalSelectLineOptions;
  if (!gridRef(mem, terminal, point, options + o.ref)) return null;
  const dv = mem.view();
  dv.setUint32(options + o.size, mem.module.sizes.GhosttyTerminalSelectLineOptions, true);
  dv.setUint32(options + o.whitespace, 0, true);
  dv.setUint32(options + o.whitespace_len, 0, true);
  dv.setUint8(options + o.semantic_prompt_boundary, 0);
  const selection = mem.scratch + AT.selection;
  const result = mem.x.ghostty_terminal_select_line(terminal, options, selection);
  if (result === mem.e.GhosttyResult.NO_VALUE) return null;
  check(result, "select_line");
  return rangeOf(mem, terminal, selection);
}

/** Every match of `needle` that `searcher` finds, newest first; an empty needle ends the search (GhosttyEngine.search). */
export function search(mem: EngineMemory, terminal: number, searcher: number, needle: string): ScreenRange[] {
  const x = mem.x;
  const option = mem.e.GhosttySearchOption;
  const bytes = UTF8_ENC.encode(needle);
  if (bytes.length === 0) {
    check(x.ghostty_search_set(searcher, option.NEEDLE, 0), "search needle");
    return [];
  }
  const copy = mem.allocate(bytes.length, "a search needle");
  try {
    new Uint8Array(x.memory.buffer, copy, bytes.length).set(bytes);
    const string = mem.scratch + AT.string, str = mem.f.GhosttyString;
    mem.view().setUint32(string + str.ptr, copy, true);
    mem.view().setUint32(string + str.len, bytes.length, true);
    check(x.ghostty_search_set(searcher, option.NEEDLE, string), "search needle");
  } finally {
    x.ghostty_wasm_free(copy, bytes.length);
  }
  check(x.ghostty_search_run(searcher), "search run");
  const buffer = mem.scratch + AT.selectionBuffer, b = mem.f.GhosttySelectionBuffer;
  const matches = mem.e.GhosttySearchData.MATCHES;
  let dv = mem.view();
  dv.setUint32(buffer + b.ptr, 0, true);
  dv.setUint32(buffer + b.cap, 0, true);
  dv.setUint32(buffer + b.len, 0, true);
  const sized = x.ghostty_search_get(searcher, matches, buffer);
  if (sized !== 0 && sized !== mem.e.GhosttyResult.OUT_OF_SPACE) check(sized, "search matches");
  const count = mem.view().getUint32(buffer + b.len, true);
  if (count === 0) return [];
  const stride = mem.module.sizes.GhosttySelection;
  const list = mem.allocate(count * stride, "the search matches");
  try {
    dv = mem.view();
    dv.setUint32(buffer + b.ptr, list, true);
    dv.setUint32(buffer + b.cap, count, true);
    check(x.ghostty_search_get(searcher, matches, buffer), "search matches");
    const found = mem.view().getUint32(buffer + b.len, true);
    return Array.from({ length: found }, (_, index) => rangeOf(mem, terminal, list + index * stride));
  } finally {
    x.ghostty_wasm_free(list, count * stride);
  }
}

/** Selects the next match of `searcher`'s last search toward older or newer rows (GhosttyEngine.searchStep). */
export function searchStep(mem: EngineMemory, terminal: number, searcher: number, toward: "older" | "newer"): ScreenRange | null {
  const x = mem.x;
  const option = mem.e.GhosttySearchOption;
  const result = x.ghostty_search_set(searcher, toward === "older" ? option.SELECT_NEXT : option.SELECT_PREV, 0);
  if (result === mem.e.GhosttyResult.NO_VALUE) return null;
  check(result, "search select");
  const selection = mem.scratch + AT.selection;
  check(x.ghostty_search_get(searcher, mem.e.GhosttySearchData.SELECTED_MATCH, selection), "search selected");
  return rangeOf(mem, terminal, selection);
}
