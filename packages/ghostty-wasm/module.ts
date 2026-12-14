/**
 * The libghostty-vt module as the core sees it (ghostty-vt.wasm beside this file, MIT; built by
 * scripts/ghostty-vt/build.sh with the Kitty graphics protocol turned on). A loader instantiates the module and hands
 * it over as a GhosttyModule: the browser's is apps/web/src/lib/ghostty/vt.ts. Every enum value and struct field the
 * core uses is read from ghostty_type_json() by name (ENGINE_ENUMS, ENGINE_FIELDS), and so is the bit layout of a raw
 * cell. The module calls back into an engine made with `events` through a small helper module, as Bun has no
 * WebAssembly.Function.
 */
import type { GhosttyEngine } from "./engine.ts";

export interface Bits { lsb: number; width: number; arms?: Record<string, { bits: Record<string, Bits> } | null> }
export interface TypeLayout {
  types: Record<string, { size?: number; values?: Record<string, number>; fields?: Record<string, { offset: number }>; bits?: Record<string, Bits> }>;
}

// every wasm function the core calls is declared here: the compiler and ENGINE_FUNCTIONS are the guard
export interface GhosttyExports {
  memory: WebAssembly.Memory;
  __indirect_function_table: WebAssembly.Table;
  ghostty_type_json(): number;
  ghostty_wasm_alloc(len: number): number;
  ghostty_wasm_free(ptr: number, len: number): void;
  ghostty_wasm_alloc_opaque(): number;
  ghostty_wasm_free_opaque(slot: number): void;
  ghostty_wasm_take_opaque(slot: number): number;
  ghostty_free(allocator: number, ptr: number, len: number): void;
  ghostty_terminal_new(allocator: number, slot: number, cols: number, rows: number): number;
  ghostty_terminal_free(terminal: number): void;
  ghostty_terminal_reset(terminal: number): void;
  ghostty_terminal_resize(terminal: number, cols: number, rows: number, cellW: number, cellH: number): number;
  ghostty_terminal_set(terminal: number, option: number, value: number): number;
  ghostty_terminal_get(terminal: number, key: number, out: number): number;
  ghostty_terminal_vt_write(terminal: number, ptr: number, len: number): void;
  ghostty_terminal_scroll_viewport(terminal: number, behavior: number): void;
  ghostty_terminal_grid_ref(terminal: number, point: number, outRef: number): number;
  ghostty_terminal_point_from_grid_ref(terminal: number, ref: number, tag: number, outCoordinate: number): number;
  ghostty_grid_ref_row(ref: number, outRow: number): number;
  ghostty_grid_ref_cell(ref: number, outCell: number): number;
  ghostty_grid_ref_graphemes(ref: number, buf: number, bufLen: number, outLen: number): number;
  ghostty_grid_ref_style(ref: number, outStyle: number): number;
  ghostty_grid_ref_hyperlink_uri(ref: number, buf: number, bufLen: number, outLen: number): number;
  ghostty_row_get(row: bigint, key: number, out: number): number;
  ghostty_terminal_select_word(terminal: number, options: number, outSelection: number): number;
  ghostty_terminal_select_line(terminal: number, options: number, outSelection: number): number;
  ghostty_terminal_selection_format_alloc(terminal: number, allocator: number, options: number, outPtr: number, outLen: number): number;
  ghostty_render_state_new(allocator: number, slot: number): number;
  ghostty_render_state_free(state: number): void;
  ghostty_render_state_update(state: number, terminal: number): number;
  ghostty_render_state_get(state: number, key: number, out: number): number;
  ghostty_render_state_clean(state: number): number;
  ghostty_render_state_row_iterator_new(allocator: number, slot: number): number;
  ghostty_render_state_row_iterator_next(iterator: number): number;
  ghostty_render_state_row_iterator_next_dirty(iterator: number, outY: number): number;
  ghostty_render_state_row_iterator_free(iterator: number): void;
  ghostty_render_state_row_get(iterator: number, key: number, out: number): number;
  ghostty_render_state_row_cells_new(allocator: number, slot: number): number;
  ghostty_render_state_row_cells_select(cells: number, x: number): number;
  ghostty_render_state_row_cells_get(cells: number, key: number, out: number): number;
  ghostty_render_state_row_cells_free(cells: number): void;
  ghostty_render_state_image_iterator_new(allocator: number, slot: number): number;
  ghostty_render_state_image_iterator_next(iterator: number): number;
  ghostty_render_state_image_get(iterator: number, key: number, out: number): number;
  ghostty_render_state_image_iterator_free(iterator: number): void;
  ghostty_kitty_graphics_image(graphics: number, id: number): number;
  ghostty_kitty_graphics_image_get(image: number, key: number, out: number): number;
  ghostty_key_event_new(allocator: number, outEvent: number): number;
  ghostty_key_event_free(event: number): void;
  ghostty_key_event_set_action(event: number, action: number): void;
  ghostty_key_event_set_key(event: number, key: number): void;
  ghostty_key_event_set_mods(event: number, mods: number): void;
  ghostty_key_event_set_utf8(event: number, ptr: number, len: number): void;
  ghostty_key_event_set_unshifted_codepoint(event: number, codepoint: number): void;
  ghostty_key_encoder_new(allocator: number, outEncoder: number): number;
  ghostty_key_encoder_free(encoder: number): void;
  ghostty_key_encoder_setopt_from_terminal(encoder: number, terminal: number): void;
  ghostty_key_encoder_encode(encoder: number, event: number, out: number, outCap: number, outLen: number): number;
  ghostty_mouse_event_new(allocator: number, outEvent: number): number;
  ghostty_mouse_event_free(event: number): void;
  ghostty_mouse_event_set_action(event: number, action: number): void;
  ghostty_mouse_event_set_button(event: number, button: number): void;
  ghostty_mouse_event_clear_button(event: number): void;
  ghostty_mouse_event_set_mods(event: number, mods: number): void;
  ghostty_mouse_event_set_position(event: number, position: number): void;
  ghostty_mouse_encoder_new(allocator: number, outEncoder: number): number;
  ghostty_mouse_encoder_free(encoder: number): void;
  ghostty_mouse_encoder_setopt(encoder: number, option: number, value: number): void;
  ghostty_mouse_encoder_setopt_from_terminal(encoder: number, terminal: number): void;
  ghostty_mouse_encoder_encode(encoder: number, event: number, out: number, outCap: number, outLen: number): number;
  ghostty_paste_encode(data: number, dataLen: number, bracketed: number, out: number, outCap: number, outLen: number): number;
  ghostty_search_new(allocator: number, outSearch: number, terminal: number): number;
  ghostty_search_free(search: number): void;
  ghostty_search_set(search: number, option: number, value: number): number;
  ghostty_search_run(search: number): number;
  ghostty_search_get(search: number, key: number, out: number): number;
}

/** every module function the core calls; the type turns one missing here into a compile error */
export const ENGINE_FUNCTIONS: Record<Exclude<keyof GhosttyExports, "memory" | "__indirect_function_table">, true> = {
  ghostty_type_json: true, ghostty_wasm_alloc: true, ghostty_wasm_free: true, ghostty_wasm_alloc_opaque: true, ghostty_wasm_free_opaque: true,
  ghostty_wasm_take_opaque: true, ghostty_free: true, ghostty_terminal_new: true, ghostty_terminal_free: true, ghostty_terminal_reset: true,
  ghostty_terminal_resize: true, ghostty_terminal_set: true, ghostty_terminal_get: true, ghostty_terminal_vt_write: true,
  ghostty_terminal_scroll_viewport: true, ghostty_terminal_grid_ref: true, ghostty_terminal_point_from_grid_ref: true,
  ghostty_grid_ref_row: true, ghostty_grid_ref_cell: true, ghostty_grid_ref_graphemes: true, ghostty_grid_ref_style: true, ghostty_grid_ref_hyperlink_uri: true, ghostty_row_get: true,
  ghostty_terminal_select_word: true, ghostty_terminal_select_line: true, ghostty_terminal_selection_format_alloc: true,
  ghostty_render_state_new: true, ghostty_render_state_free: true,
  ghostty_render_state_update: true, ghostty_render_state_get: true, ghostty_render_state_clean: true,
  ghostty_render_state_row_iterator_new: true, ghostty_render_state_row_iterator_next: true, ghostty_render_state_row_iterator_next_dirty: true,
  ghostty_render_state_row_iterator_free: true, ghostty_render_state_row_get: true, ghostty_render_state_row_cells_new: true,
  ghostty_render_state_row_cells_select: true, ghostty_render_state_row_cells_get: true, ghostty_render_state_row_cells_free: true,
  ghostty_render_state_image_iterator_new: true, ghostty_render_state_image_iterator_next: true,
  ghostty_render_state_image_get: true, ghostty_render_state_image_iterator_free: true, ghostty_kitty_graphics_image: true,
  ghostty_kitty_graphics_image_get: true,
  ghostty_key_event_new: true, ghostty_key_event_free: true, ghostty_key_event_set_action: true, ghostty_key_event_set_key: true,
  ghostty_key_event_set_mods: true, ghostty_key_event_set_utf8: true, ghostty_key_event_set_unshifted_codepoint: true,
  ghostty_key_encoder_new: true, ghostty_key_encoder_free: true, ghostty_key_encoder_setopt_from_terminal: true,
  ghostty_key_encoder_encode: true, ghostty_mouse_event_new: true, ghostty_mouse_event_free: true, ghostty_mouse_event_set_action: true,
  ghostty_mouse_event_set_button: true, ghostty_mouse_event_clear_button: true, ghostty_mouse_event_set_mods: true,
  ghostty_mouse_event_set_position: true, ghostty_mouse_encoder_new: true, ghostty_mouse_encoder_free: true,
  ghostty_mouse_encoder_setopt: true, ghostty_mouse_encoder_setopt_from_terminal: true, ghostty_mouse_encoder_encode: true,
  ghostty_paste_encode: true, ghostty_search_new: true, ghostty_search_free: true, ghostty_search_set: true, ghostty_search_run: true,
  ghostty_search_get: true,
};

/** the enum values the core uses, by type and name in ghostty_type_json() */
export const ENGINE_ENUMS = {
  GhosttyResult: ["OUT_OF_SPACE", "NO_VALUE"],
  GhosttyTerminalOption: ["USERDATA", "WRITE_PTY", "BELL", "SIZE", "COLOR_FOREGROUND", "COLOR_BACKGROUND", "COLOR_CURSOR", "COLOR_PALETTE",
    "KITTY_IMAGE_STORAGE_LIMIT", "CLIPBOARD_WRITE", "SCROLLBACK_MAX_BYTES", "SCROLLBACK_MAX_LINES", "MODE_DEFAULT", "MODE", "RENDER_HOLD"],
  GhosttyTerminalData: ["COLS", "ROWS", "CURSOR_X", "CURSOR_Y", "ACTIVE_SCREEN", "SCREEN_GENERATION", "KITTY_KEYBOARD_FLAGS", "SCROLLBAR", "SCROLLBACK_ROWS", "KITTY_GRAPHICS", "MODE", "COLOR_PALETTE"],
  GhosttyTerminalScreen: ["ALTERNATE"],
  GhosttyTerminalScrollViewportTag: ["BOTTOM", "DELTA"],
  GhosttyRenderStateData: ["DIRTY", "ROW_ITERATOR", "CURSOR_VISUAL_STYLE", "CURSOR_VISIBLE", "CURSOR_VIEWPORT_HAS_VALUE",
    "CURSOR_VIEWPORT_X", "CURSOR_VIEWPORT_Y", "CURSOR", "IMAGE_ITERATOR", "IMAGE_PLACEMENTS_GENERATION"],
  GhosttyRenderStateCursorVisualStyle: ["BAR", "BLOCK", "UNDERLINE", "BLOCK_HOLLOW"],
  GhosttyRenderStateRowData: ["CELLS", "CELLS_RAW", "VIEWPORT_Y"],
  GhosttyRenderStateRowCellsData: ["STYLE", "BG_COLOR", "FG_COLOR", "GRAPHEMES_UTF8"],
  GhosttyRenderStateImageData: ["IMAGE_ID", "IMAGE_GENERATION", "LAYER", "Z", "VIEWPORT_COL", "VIEWPORT_ROW", "CELL_OFFSET_X",
    "CELL_OFFSET_Y", "PIXEL_WIDTH", "PIXEL_HEIGHT", "SOURCE_X", "SOURCE_Y", "SOURCE_WIDTH", "SOURCE_HEIGHT"],
  GhosttyKittyGraphicsImageData: ["WIDTH", "HEIGHT", "FORMAT", "DATA_PTR", "DATA_LEN"],
  GhosttyKittyImageFormat: ["RGB", "RGBA", "GRAY_ALPHA", "GRAY"],
  GhosttyCellWide: ["NARROW", "WIDE", "SPACER_TAIL", "SPACER_HEAD"],
  GhosttyCellContentTag: ["CODEPOINT", "CODEPOINT_GRAPHEME", "BG_COLOR_PALETTE", "BG_COLOR_RGB"],
  GhosttyStyleColorTag: ["PALETTE", "RGB"],
  GhosttyKeyAction: ["PRESS", "REPEAT", "RELEASE"],
  GhosttyMouseAction: ["PRESS", "RELEASE", "MOTION"],
  GhosttyMouseButton: ["LEFT", "MIDDLE", "RIGHT", "FOUR", "FIVE", "SIX", "SEVEN"],
  GhosttyMouseEncoderOption: ["SIZE"],
  GhosttyClipboardLocation: ["STANDARD", "SELECTION", "PRIMARY"],
  GhosttyPointTag: ["SCREEN"],
  GhosttyRowData: ["WRAP_CONTINUATION"],
  GhosttyFormatterFormat: ["PLAIN"],
  GhosttySearchOption: ["NEEDLE", "SELECT_NEXT", "SELECT_PREV"],
  GhosttySearchData: ["MATCHES", "SELECTED_MATCH"],
} as const;

/** the struct fields the core reads or writes, by type and name in ghostty_type_json() */
export const ENGINE_FIELDS = {
  GhosttyStyle: ["flags", "fg_color", "bg_color"],
  GhosttyStyleColor: ["tag", "value"],
  GhosttyColorRgb: ["r", "g", "b"],
  GhosttyCellsView: ["ptr", "len"],
  GhosttyBuffer: ["ptr", "cap", "len"],
  GhosttyString: ["ptr", "len"],
  GhosttyTerminalModeConfig: ["mode", "value"],
  GhosttyTerminalScrollViewport: ["tag", "value"],
  GhosttyTerminalScrollbar: ["total", "offset"],
  GhosttyRenderStateCursor: ["size", "viewport_has_value", "viewport_x", "viewport_y", "wide_tail", "visible", "blinking", "visual_style"],
  GhosttySizeReportSize: ["rows", "columns", "cell_width", "cell_height"],
  GhosttyClipboardWrite: ["location", "contents", "contents_len"],
  GhosttyClipboardContent: ["mime", "data"],
  GhosttyMouseEncoderSize: ["size", "screen_width", "screen_height", "cell_width", "cell_height", "padding_top", "padding_bottom",
    "padding_right", "padding_left"],
  GhosttyMousePosition: ["x", "y"],
  GhosttyPoint: ["tag", "value"],
  GhosttyPointCoordinate: ["x", "y"],
  GhosttyGridRef: ["node", "x"],
  GhosttySelection: ["start", "end", "rectangle"],
  GhosttySelectionBuffer: ["ptr", "cap", "len"],
  GhosttyTerminalSelectWordOptions: ["size", "ref", "boundary_codepoints", "boundary_codepoints_len"],
  GhosttyTerminalSelectLineOptions: ["size", "ref", "whitespace", "whitespace_len", "semantic_prompt_boundary"],
  GhosttyTerminalSelectionFormatOptions: ["size", "emit", "unwrap", "trim", "selection"],
} as const;

type Resolved<T extends Record<string, readonly string[]>> = { readonly [K in keyof T]: { readonly [N in T[K][number]]: number } };

export const UTF8 = new TextDecoder();
export const UTF8_ENC = new TextEncoder();

/** every layout text a module has reported, parsed: identical bytes describe an identical layout */
const layouts = new Map<string, TypeLayout>();

/**
 * The type layout the module reports, as ghostty_type_json() returns it: parsed once per distinct text and shared,
 * frozen to the last level, by every module that reports that text. Parsing the same 187-type object again for each
 * module (a screen makes one per pane) crashed Bun 1.4.2 in a few percent of processes that made many: an abort in
 * materializePropertyTable, a segmentation fault, or a type name missing from the parsed result.
 */
export function readTypeLayout(exports: Pick<GhosttyExports, "memory" | "ghostty_type_json">): TypeLayout {
  const ptr = exports.ghostty_type_json();
  const bytes = new Uint8Array(exports.memory.buffer, ptr);
  const text = UTF8.decode(bytes.subarray(0, bytes.indexOf(0)));
  let layout = layouts.get(text);
  if (!layout) {
    layout = frozen(JSON.parse(text) as TypeLayout);
    layouts.set(text, layout);
  }
  return layout;
}

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const inner of Object.values(value)) frozen(inner);
    Object.freeze(value);
  }
  return value;
}

function resolve<T extends Record<string, readonly string[]>>(table: T, read: (type: string, name: string) => number | undefined): Resolved<T> {
  return Object.fromEntries(Object.entries(table).map(([type, names]) => [type, Object.fromEntries(names.map((name) => {
    const value = read(type, name);
    if (value === undefined) throw new Error(`ghostty-vt: no ${type}.${name} in ghostty_type_json`);
    return [name, value];
  }))])) as Resolved<T>;
}

/** what one engine does when the module calls back with its userdata */
interface CallbackTarget {
  reply(ptr: number, len: number): void;
  size(out: number): boolean;
  bell(): void;
  hold(held: boolean): void;
  clipboardWrite(request: number): void;
}

/** the table slots of the helper's five forwarders, one per callback the terminal takes */
interface CallbackSlots { reply: number; size: number; bell: number; hold: number; clipboardWrite: number }

/**
 * A wasm module of five functions, each forwarding its i32 arguments to the JS import of the same name: the
 * engine's function table can hold only wasm functions, and Bun has no WebAssembly.Function to make one.
 * Each entry is [name, argument count, returns an i32].
 */
const CALLBACK_SIGNATURES = [["reply", 4, false], ["size", 3, true], ["bell", 2, false], ["hold", 3, false], ["clipboardWrite", 3, false]] as const;

function callbackModuleBytes(): Uint8Array<ArrayBuffer> {
  const I32 = 0x7f, FUNC = 0x60, CALL = 0x10, LOCAL_GET = 0x20, END = 0x0b;
  const leb = (value: number): number[] => {
    const out: number[] = [];
    do {
      const byte = value & 0x7f;
      value >>>= 7;
      out.push(value ? byte | 0x80 : byte);
    } while (value);
    return out;
  };
  const name = (text: string): number[] => [...leb(text.length), ...UTF8_ENC.encode(text)];
  const vector = (items: number[][]): number[] => [...leb(items.length), ...items.flat()];
  const section = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];
  const count = CALLBACK_SIGNATURES.length;
  const types = vector(CALLBACK_SIGNATURES.map(([, args, returns]) => [FUNC, ...leb(args), ...Array(args).fill(I32), ...(returns ? [1, I32] : [0])]));
  const imports = vector(CALLBACK_SIGNATURES.map(([fn], index) => [...name("js"), ...name(fn), 0, ...leb(index)]));
  const functions = vector(CALLBACK_SIGNATURES.map((_, index) => leb(index)));
  const exports = vector(CALLBACK_SIGNATURES.map(([fn], index) => [...name(fn), 0, ...leb(count + index)]));
  const code = vector(CALLBACK_SIGNATURES.map(([, args], index) => {
    const body = [0, ...Array.from({ length: args }, (_, arg) => [LOCAL_GET, ...leb(arg)]).flat(), CALL, ...leb(index), END];
    return [...leb(body.length), ...body];
  }));
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, types), ...section(2, imports), ...section(3, functions),
    ...section(7, exports), ...section(10, code)]);
}

/** An instantiated libghostty-vt module, with the numbers the core uses read from it by name. */
export class GhosttyModule {
  readonly exports: GhosttyExports;
  readonly enums: Resolved<typeof ENGINE_ENUMS>;
  readonly fields: Resolved<typeof ENGINE_FIELDS>;
  /** each ENGINE_FIELDS struct's size in bytes */
  readonly sizes: { readonly [K in keyof typeof ENGINE_FIELDS]: number };
  /** GhosttyKey values by name */
  readonly keys: Readonly<Record<string, number>>;
  readonly bit: Record<"codepoint" | "content_tag" | "wide" | "style_id" | "hyperlink" | "bg_index" | "bg_r" | "bg_g" | "bg_b", Bits>;
  /** the trap that broke this module for good (an engine made with `events` records it), and the engine whose call it was */
  trap: WebAssembly.RuntimeError | null = null; trappedBy: GhosttyEngine | null = null;
  /** told in the call that trapped, so the owner (the tui per pane, the browser's pool) stops handing the module out */
  onTrap: ((trap: WebAssembly.RuntimeError) => void) | null = null;
  private slots: CallbackSlots | null = null;
  private readonly targets = new Map<number, CallbackTarget>();
  private nextUserdata = 1;

  constructor(instance: WebAssembly.Instance | WebAssembly.Instance["exports"]) {
    // the one place untyped exports are taken as GhosttyExports; the `engine exports` test checks them against the module
    this.exports = (instance instanceof WebAssembly.Instance ? instance.exports : instance) as unknown as GhosttyExports;
    const layout = readTypeLayout(this.exports);
    this.enums = resolve(ENGINE_ENUMS, (type, name) => layout.types[type]?.values?.[name]);
    this.fields = resolve(ENGINE_FIELDS, (type, name) => layout.types[type]?.fields?.[name]?.offset);
    this.sizes = Object.fromEntries(Object.keys(ENGINE_FIELDS).map((type) => {
      const size = layout.types[type]?.size;
      if (size === undefined) throw new Error(`ghostty-vt: no size of ${type} in ghostty_type_json`);
      return [type, size];
    })) as GhosttyModule["sizes"];
    const keys = layout.types["GhosttyKey"]?.values;
    if (!keys) throw new Error("ghostty-vt: no GhosttyKey in ghostty_type_json");
    this.keys = keys;
    const cell = layout.types["GhosttyCell"]?.bits;
    if (!cell) throw new Error("ghostty-vt: no GhosttyCell layout in ghostty_type_json");
    const pick = (name: string): Bits => {
      const found = cell[name];
      if (!found) throw new Error(`ghostty-vt: GhosttyCell has no ${name}`);
      return found;
    };
    const content = pick("content");
    const arm = (tag: string, name: string): Bits => {
      const inner = content.arms?.[tag]?.bits[name];
      if (!inner) throw new Error(`ghostty-vt: GhosttyCell content has no ${tag}.${name}`);
      return { lsb: content.lsb + inner.lsb, width: inner.width };
    };
    this.bit = {
      codepoint: arm("CODEPOINT", "codepoint"), content_tag: pick("content_tag"), wide: pick("wide"), style_id: pick("style_id"), hyperlink: pick("hyperlink"),
      bg_index: arm("BG_COLOR_PALETTE", "index"), bg_r: arm("BG_COLOR_RGB", "r"), bg_g: arm("BG_COLOR_RGB", "g"), bg_b: arm("BG_COLOR_RGB", "b"),
    };
  }

  /** routes the module's callbacks for a new userdata to `target`; the slots are made once per module */
  connect(target: CallbackTarget): { userdata: number; slots: CallbackSlots } {
    if (!this.slots) {
      const forward = (userdata: number): CallbackTarget | undefined => this.targets.get(userdata);
      const helper = new WebAssembly.Instance(new WebAssembly.Module(callbackModuleBytes()), {
        js: {
          reply: (_terminal: number, userdata: number, ptr: number, len: number) => forward(userdata)?.reply(ptr, len),
          size: (_terminal: number, userdata: number, out: number) => (forward(userdata)?.size(out) ? 1 : 0),
          bell: (_terminal: number, userdata: number) => forward(userdata)?.bell(),
          hold: (_terminal: number, userdata: number, held: number) => forward(userdata)?.hold(held !== 0),
          clipboardWrite: (_terminal: number, userdata: number, request: number) => forward(userdata)?.clipboardWrite(request),
        },
      });
      const table = this.exports.__indirect_function_table;
      const base = table.grow(CALLBACK_SIGNATURES.length);
      CALLBACK_SIGNATURES.forEach(([fn], index) => table.set(base + index, helper.exports[fn] as Parameters<WebAssembly.Table["set"]>[1]));
      this.slots = { reply: base, size: base + 1, bell: base + 2, hold: base + 3, clipboardWrite: base + 4 };
    }
    const userdata = this.nextUserdata++;
    this.targets.set(userdata, target);
    return { userdata, slots: this.slots };
  }

  disconnect(userdata: number): void {
    this.targets.delete(userdata);
  }

  /** records the first trap and tells the owner, whose own throw is reported and never replaces the trap; once */
  trapped(trap: WebAssembly.RuntimeError, by: GhosttyEngine | null = null): void { if (this.trap) return; this.trap = trap; this.trappedBy = by; try { this.onTrap?.(trap); } catch (error) { reportError(error); } }
}
