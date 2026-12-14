/** What the terminal screen draws over the panes: the mode bar, fields, toasts, help, the context menu, worktrees, the picker, the switcher and the menu. */
import { defaultCheckoutPath } from "../../../packages/hc/worktrees.ts";
import { knownStatus } from "../../../packages/protocol/attention.ts";
import type { CoreView } from "../core/world.ts";
import { STYLE_BOLD, type WrittenColor } from "../emulator/index.ts";
import { focused } from "../model/focus.ts";
import { HELP_KEY_COLUMNS, helpLines, helpNotes, helpSize, helpTop, helpWindow } from "../model/help.ts";
import { type ModeBar, modeBar } from "../model/hints.ts";
import { MENU_ENTRIES } from "../model/menu.ts";
import { type Field, type Overlay, pickerList, worktreeList } from "../model/overlays.ts";
import { chosenAt, chosenHeading } from "../model/picker.ts";
import type { ModelState } from "../model/reduce.ts";
import { STRINGS } from "../strings.ts";
import type { Rect, Regions } from "./geometry.ts";
import type { Canvas, Part, Scene } from "./paint.ts";
import { RAIL_COLUMNS } from "./screen.ts";
import { type Colors, widthOf, sidebarHalves, panel, fillSpan, printFit, UNDERLINE, STATE_LOOK, SWITCH_COLUMNS, dialogRect, printRight, windowStart, DIALOG_MARGIN, type ChromeInput, buttonsCentred, drawButton } from "./chrome-draw.ts";

const MODE_LABELS = {
  prefix: STRINGS.modePrefix,
  locked: STRINGS.modeLocked,
  navigate: STRINGS.modeNavigate,
  resize: STRINGS.modeResize,
  copy: STRINGS.modeCopy,
} as const;

const modeBadge = (mode: keyof typeof MODE_LABELS) => ` ${MODE_LABELS[mode]} `;

/** where the copy search field starts in the bar: after the badge and its marker */
const COPY_QUERY_START = 8;

/** the copy search's footer shows from a bar this wide */
const COPY_FOOTER_COLUMNS = 50;

/**
 * The mode bar, over the panes' last row: outside terminal mode the mode's badge and its hints, cut at the bar's edge;
 * herdr-core out of reach, or a prefix or detach no key reaches, shows an error badge and its reason; copy mode's
 * search its field. Otherwise none in terminal mode. A notice is the toast's alone (herdr's bar repeats none).
 */
function modeBarPart(input: ChromeInput, colors: Colors): { overlay: Part; input: Scene["input"] } | null {
  const { regions, state, link } = input;
  const rect = regions.modeBar;
  if (rect.width <= 0) return null;
  const bar: ModeBar | null = modeBar(state, input.copyLook);
  const offline = link.online ? null : STRINGS.offlineDetail(link.code);
  const unreachable = state.keymap.notes.filter((note) => note.code === "prefix_unreachable" || note.code === "detach_unreachable").map((note) => note.code);
  // as herdr's bar shows for an error in terminal mode too, a prefix or detach no key reaches keeps the bar up
  if (bar === null && offline === null && unreachable.length === 0) return null;
  const query = state.mode.name === "copy" && state.mode.phase === "query" ? fieldView(state.mode.field, Math.max(1, rect.width - COPY_QUERY_START - (rect.width >= COPY_FOOTER_COLUMNS ? widthOf(STRINGS.copySearchFooter) : 0))) : null;
  const overlay: Part = {
    key: "mode", rect, version: 0,
    draw(canvas) {
      const base = canvas.style({ fg: colors.textDim, bg: colors.bgPanel });
      const key = canvas.style({ fg: colors.accent, bg: colors.bgPanel, flags: STYLE_BOLD });
      const badge = (mode: keyof typeof MODE_LABELS | "error") => canvas.style({ fg: colors.primaryText, bg: mode === "resize" ? colors.statusWorking : mode === "locked" || mode === "error" ? colors.statusBlocked : colors.accent, flags: STYLE_BOLD });
      canvas.fill(base);
      const row = rect.y;
      const end = rect.x + rect.width;
      let x = rect.x;
      const write = (text: string, style: number) => { if (x < end) x = printFit(canvas, x, row, text, end - x, style); };
      if (offline !== null) {
        write(` ${STRINGS.errorBadge} `, badge("error"));
        write(` ${offline}`, base);
        return;
      }
      if (bar === null) {
        write(` ${STRINGS.errorBadge} `, badge("error"));
        for (const code of unreachable) write(` [${code}]`, canvas.style({ fg: colors.dangerText, bg: colors.bgPanel, flags: STYLE_BOLD }));
        return;
      }
      if (query !== null) {
        write(modeBadge("copy"), badge("copy"));
        if (rect.width >= COPY_QUERY_START) canvas.put(rect.x + COPY_QUERY_START - 1, row, "/", 1, key);
        printFit(canvas, rect.x + COPY_QUERY_START, row, query.text, end - rect.x - COPY_QUERY_START, canvas.style({ fg: colors.text, bg: colors.bgPanel }));
        if (rect.width >= COPY_FOOTER_COLUMNS) printRight(canvas, rect, row, STRINGS.copySearchFooter, base);
        return;
      }
      write(modeBadge(bar.mode), badge(bar.mode));
      // a tap on the LOCKED badge unlocks: a keyboard that cannot type the unlock chord has no other way
      if (bar.mode === "locked") canvas.hit({ x: rect.x, y: row, width: Math.min(widthOf(modeBadge("locked")), rect.width), height: 1 }, "lock");
      for (const code of unreachable) write(` [${code}]`, canvas.style({ fg: colors.dangerText, bg: colors.bgPanel, flags: STYLE_BOLD }));
      write(bar.lead, base);
      bar.hints.forEach((hint, at) => {
        if (at > 0) write("  ", base);
        if (hint.key !== "") {
          write(hint.key, key);
          write(" ", base);
        }
        write(STRINGS.modeHints[hint.label], base);
      });
      const notice = input.copying?.searchNotice ?? (state.mode.name === "copy" && state.mode.phase === "hints" && input.copying?.hints.length === 0 ? "copy_no_hints" : null);
      if (notice !== null) write(`  ${notice === "copy_no_hints" ? STRINGS.copyNoHints : STRINGS.noticeText(notice, {})}`, base);
    },
  };
  const cursor = query === null ? null : { col: rect.x + COPY_QUERY_START + query.cursor, row: rect.y };
  return { overlay, input: cursor };
}

/** The part of a text field shown in `width` columns, scrolled so the cursor stays in view, and the cursor's column in it. */
function fieldView(field: Field, width: number): { text: string; cursor: number } {
  const before = widthOf(field.graphemes.slice(0, field.cursor).join(""));
  let skip = 0;
  let skipped = 0;
  while (skip < field.graphemes.length && before - skipped > width - 1) skipped += widthOf(field.graphemes[skip++]!);
  return { text: field.graphemes.slice(skip).join(""), cursor: before - skipped };
}

/** The buttons of a dialog: each one's text, its look and what a tap on it does. */
interface DialogButton { readonly text: string; readonly width: number; readonly main: "accent" | "danger" | null; readonly hit: string }

function drawButtons(canvas: Canvas, inner: Rect, buttons: readonly DialogButton[], off: number, colors: Colors): void {
  const rects = buttonsCentred(inner, buttons.map((one) => one.width), 2, off);
  buttons.forEach((one, at) => {
    const rect = rects[at]!;
    const style = one.main === null
      ? canvas.style({ fg: colors.text, bg: colors.bgHover, flags: STYLE_BOLD })
      : canvas.style({ fg: colors.primaryText, bg: one.main === "danger" ? colors.statusBlocked : colors.accent, flags: STYLE_BOLD });
    drawButton(canvas, rect, one.text, style);
    canvas.hit(rect, one.hit);
  });
}

const FIELD_BUTTONS: readonly DialogButton[] = [
  { text: STRINGS.saveButton, width: 8, main: "accent", hit: "accept" },
  { text: STRINGS.clearButton, width: 10, main: null, hit: "clear" },
  { text: STRINGS.cancelButton, width: 12, main: null, hit: "close" },
];

/** A dialog with its title, one text field across it and its buttons under the field; the field's cell takes typing. */
function fieldOverlay(width: number, height: number, title: string, field: Field, colors: Colors): { overlay: Part; input: Scene["input"] } | null {
  const rect = dialogRect(width, height, 56, 7);
  if (!rect) return null;
  const room = Math.max(1, rect.width - 3);
  const view = fieldView(field, room);
  const overlay: Part = {
    key: "overlay:text", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.accent, colors);
      if (inner.width <= 0 || inner.height <= 0) return;
      printFit(canvas, inner.x, inner.y, title, inner.width, canvas.style({ fg: colors.text, bg: colors.bgPanel, flags: STYLE_BOLD }));
      if (inner.height > 2) {
        const style = canvas.style({ fg: colors.text, bg: colors.bgHover });
        fillSpan(canvas, inner.x, inner.y + 2, inner.width, style);
        printFit(canvas, inner.x + 1, inner.y + 2, view.text, inner.width - 1, style);
      }
      drawButtons(canvas, inner, FIELD_BUTTONS, 3, colors);
    },
  };
  return { overlay, input: { col: rect.x + 2 + view.cursor, row: rect.y + 3 } };
}

/**
 * herdr's New worktree: the branch to make (herdr's suggestion, edited in place) and the folder the checkout goes to
 * (`<home>/.herdr/worktrees/<repository>/<branch, slashes as dashes>`, the server's own default), then create and open.
 */
function newWorktreePart(width: number, height: number, field: Field, repo: string, colors: Colors): { overlay: Part; input: Scene["input"] } | null {
  const rect = dialogRect(width, height, 68, 12);
  if (!rect) return null;
  const room = Math.max(1, rect.width - 3);
  const view = fieldView(field, room);
  const overlay: Part = {
    key: "overlay:text", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.accent, colors);
      if (inner.width <= 0 || inner.height <= 0) return;
      const style = (fg: WrittenColor, flags = 0, bg: WrittenColor = colors.bgPanel) => canvas.style({ fg, bg, flags });
      printFit(canvas, inner.x, inner.y, STRINGS.newWorktreeTitle, inner.width, style(colors.text, STYLE_BOLD));
      printFit(canvas, inner.x, inner.y + 2, ` ${STRINGS.newWorktreeBranch}`, inner.width, style(colors.textDim));
      fillSpan(canvas, inner.x, inner.y + 3, inner.width, style(colors.text, 0, colors.bgHover));
      printFit(canvas, inner.x + 1, inner.y + 3, view.text, inner.width - 1, style(colors.text, 0, colors.bgHover));
      printFit(canvas, inner.x, inner.y + 5, ` ${STRINGS.newWorktreeCheckout}`, inner.width, style(colors.textDim));
      printFit(canvas, inner.x, inner.y + 6, ` ${defaultCheckoutPath(repo, field.graphemes.join(""))}`, inner.width, style(colors.text));
      drawButtons(canvas, inner, [
        { text: STRINGS.newWorktreeButton, width: 20, main: "accent", hit: "accept" },
        { text: STRINGS.cancelButton, width: 12, main: null, hit: "close" },
      ], 9, colors);
    },
  };
  return { overlay, input: { col: rect.x + 2 + view.cursor, row: rect.y + 4 } };
}

/** herdr's Delete worktree checkout...: the folder that goes, and what stays, before anything is removed. */
function removeWorktreePart(width: number, height: number, path: string, colors: Colors): Part | null {
  const rect = dialogRect(width, height, 72, 10);
  // Both the question and the checkout row must fit inside the border.
  if (!rect || rect.height < 5 || rect.width < widthOf(` ${STRINGS.removeWorktreeTitle}`) + 2) return null;
  return {
    key: "overlay:confirm", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.statusBlocked, colors);
      if (inner.width <= 0 || inner.height <= 0) return;
      const style = (fg: WrittenColor, flags = 0) => canvas.style({ fg, bg: colors.bgPanel, flags });
      printFit(canvas, inner.x, inner.y, ` ${STRINGS.removeWorktreeTitle}`, inner.width, style(colors.statusBlocked, STYLE_BOLD));
      printFit(canvas, inner.x, inner.y + 1, ` ${STRINGS.removeWorktreeFolder}`, inner.width, style(colors.text));
      printFit(canvas, inner.x, inner.y + 2, ` ${path}`, inner.width, style(colors.text));
      printFit(canvas, inner.x, inner.y + 3, ` ${STRINGS.removeWorktreeKept}`, inner.width, style(colors.text));
      drawButtons(canvas, inner, [
        { text: STRINGS.removeWorktreeButton, width: 18, main: "danger", hit: "accept" },
        { text: STRINGS.cancelButton, width: 12, main: null, hit: "close" },
      ], 7, colors);
    },
  };
}

/** The copy feedback: a three-row box at the bottom centre of the panes, its mark and the notice in it. */
function copyToastPart(panes: Rect, text: string, colors: Colors): Part | null {
  const line = `${STRINGS.toastMark} ${text}`;
  const width = Math.min(panes.width, widthOf(line) + 2);
  if (width < 4 || panes.height < 3) return null;
  const rect: Rect = { x: panes.x + Math.floor((panes.width - width) / 2), y: panes.y + panes.height - 3, width, height: 3 };
  return {
    key: "toast:copy", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.statusDone, colors);
      if (inner.width <= 0) return;
      const col = printFit(canvas, inner.x, inner.y, STRINGS.toastMark, inner.width, canvas.style({ fg: colors.statusDone, bg: colors.bgPanel }));
      printFit(canvas, col + 1, inner.y, text, inner.x + inner.width - col - 1, canvas.style({ fg: colors.text, bg: colors.bgPanel, flags: STYLE_BOLD }));
    },
  };
}

/** Every other notice: a box at the top right of the screen, the newest three. */
function toastPart(width: number, height: number, notices: ModelState["notices"], colors: Colors): Part | null {
  if (notices.length === 0 || width < 16 || height < 3) return null;
  const glyph = (notice: ModelState["notices"][number]) => notice.calm ? STRINGS.glyphIdle : STRINGS.glyphBlocked;
  const lines = notices.slice(-3).map((notice) => `${glyph(notice)} ${STRINGS.noticeText(notice.code, notice.data)}`);
  const toastWidth = Math.min(width, Math.max(20, Math.max(...lines.map((line) => widthOf(line))) + 4));
  const toastHeight = Math.min(height, lines.length + 2);
  const rect: Rect = { x: width - toastWidth, y: Math.min(1, height - toastHeight), width: toastWidth, height: toastHeight };
  return {
    key: "toast", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.notice, colors);
      const text = canvas.style({ fg: colors.text, bg: colors.bgPanel });
      lines.forEach((line, at) => {
        if (at < inner.height) printFit(canvas, inner.x + 1, inner.y + at, line, Math.max(0, inner.width - 2), text, true);
      });
    },
  };
}

/**
 * herdr's help (apps/tui/model/help.ts): its dialog, the title and the close button on its first row, the filter row, a
 * window of the lines (headings in the accent, a command's keys bold in mauve before its words), a scrollbar over that
 * window while there is more than it shows, and the keys at its foot. The screen behind it is dimmed.
 */
function helpPart(width: number, height: number, state: ModelState, help: Extract<Overlay, { kind: "help" }>, colors: Colors): { overlay: Part; input: Scene["input"] } | null {
  const size = helpSize(width, height);
  const rect = dialogRect(width, height, size.width, size.height);
  if (!rect) return null;
  const lines = helpLines(state.keymap, helpNotes(state.keymap), help.filter.graphemes.join(""), rect.width);
  const view = helpWindow(height);
  const top = helpTop(lines.length, view, help.scroll);
  const filter = help.filtering || help.filter.graphemes.length > 0 ? fieldView(help.filter, Math.max(1, rect.width - 5)) : null;
  const overlay: Part = {
    key: "overlay:help", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.accent, colors);
      if (inner.width <= 0 || inner.height <= 0) return;
      const panelStyle = (fg: WrittenColor, flags = 0) => canvas.style({ fg, bg: colors.bgPanel, flags });
      const dim = panelStyle(colors.textDim);
      printFit(canvas, inner.x, inner.y, STRINGS.helpTitle, inner.width, panelStyle(colors.text, STYLE_BOLD));
      const button = help.filtering ? STRINGS.helpBack : STRINGS.helpClose;
      const close = Math.min(widthOf(button), inner.width);
      const closeAt = inner.x + inner.width - close;
      printFit(canvas, closeAt, inner.y, button, close, canvas.style({ fg: colors.primaryText, bg: colors.accent, flags: STYLE_BOLD }));
      canvas.hit({ x: closeAt, y: inner.y, width: close, height: 1 }, "close");
      if (inner.height > 1) {
        if (filter === null) printFit(canvas, inner.x, inner.y + 1, STRINGS.helpFilterHint, inner.width, dim);
        else {
          printFit(canvas, inner.x, inner.y + 1, ` / ${filter.text}`, inner.width, panelStyle(colors.text));
        }
      }
      const first = inner.y + 3;
      const room = Math.max(0, inner.width - 1);
      lines.slice(top, top + view).forEach((line, at) => {
        const y = first + at;
        if (y >= inner.y + inner.height - 2) return;
        switch (line.kind) {
          case "heading":
            printFit(canvas, inner.x, y, ` ${line.text}`, room, panelStyle(colors.accent, STYLE_BOLD));
            return;
          case "command": {
            // filtered, the words follow the keys after one blank; otherwise they stand in their own column
            const keys = filter === null ? HELP_KEY_COLUMNS : Math.min(room, widthOf(` ${line.keys} `));
            printFit(canvas, inner.x, y, ` ${line.keys} `, Math.min(room, keys), panelStyle(colors.statusWorking, STYLE_BOLD));
            printFit(canvas, inner.x + keys, y, line.text, Math.max(0, room - keys), panelStyle(colors.text));
            return;
          }
          case "more":
            printFit(canvas, inner.x, y, line.text, room, panelStyle(colors.text));
            return;
          case "note":
            printFit(canvas, inner.x, y, ` ${line.text}`, room, panelStyle(line.warn ? colors.dangerText : colors.notice, line.warn ? STYLE_BOLD : 0), true);
            return;
          case "blank":
            return;
        }
      });
      // the scrollbar while there is more than the window shows: herdr's thumb is a lighter grey than its track, and the
      // theme has one dim text for both, so the thumb shows no place of its own
      if (lines.length > view) for (let at = 0; at < view && first + at < inner.y + inner.height - 2; at++) canvas.put(inner.x + inner.width - 1, first + at, "▐", 1, dim);
      printFit(canvas, inner.x, inner.y + inner.height - 1, help.filtering ? STRINGS.helpFilterFooter : STRINGS.helpFooter, inner.width, dim);
    },
  };
  return { overlay, input: help.filtering && filter !== null ? { col: rect.x + 4 + filter.cursor, row: rect.y + 2 } : "overlay" };
}

/** The overlays of one frame: the notices, the mode bar, and the overlay on top of the stack. */
export function buildOverlays(input: ChromeInput, colors: Colors): { overlays: Part[]; input: Scene["input"]; dim: boolean } {
  const { state, world, regions } = input;
  const { width, height } = regions.screen;
  const overlays: Part[] = [];
  let sceneInput: Scene["input"] = null;
  const bar = modeBarPart(input, colors);
  if (bar) {
    overlays.push(bar.overlay);
    if (bar.input !== null) sceneInput = bar.input;
  }
  if (state.mode.name !== "copy") {
    const copied = state.notices.at(-1);
    const copyToast = copied?.code === "copied" ? copyToastPart(regions.panes, STRINGS.noticeText("copied", copied.data), colors) : null;
    if (copyToast) overlays.push(copyToast);
    const toast = toastPart(width, height, state.notices.filter((notice) => notice.code !== "copied"), colors);
    if (toast) overlays.push(toast);
  }
  const top: Overlay | undefined = state.overlays.at(-1);
  if (!top) return { overlays, input: sceneInput, dim: false };
  switch (top.kind) {
    case "help": {
      const help = helpPart(width, height, state, top, colors);
      return { overlays: help ? [...overlays, help.overlay] : overlays, input: help?.input ?? "overlay", dim: true };
    }
    case "text": {
      if (top.purpose === "create_worktree") {
        const made = newWorktreePart(width, height, top.field, top.repo ?? "", colors);
        return { overlays: made ? [...overlays, made.overlay] : overlays, input: made?.input ?? "overlay", dim: true };
      }
      const title = top.purpose === "rename_workspace" ? STRINGS.textRenameWorkspace
        : top.purpose === "rename_tab" ? STRINGS.textRenameTab
          : top.purpose === "rename_pane" ? STRINGS.textRenamePane
            : STRINGS.textNewTab;
      const field = fieldOverlay(width, height, title, top.field, colors);
      return { overlays: field ? [...overlays, field.overlay] : overlays, input: field?.input ?? "overlay", dim: true };
    }
    case "confirm": {
      if (top.purpose === "remove_worktree") {
        const checkout = top.worktree?.checkout;
        const asked = checkout ? removeWorktreePart(width, height, checkout.path, colors) : null;
        return { overlays: asked ? [...overlays, asked] : overlays, input: "overlay", dim: true };
      }
      const rect = dialogRect(width, height, 64, 6);
      if (!rect) return { overlays, input: "overlay", dim: true };
      const workspace = state.world.workspaces.find((one) => one.id === top.target.id);
      const name = workspace?.name || top.target.id;
      const panes = top.purpose === "close_group" ? top.seen.length : workspace?.tabs.reduce((sum, tab) => sum + tab.panes.length, 0) ?? 0;
      const title = top.purpose === "close_group" ? STRINGS.confirmCloseGroupTitle : STRINGS.confirmCloseTitle;
      const detail = top.purpose === "close_group" ? STRINGS.confirmCloseGroupDetail(name, top.spaces ?? 1, panes) : STRINGS.confirmCloseDetail(name, panes);
      const confirm: Part = {
        key: "overlay:confirm", rect, version: 0,
        draw(canvas) {
          const inner = panel(canvas, rect, colors.statusBlocked, colors);
          if (inner.width <= 0 || inner.height <= 0) return;
          printFit(canvas, inner.x, inner.y, ` ${title}`, inner.width, canvas.style({ fg: colors.statusBlocked, bg: colors.bgPanel, flags: STYLE_BOLD }));
          if (inner.height > 1) printFit(canvas, inner.x, inner.y + 1, ` ${detail}`, inner.width, canvas.style({ fg: colors.text, bg: colors.bgPanel }));
          drawButtons(canvas, inner, [
            { text: STRINGS.confirmButton, width: 13, main: "danger", hit: "accept" },
            { text: STRINGS.cancelButton, width: 12, main: null, hit: "close" },
          ], 3, colors);
        },
      };
      return { overlays: [...overlays, confirm], input: "overlay", dim: true };
    }
    case "goto": {
      const picker = pickerPart(width, height, top, state, world, colors);
      return { overlays: picker ? [...overlays, picker.overlay] : overlays, input: picker?.input ?? "overlay", dim: false };
    }
    case "menu":
      return { overlays: [...overlays, menuPart(regions, top, colors)], input: "overlay", dim: false };
    case "switcher":
      return { overlays: [...overlays, switcherPart(regions, top, state, world, colors)], input: "overlay", dim: false };
    case "context":
      // herdr dims nothing under its right-click menus
      return { overlays: [...overlays, contextPart(width, height, top, colors)], input: "overlay", dim: false };
    case "worktrees": {
      const dialog = worktreesPart(width, height, top, colors);
      return { overlays: dialog ? [...overlays, dialog] : overlays, input: "overlay", dim: true };
    }
  }
}

/** A right-click menu is at least this wide; else its longest entry and four columns. */
const CONTEXT_LEAST = 14;

/**
 * A right-click menu: a box whose top left corner is the pressed cell, moved left and up
 * just enough to fit the screen; an accent frame on the panel, each entry in the first inner column, the chosen one in
 * bold on the accent across the box. Each entry is a click target.
 */
function contextPart(width: number, height: number, menu: Extract<Overlay, { kind: "context" }>, colors: Colors): Part {
  const labels = menu.entries.map((entry) => STRINGS.contextEntries[entry]);
  const boxWidth = Math.min(width, Math.max(CONTEXT_LEAST, ...labels.map((label) => widthOf(label) + 4)));
  const boxHeight = Math.min(height, labels.length + 2);
  const rect = { x: Math.max(0, Math.min(menu.at.x, width - boxWidth)), y: Math.max(0, Math.min(menu.at.y, height - boxHeight)), width: boxWidth, height: boxHeight };
  return {
    key: "overlay:context", rect, version: JSON.stringify([menu.entries, menu.cursor]),
    draw(canvas) {
      const inner = panel(canvas, rect, colors.accent, colors);
      labels.slice(0, inner.height).forEach((label, at) => {
        const y = inner.y + at;
        const chosen = at === menu.cursor;
        const style = chosen ? canvas.style({ fg: colors.primaryText, bg: colors.accent, flags: STYLE_BOLD }) : canvas.style({ fg: colors.text, bg: colors.bgPanel });
        fillSpan(canvas, inner.x, y, inner.width, style);
        printFit(canvas, inner.x, y, label, inner.width, style);
        canvas.hit({ x: inner.x, y, width: inner.width, height: 1 }, `menu:${at}`);
      });
    },
  };
}

/** Open worktree... is this wide at most, and the screen less two columns at each side below that; this tall. */
const WORKTREES_WIDTH = 96;

const WORKTREES_HEIGHT = 12;

/**
 * herdr's Open worktree...: its title, the filter row with the count of checkouts at its right, a rule, then each
 * checkout in two rows, its name (and `open` at the right when a workspace shows it) and its folder, the chosen one on the
 * accent; its keys at the foot. Each checkout is a click target.
 */
function worktreesPart(width: number, height: number, dialog: Extract<Overlay, { kind: "worktrees" }>, colors: Colors): Part | null {
  const rect = dialogRect(width, height, Math.min(WORKTREES_WIDTH, width - 2 * DIALOG_MARGIN.cols), WORKTREES_HEIGHT);
  if (!rect) return null;
  const rows = worktreeList(dialog);
  const field = dialog.searching || dialog.field.graphemes.length > 0 ? fieldView(dialog.field, Math.max(1, rect.width - 5)) : null;
  return {
    key: "overlay:worktrees", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.accent, colors);
      if (inner.width <= 0 || inner.height < 4) return;
      const style = (fg: WrittenColor, flags = 0, bg: WrittenColor = colors.bgPanel) => canvas.style({ fg, bg, flags });
      printFit(canvas, inner.x, inner.y, STRINGS.worktreesTitle, inner.width, style(colors.text, STYLE_BOLD));
      const count = STRINGS.worktreesCount(rows.length);
      const filterRoom = Math.max(0, inner.width - widthOf(count) - 1);
      if (field === null) printFit(canvas, inner.x, inner.y + 1, STRINGS.worktreesFilterHint, filterRoom, style(colors.textDim));
      else printFit(canvas, inner.x, inner.y + 1, ` / ${field.text}`, filterRoom, style(colors.text));
      printRight(canvas, inner, inner.y + 1, count, style(colors.textDim));
      for (let x = inner.x; x < inner.x + inner.width; x++) canvas.put(x, inner.y + 2, "─", 1, style(colors.border));
      const listTop = inner.y + 3;
      const slots = Math.floor(Math.max(0, inner.height - 4) / 2);
      const start = windowStart(rows.length, slots, Math.max(0, dialog.cursor));
      rows.slice(start, start + slots).forEach((row, at) => {
        const index = start + at;
        const chosen = index === dialog.cursor;
        const bg = chosen ? colors.accent : colors.bgPanel;
        const y = listTop + at * 2;
        fillSpan(canvas, inner.x, y, inner.width, style(colors.text, 0, bg));
        fillSpan(canvas, inner.x, y + 1, inner.width, style(colors.text, 0, bg));
        const name = style(chosen ? colors.primaryText : colors.text, STYLE_BOLD, bg);
        const plain = style(chosen ? colors.primaryText : colors.text, 0, bg);
        const openRoom = row.open !== null ? widthOf(STRINGS.worktreesOpen) : 0;
        printFit(canvas, inner.x, y, ` ${row.label}`, Math.max(0, inner.width - openRoom - 1), name);
        if (row.open !== null) printRight(canvas, inner, y, STRINGS.worktreesOpen, plain);
        printFit(canvas, inner.x, y + 1, ` ${row.path}`, inner.width, style(chosen ? colors.primaryText : colors.textDim, 0, bg));
        canvas.hit({ x: inner.x, y, width: inner.width, height: 2 }, `menu:${index}`);
      });
      drawButtons(canvas, inner, [
        { text: STRINGS.worktreesOpenButton, width: widthOf(STRINGS.worktreesOpenButton), main: "accent", hit: "accept" },
        { text: STRINGS.cancelButton, width: 12, main: null, hit: "close" },
      ], inner.height - 1, colors);
    },
  };
}

/** A place's state, as the sidebar marks it: a workspace's and a tab's roll-up, an agent's own. */
/** The agent and state columns of a picker row, counted from its right end: herdr's widths. */
const PICKER_STATE_COLUMNS = 11;

const PICKER_AGENT_COLUMNS = 12;

/** The picker shows its state column from this inner width (herdr's did at 74 columns, not at 58). */
const PICKER_STATE_FROM = 70;

/** The picker's foot: the chosen terminal's path, its folder, and the keys. */
const PICKER_FOOT_ROWS = 3;

/**
 * herdr's picker: the screen less its margins, ` Go to ` on its top border; the search row (its hint, or what is
 * searched) with the count of terminals at its right, a rule, then each workspace's name and its terminals beneath it,
 * `├─` and `└─`, `◆` on the one in front, its state mark and its name (its tab's name and its number in the tab when
 * the tab holds several), and two columns at the right: its agent or `terminal`, and when the box is wide its state or
 * `shell`. The chosen row
 * is the accent across the box; the foot shows its path, its folder and the keys. Each row is a click target.
 */
function pickerPart(width: number, height: number, picker: Extract<Overlay, { kind: "goto" }>, state: ModelState, world: CoreView, colors: Colors): { overlay: Part; input: Scene["input"] } | null {
  const rect = dialogRect(width, height, width, height);
  if (!rect) return null;
  const matches = pickerList(picker);
  const chosen = chosenAt(matches, picker.chosen);
  const front = focused(state.world, state.focus).pane?.id ?? null;
  const panes = new Map(state.world.workspaces.flatMap((workspace) => workspace.tabs.flatMap((tab) => tab.panes.map((pane, at) => [pane.id, { workspace, tab, pane, at }] as const))));
  const field = picker.searching || picker.field.graphemes.length > 0 ? fieldView(picker.field, Math.max(1, rect.width - 5)) : null;
  const overlay: Part = {
    key: "overlay:goto", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.accent, colors);
      if (inner.width <= 0 || inner.height <= 0) return;
      const style = (fg: WrittenColor, flags = 0) => canvas.style({ fg, bg: colors.bgPanel, flags });
      printFit(canvas, rect.x + 1, rect.y, `─ ${STRINGS.gotoTitle} `, Math.max(0, rect.width - 2), style(colors.accent));
      const count = STRINGS.pickerCount(matches.length);
      // the count stands whole at the right; the search row is cut a column before it
      const searchRoom = Math.max(0, inner.width - widthOf(count) - 1);
      if (field === null) printFit(canvas, inner.x, inner.y, STRINGS.pickerSearchHint, searchRoom, style(colors.textDim));
      else printFit(canvas, inner.x, inner.y, ` / ${field.text}`, searchRoom, style(colors.text));
      printRight(canvas, inner, inner.y, count, style(colors.textDim));
      if (inner.height < 2) return;
      for (let x = inner.x; x < inner.x + inner.width; x++) canvas.put(x, inner.y + 1, "─", 1, style(colors.border));
      const listTop = inner.y + 2;
      const listRows = Math.max(0, inner.height - 2 - PICKER_FOOT_ROWS);
      const rows: ({ kind: "workspace"; name: string } | { kind: "pane"; index: number })[] = [];
      matches.forEach((place, index) => {
        if (index === 0 || matches[index - 1]!.workspace !== place.workspace) rows.push({ kind: "workspace", name: panes.get(place.id)?.workspace.name ?? place.workspace });
        rows.push({ kind: "pane", index });
      });
      const chosenRow = rows.findIndex((row) => row.kind === "pane" && row.index === chosen);
      const start = windowStart(rows.length, listRows, Math.max(0, chosenRow));
      const end = inner.x + inner.width;
      // with no state column, the agent column takes the last eleven columns
      const stateAt = inner.width >= PICKER_STATE_FROM ? end - PICKER_STATE_COLUMNS : end;
      const agentAt = stateAt < end ? stateAt - PICKER_AGENT_COLUMNS : end - PICKER_STATE_COLUMNS;
      rows.slice(start, start + listRows).forEach((row, at) => {
        const y = listTop + at;
        if (row.kind === "workspace") {
          const first = rows.slice(start + at + 1).find((next): next is { kind: "pane"; index: number } => next.kind === "pane");
          const heading = first ? matches[first.index]!.workspace : null;
          const picked = heading !== null && chosenHeading(picker.chosen) === heading;
          const look = picked ? canvas.style({ fg: colors.primaryText, bg: colors.accent, flags: STYLE_BOLD }) : style(colors.text, STYLE_BOLD);
          if (picked) fillSpan(canvas, inner.x, y, inner.width, look);
          printFit(canvas, inner.x, y, ` ${row.name}`, inner.width, look);
          if (first) canvas.hit({ x: inner.x, y, width: inner.width, height: 1 }, `menu:h${first.index}`);
          return;
        }
        const place = matches[row.index]!;
        const found = panes.get(place.id);
        const summary = world.panes.get(place.id);
        const last = row.index === matches.length - 1 || matches[row.index + 1]!.workspace !== place.workspace;
        const picked = row.index === chosen;
        const look = STATE_LOOK[knownStatus(summary?.status)];
        const name = found ? (found.tab.panes.length > 1 ? `${found.tab.name} · ${found.pane.name || place.id} · ${found.at + 1}` : found.pane.name || found.tab.name || place.id) : place.id;
        const pick = canvas.style({ fg: colors.primaryText, bg: colors.accent, flags: STYLE_BOLD });
        const cell = (fg: WrittenColor) => picked ? pick : style(fg);
        if (picked) fillSpan(canvas, inner.x, y, inner.width, pick);
        let col = printFit(canvas, inner.x, y, " ", 1, cell(colors.text));
        col = printFit(canvas, col, y, last ? "└─" : "├─", end - col, cell(colors.textDim));
        col = printFit(canvas, col, y, " ", end - col, cell(colors.text));
        if (place.id === front) col = printFit(canvas, col, y, `${STRINGS.pickerFront} `, end - col, cell(colors.text));
        col = printFit(canvas, col, y, look.glyph, end - col, cell(colors[look.role]));
        printFit(canvas, col, y, ` ${name}`, Math.max(0, agentAt - col), cell(colors.text), true);
        printFit(canvas, agentAt, y, summary?.agent ?? STRINGS.pickerTerminal, PICKER_AGENT_COLUMNS, cell(colors.textDim));
        if (stateAt < end) printFit(canvas, stateAt, y, summary?.agent ? look.word : STRINGS.pickerShell, PICKER_STATE_COLUMNS, cell(colors.textDim));
        canvas.hit({ x: inner.x, y, width: inner.width, height: 1 }, `menu:${row.index}`);
      });
      const foot = inner.y + inner.height - PICKER_FOOT_ROWS;
      const picked = chosen >= 0 ? panes.get(matches[chosen]!.id) : undefined;
      if (picked) {
        printFit(canvas, inner.x, foot, ` ${picked.workspace.name} / ${picked.tab.name} / ${picked.pane.id}`, inner.width, style(colors.textDim));
        printFit(canvas, inner.x, foot + 1, ` ${world.panes.get(picked.pane.id)?.folder ?? ""}`, inner.width, style(colors.textDim));
      }
      printFit(canvas, inner.x, foot + 2, picker.searching ? STRINGS.pickerSearchFooter : STRINGS.pickerFooter, inner.width, style(colors.textDim));
    },
  };
  return { overlay, input: picker.searching && field !== null ? { col: rect.x + 4 + field.cursor, row: rect.y + 1 } : "overlay" };
}

/** One row of the switcher: its pieces of text, its background, and the entry a tap on it chooses. */
interface SwitcherLine { readonly pieces: readonly (readonly [text: string, fg: WrittenColor, flags: number])[]; readonly bg: WrittenColor; readonly entry: number | null }

/**
 * herdr's switcher (switcher.ts), over the whole narrow screen: its title, the close button at the right of its first two
 * rows, a rule, then its sections, each under an underlined heading: the agents (each on two rows: its state mark, the PC
 * and its workspace, then its tab, its state and its name, in the screen's order), the workspaces (its state mark,
 * the PC and its name, then what runs in its shown pane and its shown tab), the shown workspace's tabs (the shown one on
 * the raised background), and the menu. The cursor's entry is on the hover background and kept in view; a scrollbar in
 * the first column shows while the rows do not fit. Every entry is a click target.
 */
function switcherPart(regions: Regions, switcher: Extract<Overlay, { kind: "switcher" }>, state: ModelState, world: CoreView, colors: Colors): Part {
  const rect = regions.screen;
  const shown = focused(state.world, state.focus);
  const order = switcher.entries;
  const at = (kind: string, key: string) => order.findIndex((entry) => entry.kind === kind && ("id" in entry ? entry.id === key : entry.action === key));
  const bgOf = (index: number, otherwise: WrittenColor = colors.bgPanel) => index === switcher.cursor ? colors.bgHover : otherwise;
  const lines: SwitcherLine[] = [];
  const heading = (text: string) => lines.push({ pieces: [[` ${text} `, colors.textDim, STYLE_BOLD | UNDERLINE]], bg: colors.bgPanel, entry: null });
  const tabText = (workspace: string) => {
    const node = state.world.workspaces.find((one) => one.id === workspace);
    const tabId = state.focus.tabs[workspace] ?? node?.tabs[0]?.id;
    const tabAt = node?.tabs.findIndex((tab) => tab.id === tabId) ?? -1;
    return tabAt < 0 ? null : { tab: node!.tabs[tabAt]!, label: STRINGS.narrowTab(node!.tabs[tabAt]!.name || String(tabAt + 1), node!.tabs.length > 1 ? `${tabAt + 1}/${node!.tabs.length}` : null) };
  };
  if (order.some((entry) => entry.kind === "agent")) {
    heading(STRINGS.agentsSection);
    for (const agent of world.agents) {
      const index = at("agent", agent.paneId);
      if (index < 0) continue;
      const look = STATE_LOOK[knownStatus(agent.status)];
      const tab = state.world.workspaces.flatMap((one) => one.tabs).find((one) => one.panes.some((pane) => pane.id === agent.paneId));
      lines.push({ pieces: [["  ", colors.text, 0], [look.glyph, colors[look.role], 0], [" ", colors.text, 0], [`${STRINGS.switcherHost} · ${agent.workspace}`, colors.text, STYLE_BOLD]], bg: bgOf(index), entry: index });
      lines.push({ pieces: [[`  ${tab?.name ?? ""} · ${look.word} · ${agent.agent}`, colors.textDim, 0]], bg: bgOf(index), entry: index });
    }
  }
  heading(STRINGS.switcherSpaces);
  const newWorkspace = at("action", "new_workspace");
  lines.push({ pieces: [[`  + ${STRINGS.switcherNewWorkspace}`, colors.accent, STYLE_BOLD]], bg: bgOf(newWorkspace), entry: newWorkspace });
  for (const group of world.workspaceGroups.flatMap((one) => [one, ...one.children])) {
    const index = at("workspace", group.id);
    if (index < 0) continue;
    const look = STATE_LOOK[group.status];
    const tab = tabText(group.id);
    const paneId = tab ? state.focus.panes[tab.tab.id] ?? tab.tab.panes[0]?.id : undefined;
    const running = (paneId ? world.panes.get(paneId)?.agent : null) || STRINGS.pickerShell;
    lines.push({ pieces: [["  ", colors.text, 0], [look.glyph, colors[look.role], 0], [" ", colors.text, 0], [`${STRINGS.switcherHost} · ${group.name}`, colors.text, STYLE_BOLD]], bg: bgOf(index), entry: index });
    lines.push({ pieces: [[`  ${running}${tab ? ` · ${tab.label}` : ""}`, colors.textDim, 0]], bg: bgOf(index), entry: index });
  }
  heading(STRINGS.switcherTabs);
  const newTab = at("action", "new_tab");
  lines.push({ pieces: [[`  + ${STRINGS.switcherNewTab}`, colors.accent, STYLE_BOLD]], bg: bgOf(newTab), entry: newTab });
  (shown.workspace?.tabs ?? []).forEach((tab, n) => {
    const index = at("tab", tab.id);
    lines.push({ pieces: [[`  ${n + 1} · ${tab.name || n + 1}`, colors.text, STYLE_BOLD]], bg: bgOf(index, tab.id === shown.tab?.id ? colors.bgElevated : colors.bgPanel), entry: index });
  });
  heading(STRINGS.switcherMenu);
  for (const action of MENU_ENTRIES) {
    const index = at("action", action);
    lines.push({ pieces: [[`  ${STRINGS.menuEntries[action]}`, colors.textDim, 0]], bg: bgOf(index), entry: index });
  }
  const view = Math.max(0, rect.height - 3);
  const cursorLine = Math.max(0, lines.findIndex((line) => line.entry === switcher.cursor));
  // from the top, scrolled only as far as the cursor's entry (both its rows) needs to be seen
  const cursorEnd = cursorLine + (lines[cursorLine + 1]?.entry === switcher.cursor ? 2 : 1);
  const top = Math.max(0, Math.min(cursorEnd - view, lines.length - view));
  return {
    key: "overlay:switcher", rect, version: 0,
    draw(canvas) {
      const style = (fg: WrittenColor, bg: WrittenColor = colors.bgPanel, flags = 0) => canvas.style({ fg, bg, flags });
      canvas.fill(style(colors.text));
      const box = Math.max(0, rect.width - SWITCH_COLUMNS);
      printFit(canvas, 0, 0, ` ${STRINGS.switchButton}`, box, style(colors.text, colors.bgPanel, STYLE_BOLD));
      for (let y = 0; y < Math.min(2, rect.height); y++) {
        fillSpan(canvas, box, y, rect.width - box, style(colors.text, colors.bgHover));
        canvas.put(box, y, "│", 1, style(colors.border, colors.bgHover));
      }
      printFit(canvas, box + 3, 0, STRINGS.switcherClose, Math.max(0, rect.width - box - 3), style(colors.textDim, colors.bgHover, STYLE_BOLD));
      if (rect.height > 1) printFit(canvas, box + 5, 1, STRINGS.switcherCloseMark, 1, style(colors.text, colors.bgHover, STYLE_BOLD));
      canvas.hit({ x: box, y: 0, width: rect.width - box, height: Math.min(2, rect.height) }, "close");
      if (rect.height > 2) for (let x = 0; x < rect.width; x++) canvas.put(x, 2, "─", 1, style(colors.border));
      lines.slice(top, top + view).forEach((line, n) => {
        const y = 3 + n;
        if (line.bg !== colors.bgPanel) fillSpan(canvas, 1, y, rect.width - 1, style(colors.text, line.bg));
        let col = 1;
        for (const [text, fg, flags] of line.pieces) col = printFit(canvas, col, y, text, Math.max(0, rect.width - col), style(fg, line.bg, flags), true);
        if (line.entry !== null) canvas.hit({ x: 1, y, width: rect.width - 1, height: 1 }, `menu:${line.entry}`);
      });
      // the scrollbar in the first column while the rows do not fit: the thumb in the accent, the track a line
      if (lines.length > view && view > 0) {
        const length = Math.max(1, Math.round((view * view) / lines.length));
        const thumb = Math.round(((view - length) * top) / (lines.length - view));
        for (let n = 0; n < view; n++) canvas.put(0, 3 + n, n >= thumb && n < thumb + length ? "▌" : "│", 1, style(n >= thumb && n < thumb + length ? colors.accent : colors.border));
      }
    },
  };
}

/**
 * herdr's menu: a box just big enough for its four entries, its bottom row on the row above the sidebar's menu button
 * and its right side on the sidebar's last column, the chosen entry on the accent; with no sidebar, above the screen's
 * last row at its left. Each entry is a click target that chooses it.
 */
function menuPart(regions: Regions, menu: Extract<Overlay, { kind: "menu" }>, colors: Colors): Part {
  const labels = MENU_ENTRIES.map((action) => STRINGS.menuEntries[action]);
  const width = Math.max(...labels.map((label) => widthOf(label))) + 4;
  const height = labels.length + 2;
  const sidebar = regions.sidebar.width > RAIL_COLUMNS ? regions.sidebar : null;
  const right = sidebar ? sidebar.x + sidebar.width - 1 : width;
  const bottom = sidebar ? sidebar.y + sidebarHalves(sidebar.height).workspaces - 1 : regions.screen.height - 1;
  const rect: Rect = { x: Math.max(0, right - width), y: Math.max(0, bottom - height), width: Math.min(width, regions.screen.width), height: Math.min(height, bottom) };
  return {
    key: "overlay:menu", rect, version: 0,
    draw(canvas) {
      const inner = panel(canvas, rect, colors.accent, colors);
      labels.forEach((label, at) => {
        const y = inner.y + at;
        if (y >= inner.y + inner.height) return;
        const chosen = at === menu.cursor;
        const style = canvas.style(chosen ? { fg: colors.primaryText, bg: colors.accent, flags: STYLE_BOLD } : { fg: colors.text, bg: colors.bgPanel });
        fillSpan(canvas, inner.x, y, inner.width, style);
        printFit(canvas, inner.x + 1, y, label, Math.max(0, inner.width - 1), style);
        canvas.hit({ x: inner.x, y, width: inner.width, height: 1 }, `menu:${at}`);
      });
    },
  };
}
