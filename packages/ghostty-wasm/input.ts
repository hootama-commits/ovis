/**
 * The bytes a key, a mouse event or a paste sends to the program, in the modes it asked for, through the module's
 * encoders. The engine hands in its memory, its terminal and the encoder handles it owns (made on first use, freed
 * by its dispose), and guards each call.
 */
import { AT, check, SCRATCH_BYTES, type EngineMemory } from "./memory.ts";
import { UTF8, UTF8_ENC } from "./module.ts";
import type { EngineKey, EngineMods, EngineMouse } from "./types.ts";

/** an encoder and its event, 0 until first used */
export interface Coder { encoder: number; event: number }

// GhosttyMods bits (key/event.h): ghostty_type_json() describes GhosttyMods only as a u16
const MODS_SHIFT = 1 << 0, MODS_CTRL = 1 << 1, MODS_ALT = 1 << 2, MODS_SUPER = 1 << 3;
const MOUSE_BUTTONS = { left: "LEFT", middle: "MIDDLE", right: "RIGHT", wheelUp: "FOUR", wheelDown: "FIVE", wheelLeft: "SIX", wheelRight: "SEVEN" } as const;
const KEY_ACTIONS = { press: "PRESS", repeat: "REPEAT", release: "RELEASE" } as const;
const MOUSE_ACTIONS = { press: "PRESS", release: "RELEASE", motion: "MOTION" } as const;
const ENCODED_CAP = AT.keyText - AT.encoded;
const KEY_TEXT_CAP = SCRATCH_BYTES - AT.keyText;

function modsBits(mods: EngineMods | undefined): number {
  if (!mods) return 0;
  return (mods.shift ? MODS_SHIFT : 0) | (mods.ctrl ? MODS_CTRL : 0) | (mods.alt ? MODS_ALT : 0) | (mods.super ? MODS_SUPER : 0);
}

/** an encoder's output into the scratch block, read once more into a fresh buffer when it needs more room */
function encoded(mem: EngineMemory, encode: (out: number, cap: number, outLen: number) => number, what: string): Uint8Array {
  const outLen = mem.scratch + AT.outLen;
  mem.view().setUint32(outLen, 0, true);
  const result = encode(mem.scratch + AT.encoded, ENCODED_CAP, outLen);
  if (result === mem.e.GhosttyResult.OUT_OF_SPACE) {
    const need = mem.view().getUint32(outLen, true);
    const big = mem.allocate(need, "an encoded input");
    try {
      check(encode(big, need, outLen), what);
      return new Uint8Array(mem.x.memory.buffer, big, mem.view().getUint32(outLen, true)).slice();
    } finally {
      mem.x.ghostty_wasm_free(big, need);
    }
  }
  check(result, what);
  return new Uint8Array(mem.x.memory.buffer, mem.scratch + AT.encoded, mem.view().getUint32(outLen, true)).slice();
}

/** The bytes a key sends (GhosttyEngine.encodeKey); `coder` is the engine's key encoder and event. */
export function encodeKey(mem: EngineMemory, terminal: number, coder: Coder, key: EngineKey): Uint8Array {
  const x = mem.x;
  const code = mem.module.keys[key.key];
  if (code === undefined) throw new Error(`ghostty-vt: no key ${key.key}`);
  if (!coder.encoder) coder.encoder = mem.handle((out) => x.ghostty_key_encoder_new(0, out), "key_encoder_new");
  if (!coder.event) coder.event = mem.handle((out) => x.ghostty_key_event_new(0, out), "key_event_new");
  const event = coder.event, encoder = coder.encoder;
  // legacy encoding gives ctrl+shift+a its C0 byte only when the event's text is the unshifted letter
  const text = key.mods?.ctrl && key.unshifted ? key.unshifted : key.text ?? "";
  const utf8 = UTF8_ENC.encode(text);
  if (utf8.length > KEY_TEXT_CAP) throw new Error(`ghostty-vt: key text of ${utf8.length} bytes`);
  new Uint8Array(x.memory.buffer, mem.scratch + AT.keyText, utf8.length).set(utf8);
  x.ghostty_key_event_set_action(event, mem.e.GhosttyKeyAction[KEY_ACTIONS[key.action ?? "press"]]);
  x.ghostty_key_event_set_key(event, code);
  x.ghostty_key_event_set_mods(event, modsBits(key.mods));
  x.ghostty_key_event_set_utf8(event, utf8.length ? mem.scratch + AT.keyText : 0, utf8.length);
  x.ghostty_key_event_set_unshifted_codepoint(event, key.unshifted?.codePointAt(0) ?? 0);
  x.ghostty_key_encoder_setopt_from_terminal(encoder, terminal);
  const bytes = encoded(mem, (out, cap, outLen) => x.ghostty_key_encoder_encode(encoder, event, out, cap, outLen), "key encode");
  return legacyControl(mem, terminal, bytes);
}

/**
 * The encoder writes ctrl+i, ctrl+m and ctrl+[ as CSI u (`ESC[105;5u`) even when the program asked for
 * no keyboard protocol, where such a program shows it as text. Send what a plain terminal sends instead:
 * the C0 byte, the same as Tab, Enter and Esc. A program that turned on Kitty flags or modifyOtherKeys
 * keeps the encoder's own form.
 */
function legacyControl(mem: EngineMemory, terminal: number, bytes: Uint8Array): Uint8Array {
  const match = /^\x1b\[(\d+);5u$/.exec(UTF8.decode(bytes));
  if (!match) return bytes;
  const codepoint = Number(match[1]);
  if (codepoint < 0x40 || codepoint > 0x7e) return bytes;
  mem.view().setUint8(mem.scratch, 0);
  check(mem.x.ghostty_terminal_get(terminal, mem.e.GhosttyTerminalData.KITTY_KEYBOARD_FLAGS, mem.scratch), "kitty keyboard flags");
  if (mem.view().getUint8(mem.scratch) !== 0) return bytes;
  return Uint8Array.of(codepoint & 0x1f);
}

/**
 * The bytes a mouse event sends (GhosttyEngine.encodeMouse); `coder` is the engine's mouse encoder and event, `cell`
 * the cell size it was given and `grid` the grid it has now.
 */
export function encodeMouse(
  mem: EngineMemory, terminal: number, coder: Coder, cell: { cellW: number; cellH: number }, grid: () => { cols: number; rows: number }, mouse: EngineMouse,
): Uint8Array {
  const x = mem.x;
  if (!coder.encoder) coder.encoder = mem.handle((out) => x.ghostty_mouse_encoder_new(0, out), "mouse_encoder_new");
  if (!coder.event) coder.event = mem.handle((out) => x.ghostty_mouse_event_new(0, out), "mouse_event_new");
  const encoder = coder.encoder, event = coder.event;
  x.ghostty_mouse_encoder_setopt_from_terminal(encoder, terminal);
  // the encoder takes surface pixels: a pane-local cell is its top-left pixel
  const cellW = Math.max(1, cell.cellW), cellH = Math.max(1, cell.cellH);
  const { cols, rows } = grid();
  const dv = mem.view();
  const size = mem.scratch + AT.mouseSize, s = mem.f.GhosttyMouseEncoderSize;
  dv.setUint32(size + s.size, mem.module.sizes.GhosttyMouseEncoderSize, true);
  dv.setUint32(size + s.screen_width, cols * cellW, true);
  dv.setUint32(size + s.screen_height, rows * cellH, true);
  dv.setUint32(size + s.cell_width, cellW, true);
  dv.setUint32(size + s.cell_height, cellH, true);
  for (const padding of [s.padding_top, s.padding_bottom, s.padding_left, s.padding_right]) dv.setUint32(size + padding, 0, true);
  x.ghostty_mouse_encoder_setopt(encoder, mem.e.GhosttyMouseEncoderOption.SIZE, size);
  x.ghostty_mouse_event_set_action(event, mem.e.GhosttyMouseAction[MOUSE_ACTIONS[mouse.action]]);
  if (mouse.button) x.ghostty_mouse_event_set_button(event, mem.e.GhosttyMouseButton[MOUSE_BUTTONS[mouse.button]]);
  else x.ghostty_mouse_event_clear_button(event);
  x.ghostty_mouse_event_set_mods(event, modsBits(mouse.mods));
  const position = mem.scratch + AT.mousePosition, p = mem.f.GhosttyMousePosition;
  dv.setFloat32(position + p.x, mouse.col * cellW, true);
  dv.setFloat32(position + p.y, mouse.row * cellH, true);
  x.ghostty_mouse_event_set_position(event, position);
  return encoded(mem, (out, cap, outLen) => x.ghostty_mouse_encoder_encode(encoder, event, out, cap, outLen), "mouse encode");
}

/** A paste as the program should receive it, bracketed when it turned mode 2004 on (GhosttyEngine.encodePaste). */
export function encodePaste(mem: EngineMemory, bracketedPaste: boolean, text: string): Uint8Array {
  const x = mem.x;
  const bracketed = bracketedPaste ? 1 : 0;
  const data = UTF8_ENC.encode(text);
  const input = mem.allocate(Math.max(1, data.length), "a paste");
  try {
    new Uint8Array(x.memory.buffer, input, data.length).set(data);
    return encoded(mem, (out, cap, outLen) => x.ghostty_paste_encode(input, data.length, bracketed, out, cap, outLen), "paste encode");
  } finally {
    x.ghostty_wasm_free(input, Math.max(1, data.length));
  }
}
