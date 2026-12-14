import type { TerminalInputModes } from "../terminalInput/input.ts";
import type { ParserHooks } from "./hooks.ts";
import type { GhosttyVt } from "./vt.ts";

type EngineModes = ReturnType<GhosttyVt["modes"]>;

const MOUSE_PROTOCOL = { none: "none", x10: "x10", normal: "vt200", button: "drag", any: "any" } as const;
const MOUSE_ENCODING = { x10: "default", utf8: "default", urxvt: "default", sgr: "sgr", sgrPixels: "sgrPixels" } as const;
/** xterm's names for the mouse modes, which the mount compares against */
export const TRACKING_NAME = { none: "none", x10: "x10", normal: "vt200", button: "drag", any: "any" } as const;

/** the program's modes as xterm's `modes` names them; xterm's defaults before the engine is in (`modes` null) */
export function xtermModes(modes: EngineModes | null) {
  return {
    mouseTrackingMode: modes ? TRACKING_NAME[modes.mouse] : "none" as const,
    bracketedPasteMode: modes?.bracketedPaste ?? false,
    synchronizedOutputMode: modes?.syncOutput ?? false,
    applicationCursorKeysMode: modes?.appCursor ?? false,
    applicationKeypadMode: modes?.appKeypad ?? false,
    sendFocusMode: modes?.focusReports ?? false,
  };
}

/** the program's mode requests the terminal answers itself, as xterm does; `focused` is null before there is a textarea */
export function answerModesAsXterm(parser: ParserHooks, focused: () => boolean | null, reply: (data: string) => void): void {
  // the input layer encodes keys as xterm does, which knows no Kitty keyboard protocol: a program's request for it is
  // not taken, nor its question answered, so the program goes on with the keys it gets (as under xterm)
  for (const prefix of [">", "<", "=", "?"]) parser.registerCsiHandler({ prefix, final: "u" }, () => true);
  // focus reports turned on are answered at once with where the focus is, as xterm answers them
  parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
    const focus = params.includes(1004) ? focused() : null;
    if (focus !== null) reply(focus ? "\x1b[I" : "\x1b[O");
    return false;
  });
}

/** the modes the input layer encodes keys, pastes and mouse reports by */
export function inputModes(modes: EngineModes | null): TerminalInputModes {
  return {
    applicationCursorKeys: modes?.appCursor ?? false,
    applicationKeypad: modes?.appKeypad ?? false,
    bracketedPaste: modes?.bracketedPaste ?? false,
    sendFocus: modes?.focusReports ?? false,
    mouseProtocol: modes ? MOUSE_PROTOCOL[modes.mouse] : "none",
    mouseEncoding: modes ? MOUSE_ENCODING[modes.mouseFormat] : "default",
    alternateScreen: modes?.altScreen ?? false,
  };
}
