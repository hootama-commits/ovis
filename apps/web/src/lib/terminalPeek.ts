/**
 * The chat comes back by hand (Back to Chat, the header's Chat, Mod+Shift+J, a phone's Back), and
 * on its own after a command its agent is known to close in a way the chat can see: the agents with
 * a recorded input row (lib/inputRow.ts) draw that row again, empty, when the screen closes. The
 * peek watches the grid's frames, arms once the row has gone (or been covered) after the send, and
 * ends on the first frame that shows it back.
 *
 * A peek ended by hand while the command's screen is still open leaves a guard on the composer
 * (PaneTerminal's still-open notice): the next message would be typed into that screen.
 */

import type { PaneView } from "./actions.ts";
import type { InputRowState } from "./inputRow.ts";
import type { SplitSlot } from "./split.ts";

export interface PeekRequest {
  command: string;
  text: string | null;
  knownOutcomeIds: readonly string[] | null;
  auto: boolean;
  watch: string | null;
  inputRowSeen: boolean;
}

export interface TerminalPeek extends PeekRequest {
  slot: SplitSlot;
  machineId: string;
  paneId: string;
}

export function peekFor(peek: TerminalPeek | null, slot: SplitSlot, machineId: string, paneId: string | null): TerminalPeek | null {
  return peek !== null && peek.slot === slot && peek.machineId === machineId && peek.paneId === paneId ? peek : null;
}

export function paneLensFlags(view: PaneView, peek: TerminalPeek | null): { chatMounted: boolean; gridCovered: boolean } {
  const chatMounted = view === "chat";
  return { chatMounted, gridCovered: chatMounted && peek === null };
}

export interface ScreenReturn {
  bare: ReadonlySet<string>;
  withArguments: ReadonlySet<string>;
  arm: ReadonlySet<InputRowState>;
}

const GONE: ReadonlySet<InputRowState> = new Set(["gone"]);
const GONE_OR_COVERED: ReadonlySet<InputRowState> = new Set(["gone", "covered"]);
const NONE: ReadonlySet<string> = new Set();

/**
 * The agents whose chat comes back by itself, from their screens, and after which commands: those
 * whose recording (2026-10-22, each at 119 or 120 and at 40 columns, opened, then closed with Escape
 * or `q`) hid the input row while open and drew it back empty when closed. An allow list, so a
 * command that prints and keeps the row (Codex /status, omp /plan, pi /hotkeys, gjc /hotkeys, Devin
 * /mcp…), one that hands off to $EDITOR (Hermes /prompt, agy /open), one whose close leaves text in
 * the row (Hermes /palette, Grok /model, Codex /mention), Codex's /side and /btw (their side thread
 * draws a composer of its own) and every unrecorded command come back by hand.
 * - Codex 0.163.0: `/cd` with a folder it does not trust shows the trust screen; a trusted one only
 *   prints, keeps the row and never arms. /diff is a pager that `q` closes.
 * - Hermes' classic CLI draws its row again, empty, for a moment after every slash command, before the
 *   screen opens: only a covered row (a picker over it, a confirmation in its place) arms it.
 * - agy's and Grok's panels and omp's /context at 119 columns leave the row drawn under the screen:
 *   a covered row arms these too.
 * - omp's bare /switch and gjc's bare /model were recorded too, but Chat answers them with its own
 *   model card (apps/host/skills): they never reach the terminal, so they are not listed.
 * OpenCode is not here: only its home screen was recorded, not the in-session layout its screens
 * open over.
 */
export const SCREEN_AUTO_RETURN: Readonly<Record<string, ScreenReturn>> = {
  codex: {
    bare: new Set(["permissions", "theme", "statusline", "resume", "review", "rename", "new", "fork", "usage", "diff"]),
    withArguments: new Set(["cd"]),
    arm: GONE,
  },
  omp: {
    bare: new Set(["settings", "hotkeys", "tree", "resume", "extensions", "agents", "usage", "context", "btw"]),
    withArguments: NONE,
    arm: GONE_OR_COVERED,
  },
  pi: { bare: new Set(["settings", "tree", "resume", "scoped-models"]), withArguments: NONE, arm: GONE },
  gjc: {
    bare: new Set(["settings", "theme", "tree", "resume", "sessions", "transcript", "routing"]),
    withArguments: NONE,
    arm: GONE,
  },
  omo: {
    bare: new Set(["settings", "tree", "thinking", "scoped-models", "favorite-models", "sessions", "resume", "rename", "share", "trust"]),
    withArguments: NONE,
    arm: GONE,
  },
  hermes: { bare: new Set(["model", "reload-mcp", "new", "reset", "clear"]), withArguments: NONE, arm: new Set(["covered"]) },
  devin: {
    bare: new Set(["model", "models", "config", "resume", "theme", "shortcuts", "mode", "btw"]),
    withArguments: NONE,
    arm: GONE,
  },
  agy: {
    bare: new Set(["model", "resume", "config", "permissions", "mcp", "skills", "usage", "context", "help", "tasks", "rewind", "artifact",
      "codesearch", "diff", "changelog"]),
    withArguments: NONE,
    arm: GONE_OR_COVERED,
  },
  grok: {
    bare: new Set(["settings", "sessions", "resume", "plugins", "skills", "hooks", "help", "usage", "context", "history"]),
    withArguments: NONE,
    arm: GONE_OR_COVERED,
  },
};

export type WatchStep = { step: "wait"; armed: boolean } | { step: "return" } | { step: "manual" };

/**
 * One frame of a watched peek (no timer, no key): the first frame whose row is in the agent's arm
 * set arms it, and the first ready frame after that brings the chat back. A ready frame before it
 * (the row still drawn as the command leaves, Hermes' moment before its screen) and a draft (the
 * command echoed in the row) never arm; a draft after it (a screen that closed onto text) leaves
 * the return to the reader.
 */
export function watchReturn(agent: string, armed: boolean, state: InputRowState): WatchStep {
  const known = Object.hasOwn(SCREEN_AUTO_RETURN, agent) ? SCREEN_AUTO_RETURN[agent] : undefined;
  if (known === undefined) return { step: "manual" };
  if (state === "unknown") return { step: "wait", armed };
  if (!armed) return { step: "wait", armed: known.arm.has(state) };
  if (state === "ready") return { step: "return" };
  if (state === "draft") return { step: "manual" };
  return { step: "wait", armed: true };
}

export interface ReturnBlockers {
  heldDraft: boolean;
  findOpen: boolean;
  /** an IME composition is under way in the grid or in its input line (the return would unmount the line) */
  composing: boolean;
}

export function returnBlocked(blockers: ReturnBlockers): boolean {
  return blockers.heldDraft || blockers.findOpen || blockers.composing;
}
