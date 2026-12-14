/**
 * Reading an engine's rows out of its module. A frame's rows come from the render state: raw cells are read a row at
 * a time and decoded with the bit layout the module reports in ghostty_type_json(), so a row costs one wasm call plus a
 * few per style change. A kept row (rowText, rowCells) is read through a grid reference moved along it. The engine
 * hands in its memory and the handles and caches it owns.
 */
import { AT, check, type EngineMemory } from "./memory.ts";
import { UTF8, type Bits } from "./module.ts";
import type { EngineCell, EngineRowText, GhosttyRun, GhosttyRunCell, ScreenPoint, WrittenColor } from "./types.ts";

/** a frame's styles by style id within one row, kept by the engine so a frame allocates no map */
export type RowStyles = Map<number, { fg: string | WrittenColor | null; bg: string | WrittenColor | null; flags: number }>;

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export const hex = (r: number, g: number, b: number): string => `#${HEX_BYTE[r]!}${HEX_BYTE[g]!}${HEX_BYTE[b]!}`;

/** a field of a 64-bit cell read as two 32-bit halves; a field may straddle them (style_id does) */
function bitField(lo: number, hi: number, b: Bits): number {
  const mask = b.width >= 32 ? 0xffffffff : (1 << b.width) - 1;
  if (b.lsb >= 32) return (hi >>> (b.lsb - 32)) & mask;
  if (b.lsb + b.width <= 32) return (lo >>> b.lsb) & mask;
  return ((lo >>> b.lsb) | (hi << (32 - b.lsb))) & mask;
}

/** WebAssembly linear memory is little-endian; only use Uint32Array word reads on little-endian hosts. */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Pre-allocated immutable narrow ASCII cells for drawRows (avoids thousands of allocations per frame). */
const ASCII_RUN_CELLS: readonly GhosttyRunCell[] = Array.from({ length: 128 }, (_, cp) =>
  Object.freeze({ text: cp === 0 ? " " : String.fromCharCode(cp), wide: false }),
);

/** a blank cell in the default style, shared: rowCells hands out many */
const BLANK_CELL: EngineCell = Object.freeze({ text: "", width: 1, flags: 0, fg: null, bg: null });
const ASCII_ENGINE_CELLS: readonly EngineCell[] = Array.from({ length: 128 }, (_, cp) =>
  cp === 0 ? BLANK_CELL : Object.freeze({ text: String.fromCharCode(cp), width: 1 as const, flags: 0, fg: null, bg: null }),
);

/**
 * Hands `draw` each row of the render state `state` the engine updated (every row, or only the dirty ones), as runs of
 * cells that share a style, then marks the state clean; `firstRowOnly` stops after row 0 and leaves the state dirty.
 */
export function drawRows(
  mem: EngineMemory, state: number, iterator: number, cells: number, styleCache: RowStyles,
  draw: (y: number, runs: GhosttyRun<string | WrittenColor>[]) => void, all: boolean, written: boolean, firstRowOnly: boolean,
): void {
  const x = mem.x, scratch = mem.scratch;
  const rs = mem.e.GhosttyRenderStateData, rowData = mem.e.GhosttyRenderStateRowData, cellsData = mem.e.GhosttyRenderStateRowCellsData;
  const wides = mem.e.GhosttyCellWide, tags = mem.e.GhosttyCellContentTag;
  const iterSlot = scratch + AT.frameIterator;
  const cellsSlot = scratch + AT.frameCells;
  const outY = scratch + AT.frameY;
  const viewOut = scratch + AT.frameView;
  const colorOut = scratch + AT.frameColor;
  const styleOut = scratch + AT.frameStyle;
  const flagsOffset = mem.f.GhosttyStyle.flags;
  const fgOffset = mem.f.GhosttyStyle.fg_color;
  const bgOffset = mem.f.GhosttyStyle.bg_color;
  const ptrOffset = viewOut + mem.f.GhosttyCellsView.ptr;
  const lenOffset = viewOut + mem.f.GhosttyCellsView.len;
  let dv = mem.view();
  dv.setUint32(iterSlot, iterator, true);
  check(x.ghostty_render_state_get(state, rs.ROW_ITERATOR, iterSlot), "row iterator");
  dv.setUint32(cellsSlot, cells, true);
  const { codepoint: cpB, content_tag: tagB, wide: wideB, style_id: styleB } = mem.bit;
  const wideSpacerTail = wides.SPACER_TAIL, wideSpacerHead = wides.SPACER_HEAD, wideWide = wides.WIDE;
  const tagBgPalette = tags.BG_COLOR_PALETTE, tagBgRgb = tags.BG_COLOR_RGB, tagGrapheme = tags.CODEPOINT_GRAPHEME;
  const field = bitField;
  const next = all
    ? (): boolean => {
      if (!x.ghostty_render_state_row_iterator_next(iterator)) return false;
      check(x.ghostty_render_state_row_get(iterator, rowData.VIEWPORT_Y, outY), "row y");
      return true;
    }
    : (): boolean => x.ghostty_render_state_row_iterator_next_dirty(iterator, outY) !== 0;

  while (next()) {
    dv = mem.view();
    const y = dv.getUint16(outY, true);
    if (firstRowOnly && y !== 0) continue;
    check(x.ghostty_render_state_row_get(iterator, rowData.CELLS_RAW, viewOut), "cells raw");
    check(x.ghostty_render_state_row_get(iterator, rowData.CELLS, cellsSlot), "cells");
    dv = mem.view();
    const ptr = dv.getUint32(ptrOffset, true);
    const len = dv.getUint32(lenOffset, true);
    const aligned = LITTLE_ENDIAN && (ptr & 3) === 0;
    let u32 = aligned ? mem.u32() : null;
    const base32 = ptr >>> 2;
    if (styleCache.size > 0) styleCache.clear();
    const runs: GhosttyRun<string | WrittenColor>[] = [];
    let run: GhosttyRun<string | WrittenColor> | null = null;
    let runCells: GhosttyRunCell[] | null = null;
    let runKey = -1;
    for (let col = 0; col < len; col++) {
      const lo = u32 !== null ? u32[base32 + col * 2]! : dv.getUint32(ptr + col * 8, true);
      const hi = u32 !== null ? u32[base32 + col * 2 + 1]! : dv.getUint32(ptr + col * 8 + 4, true);
      const wide = field(lo, hi, wideB);
      if (wide === wideSpacerTail || wide === wideSpacerHead) continue;
      const tag = field(lo, hi, tagB);
      const styleId = field(lo, hi, styleB);
      const bgOnly = tag === tagBgPalette || tag === tagBgRgb;
      // the style id changes whenever the style does; bg-only cells carry their colour in the cell itself
      const key = bgOnly ? -2 - lo : styleId;
      if (!run || key !== runKey) {
        runCells = [];
        run = { x: col, cells: runCells, fg: null, bg: null, flags: 0 };
        runKey = key;
        runs.push(run);
        if (written && bgOnly) {
          run.bg = tag === tagBgPalette
            ? field(lo, hi, mem.bit.bg_index)
            : [field(lo, hi, mem.bit.bg_r), field(lo, hi, mem.bit.bg_g), field(lo, hi, mem.bit.bg_b)];
        } else if (styleId !== 0 && !bgOnly) {
          let cached = styleCache.get(styleId);
          if (cached === undefined) {
            let fg: string | WrittenColor | null = null;
            let bg: string | WrittenColor | null = null;
            let flags = 0;
            x.ghostty_render_state_row_cells_select(cells, col);
            if (written) {
              if (x.ghostty_render_state_row_cells_get(cells, cellsData.STYLE, styleOut) === 0) {
                dv = mem.view();
                flags = dv.getUint16(styleOut + flagsOffset, true);
                fg = writtenColor(mem, dv, styleOut + fgOffset);
                bg = writtenColor(mem, dv, styleOut + bgOffset);
              }
            } else {
              if (x.ghostty_render_state_row_cells_get(cells, cellsData.FG_COLOR, colorOut) === 0) {
                dv = mem.view();
                fg = hex(dv.getUint8(colorOut), dv.getUint8(colorOut + 1), dv.getUint8(colorOut + 2));
              }
              if (x.ghostty_render_state_row_cells_get(cells, cellsData.BG_COLOR, colorOut) === 0) {
                dv = mem.view();
                bg = hex(dv.getUint8(colorOut), dv.getUint8(colorOut + 1), dv.getUint8(colorOut + 2));
              }
              if (x.ghostty_render_state_row_cells_get(cells, cellsData.STYLE, styleOut) === 0) {
                dv = mem.view();
                flags = dv.getUint16(styleOut + flagsOffset, true);
              }
            }
            dv = mem.view();
            if (aligned) u32 = mem.u32();
            cached = { fg, bg, flags };
            styleCache.set(styleId, cached);
          }
          run.fg = cached.fg;
          run.bg = cached.bg;
          run.flags = cached.flags;
        } else if (bgOnly) {
          x.ghostty_render_state_row_cells_select(cells, col);
          if (x.ghostty_render_state_row_cells_get(cells, cellsData.FG_COLOR, colorOut) === 0) {
            dv = mem.view();
            run.fg = hex(dv.getUint8(colorOut), dv.getUint8(colorOut + 1), dv.getUint8(colorOut + 2));
          }
          if (x.ghostty_render_state_row_cells_get(cells, cellsData.BG_COLOR, colorOut) === 0) {
            dv = mem.view();
            run.bg = hex(dv.getUint8(colorOut), dv.getUint8(colorOut + 1), dv.getUint8(colorOut + 2));
          }
          dv = mem.view();
          if (aligned) u32 = mem.u32();
        }
      }
      const isWide = wide === wideWide;
      if (tag === tagGrapheme) {
        const text = grapheme(mem, cells, col);
        dv = mem.view();
        if (aligned) u32 = mem.u32();
        runCells!.push({ text, wide: isWide });
      } else {
        const cp = bgOnly ? 0 : field(lo, hi, cpB);
        if (!isWide && cp < 128) runCells!.push(ASCII_RUN_CELLS[cp]!);
        else runCells!.push({ text: cp === 0 ? " " : cp < 0x10000 ? String.fromCharCode(cp) : String.fromCodePoint(cp), wide: isWide });
      }
    }
    draw(y, runs);
    if (firstRowOnly) break;
  }
  if (!firstRowOnly) check(x.ghostty_render_state_clean(state), "clean");
}

/** a GhosttyStyleColor at `at` as the program wrote it */
function writtenColor(mem: EngineMemory, dv: DataView, at: number): WrittenColor | null {
  const tag = dv.getUint8(at + mem.f.GhosttyStyleColor.tag);
  const value = at + mem.f.GhosttyStyleColor.value;
  const { PALETTE, RGB } = mem.e.GhosttyStyleColorTag;
  if (tag === PALETTE) return dv.getUint8(value);
  if (tag !== RGB) return null;
  const rgb = mem.f.GhosttyColorRgb;
  return [dv.getUint8(value + rgb.r), dv.getUint8(value + rgb.g), dv.getUint8(value + rgb.b)];
}

function grapheme(mem: EngineMemory, cells: number, col: number): string {
  const x = mem.x;
  const graphemes = mem.e.GhosttyRenderStateRowCellsData.GRAPHEMES_UTF8;
  x.ghostty_render_state_row_cells_select(cells, col);
  const buf = mem.scratch + AT.grapheme;
  const cap = 120;
  const out = mem.scratch + AT.graphemeOut;
  const { ptr: ptrAt, cap: capAt, len: lenAt } = mem.f.GhosttyBuffer;
  let dv = mem.view();
  dv.setUint32(out + ptrAt, buf, true);
  dv.setUint32(out + capAt, cap, true);
  dv.setUint32(out + lenAt, 0, true);
  if (x.ghostty_render_state_row_cells_get(cells, graphemes, out) !== 0) {
    // a long ZWJ sequence: the call names the room it needs
    const need = mem.view().getUint32(out + lenAt, true);
    if (need <= cap) return " ";
    const big = mem.allocate(need, "a grapheme");
    try {
      dv = mem.view();
      dv.setUint32(out + ptrAt, big, true);
      dv.setUint32(out + capAt, need, true);
      dv.setUint32(out + lenAt, 0, true);
      if (x.ghostty_render_state_row_cells_get(cells, graphemes, out) !== 0) return " ";
      const n = mem.view().getUint32(out + lenAt, true);
      return UTF8.decode(new Uint8Array(x.memory.buffer, big, n)) || " ";
    } finally {
      x.ghostty_wasm_free(big, need);
    }
  }
  dv = mem.view();
  const n = dv.getUint32(out + lenAt, true);
  return UTF8.decode(new Uint8Array(x.memory.buffer, buf, n)) || " ";
}

/** the grid reference of a screen point at `out`; false when the point is outside the kept rows */
export function gridRef(mem: EngineMemory, terminal: number, point: ScreenPoint, out: number): boolean {
  const dv = mem.view();
  const at = mem.scratch + AT.point, p = mem.f.GhosttyPoint, coordinate = mem.f.GhosttyPointCoordinate;
  dv.setUint32(at + p.tag, mem.e.GhosttyPointTag.SCREEN, true);
  dv.setUint16(at + p.value + coordinate.x, point.x, true);
  dv.setUint32(at + p.value + coordinate.y, point.y, true);
  return mem.x.ghostty_terminal_grid_ref(terminal, at, out) === 0;
}

/** Whether kept row `y` continues a soft wrap, even if the preceding row has been pruned; null outside the kept rows. */
export function rowContinues(mem: EngineMemory, terminal: number, y: number): boolean | null {
  const ref = mem.scratch + AT.refStart, row = mem.scratch + AT.refEnd;
  if (!gridRef(mem, terminal, { x: 0, y }, ref)) return null;
  check(mem.x.ghostty_grid_ref_row(ref, row), "grid_ref_row");
  const raw = mem.view().getBigUint64(row, true);
  check(mem.x.ghostty_row_get(raw, mem.e.GhosttyRowData.WRAP_CONTINUATION, mem.scratch), "row wrap continuation");
  return mem.view().getUint8(mem.scratch) !== 0;
}

/** The text of kept row `y` cell by cell, `cols` wide (GhosttyEngine.rowText); null outside the kept rows. */
export function rowText(mem: EngineMemory, terminal: number, cols: number, y: number): EngineRowText | null {
  const x = mem.x;
  const tags = mem.e.GhosttyCellContentTag, wides = mem.e.GhosttyCellWide;
  const ref = mem.scratch + AT.refStart, raw = mem.scratch + AT.frameView;
  if (!gridRef(mem, terminal, { x: 0, y }, ref)) return null;
  const refX = ref + mem.f.GhosttyGridRef.x;
  const { wide: wideB, content_tag: tagB, codepoint: cpB, hyperlink: linkB } = mem.bit;
  const rowRaw = mem.scratch + AT.refEnd;
  check(x.ghostty_grid_ref_row(ref, rowRaw), "grid_ref_row");
  check(x.ghostty_row_get(mem.view().getBigUint64(rowRaw, true), mem.e.GhosttyRowData.WRAP_CONTINUATION, mem.scratch), "row wrap continuation");
  const row: EngineRowText = { continues: mem.view().getUint8(mem.scratch) !== 0, codes: new Uint32Array(cols), widths: new Uint8Array(cols), graphemes: new Map(), hyperlinks: new Map() };
  let dv = mem.view();
  for (let col = 0; col < cols; col++) {
    dv.setUint16(refX, col, true);
    if (x.ghostty_grid_ref_cell(ref, raw) !== 0) throw new Error("ghostty-vt: grid_ref_cell failed");
    const lo = dv.getUint32(raw, true), hi = dv.getUint32(raw + 4, true);
    const wide = bitField(lo, hi, wideB), tag = bitField(lo, hi, tagB);
    row.widths[col] = wide === wides.WIDE ? 2 : wide === wides.SPACER_TAIL ? 0 : 1;
    // the blank a wide glyph left at the end of the row it did not fit on is no part of its link
    if (bitField(lo, hi, linkB) !== 0 && wide !== wides.SPACER_HEAD) {
      const uri = refHyperlink(mem, ref);
      dv = mem.view();
      if (uri !== null) row.hyperlinks.set(col, uri);
    }
    if (wide === wides.SPACER_HEAD || (tag !== tags.CODEPOINT && tag !== tags.CODEPOINT_GRAPHEME)) continue;
    row.codes[col] = bitField(lo, hi, cpB);
    if (tag === tags.CODEPOINT_GRAPHEME) {
      row.graphemes.set(col, refGrapheme(mem, ref));
      dv = mem.view();
    }
  }
  return row;
}

/** The cells of kept row `y`, `cols` wide (GhosttyEngine.rowCells); null outside the kept rows. */
export function rowCells(mem: EngineMemory, terminal: number, cols: number, y: number): EngineCell[] | null {
  const x = mem.x;
  const tags = mem.e.GhosttyCellContentTag, wides = mem.e.GhosttyCellWide;
  const ref = mem.scratch + AT.refStart, raw = mem.scratch + AT.frameView, style = mem.scratch + AT.frameStyle;
  const cells: EngineCell[] = [];
  // the row is found once (a point is looked up from the oldest kept row); its cells are its reference moved along it
  if (!gridRef(mem, terminal, { x: 0, y }, ref)) return null;
  const refX = ref + mem.f.GhosttyGridRef.x;
  const { wide: wideB, content_tag: tagB, codepoint: cpB, style_id: styleB } = mem.bit;
  let dv = mem.view();
  for (let col = 0; col < cols; col++) {
    dv.setUint16(refX, col, true);
    if (x.ghostty_grid_ref_cell(ref, raw) !== 0) throw new Error("ghostty-vt: grid_ref_cell failed");
    const lo = dv.getUint32(raw, true), hi = dv.getUint32(raw + 4, true);
    const wide = bitField(lo, hi, wideB);
    const tag = bitField(lo, hi, tagB);
    const codepoint = tag === tags.CODEPOINT || tag === tags.CODEPOINT_GRAPHEME ? bitField(lo, hi, cpB) : 0;
    const styleId = bitField(lo, hi, styleB);
    if (wide === wides.NARROW && tag === tags.CODEPOINT && styleId === 0) {
      // the common cell: one code point, or none, in the default style
      cells.push(codepoint < 128 ? ASCII_ENGINE_CELLS[codepoint]! : { text: codepoint < 0x10000 ? String.fromCharCode(codepoint) : String.fromCodePoint(codepoint), width: 1, flags: 0, fg: null, bg: null });
      continue;
    }
    let text = "";
    const width: 0 | 1 | 2 = wide === wides.WIDE ? 2 : wide === wides.SPACER_TAIL ? 0 : 1;
    let flags = 0;
    let fg: WrittenColor | null = null;
    let bg: WrittenColor | null = null;
    if (tag === tags.BG_COLOR_PALETTE) bg = bitField(lo, hi, mem.bit.bg_index);
    else if (tag === tags.BG_COLOR_RGB) bg = [bitField(lo, hi, mem.bit.bg_r), bitField(lo, hi, mem.bit.bg_g), bitField(lo, hi, mem.bit.bg_b)];
    else {
      if (tag === tags.CODEPOINT_GRAPHEME) {
        text = refGrapheme(mem, ref);
        dv = mem.view();
      } else if (codepoint !== 0 && wide !== wides.SPACER_HEAD) text = String.fromCodePoint(codepoint);
      if (styleId !== 0) {
        check(x.ghostty_grid_ref_style(ref, style), "grid_ref_style");
        flags = dv.getUint16(style + mem.f.GhosttyStyle.flags, true);
        fg = writtenColor(mem, dv, style + mem.f.GhosttyStyle.fg_color);
        bg = writtenColor(mem, dv, style + mem.f.GhosttyStyle.bg_color);
      }
    }
    cells.push({ text, width, flags, fg, bg });
  }
  return cells;
}

/** the OSC 8 target of the cell `ref` points at, or null */
function refHyperlink(mem: EngineMemory, ref: number): string | null {
  const x = mem.x;
  const out = mem.scratch + AT.graphemeOut, buf = mem.scratch + AT.grapheme, cap = AT.scroll - AT.grapheme;
  const read = (at: number, len: number): string => UTF8.decode(new Uint8Array(x.memory.buffer, at, len).slice());
  const result = x.ghostty_grid_ref_hyperlink_uri(ref, buf, cap, out);
  if (result === mem.e.GhosttyResult.NO_VALUE) return null;
  if (result === 0) return read(buf, mem.view().getUint32(out, true)) || null;
  if (result !== mem.e.GhosttyResult.OUT_OF_SPACE) check(result, "grid_ref_hyperlink_uri");
  const need = mem.view().getUint32(out, true);
  const big = mem.allocate(need, "a hyperlink");
  try {
    check(x.ghostty_grid_ref_hyperlink_uri(ref, big, need, out), "grid_ref_hyperlink_uri");
    return read(big, mem.view().getUint32(out, true)) || null;
  } finally {
    x.ghostty_wasm_free(big, need);
  }
}

/** the grapheme cluster of the cell `ref` points at, its first code point included */
function refGrapheme(mem: EngineMemory, ref: number): string {
  const x = mem.x;
  const out = mem.scratch + AT.graphemeOut, buf = mem.scratch + AT.grapheme, cap = (AT.scroll - AT.grapheme) / 4;
  const read = (at: number, count: number): string => {
    const dv = mem.view();
    let text = "";
    for (let index = 0; index < count; index++) text += String.fromCodePoint(dv.getUint32(at + index * 4, true));
    return text;
  };
  const result = x.ghostty_grid_ref_graphemes(ref, buf, cap, out);
  if (result === 0) return read(buf, mem.view().getUint32(out, true));
  if (result !== mem.e.GhosttyResult.OUT_OF_SPACE) check(result, "grid_ref_graphemes");
  // a long ZWJ sequence: the call names the room it needs
  const need = mem.view().getUint32(out, true);
  const big = mem.allocate(need * 4, "a grapheme");
  try {
    check(x.ghostty_grid_ref_graphemes(ref, big, need, out), "grid_ref_graphemes");
    return read(big, mem.view().getUint32(out, true));
  } finally {
    x.ghostty_wasm_free(big, need * 4);
  }
}
