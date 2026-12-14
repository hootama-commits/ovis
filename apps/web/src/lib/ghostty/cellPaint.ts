import { isBoxGlyph } from "../terminalBoxGlyphs.ts";
import { dimmedColor, readableColor } from "../terminalFold.ts";
import type { RendererStyle } from "./renderer.ts";
import { STYLE_FAINT, STYLE_INVERSE, STYLE_INVISIBLE, type GhosttyColors, type GhosttyRun } from "./vt.ts";

/** Powerline glyphs drawn in their own colour whatever the contrast (xterm's isPowerlineGlyph) */
const POWERLINE_GLYPH = /^[\ue0a4-\ue0d6]$/u;

export function keepsGlyphColor(glyph: string): boolean {
  return isBoxGlyph(glyph) || POWERLINE_GLYPH.test(glyph);
}

export function cellPaint(
  run: Pick<GhosttyRun, "fg" | "bg" | "flags">,
  selected: boolean,
  { theme, minimumContrastRatio }: Pick<RendererStyle, "theme" | "minimumContrastRatio">,
  colors: Pick<GhosttyColors, "foreground" | "background">,
) {
  let fg = run.fg, bg = run.bg;
  const flags = run.flags;
  if (flags & STYLE_INVERSE) [fg, bg] = [bg ?? colors.background, fg ?? colors.foreground];
  // the selection is drawn under the rows (terminal.ts): a selected cell leaves its background out so it shows, and its
  // text is made readable on it, as xterm's rows make it
  const under = selected ? theme?.selectionBackground ?? colors.background : bg ?? colors.background;
  const drawn = fg;
  if (fg !== null || bg !== null || selected) {
    const ink = fg ?? colors.foreground;
    const readable = readableColor(ink, under, minimumContrastRatio);
    if (fg !== null || readable !== ink) fg = readable;
  }
  const ink = (colour: string | null): string | null => {
    if (flags & STYLE_INVISIBLE) return "transparent";
    if (flags & STYLE_FAINT) return dimmedColor(colour ?? colors.foreground, under, minimumContrastRatio);
    return colour;
  };
  return { background: selected ? null : bg, foreground: fg, original: drawn ?? colors.foreground, fgAdjusted: fg !== drawn, ink };
}
