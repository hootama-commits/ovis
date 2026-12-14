/**
 * The terminal screen's chrome, drawn as herdr's own client draws its screen: the sidebar
 * (workspaces above, agents below, a rule between, the new and menu buttons, the collapse mark) or its collapsed rail,
 * the tab bar or the narrow screen's header, pane borders in box-drawing lines with a title only, the mode bar
 * over the panes' last row outside terminal mode, and the overlays (the help from the one key table, the text field and the
 * confirm dialogs with their buttons, the copy toast, the menu and the picker). Colours are the theme's
 * roles (apps/tui/theme.generated.ts), which take the place of herdr's palette.
 *
 * Each part is built in two steps: its builder works out everything the part shows as plain data, and `draw` paints
 * only that data. A part's `version` is that data, so a part is drawn again exactly when something it shows changed.
 */

import { knownStatus, type KnownStatus } from "../../../packages/protocol/attention.ts";
import type { PaneView } from "../core/pane.ts";
import type { CoreView } from "../core/world.ts";
import { STYLE_BOLD, type WrittenColor } from "../emulator/index.ts";
import type { ColorDepth } from "../host/index.ts";
import { focused } from "../model/focus.ts";
import type { ModelState } from "../model/reduce.ts";
import { STRINGS } from "../strings.ts";
import { TUI_THEMES, type TuiColorRole, type TuiThemeMode } from "../theme.generated.ts";
import { type Rect } from "./geometry.ts";
import type { ShownLink } from "./link-view.ts";
import { nearest256, type Canvas, type Part, type Scene } from "./paint.ts";
import { type Colors, widthOf, sidebarHalves, fillSpan, printFit, measure, box, STATE_LOOK, SWITCH_COLUMNS, printRight, windowStart, type ChromeInput, type PaneScroll } from "./chrome-draw.ts";
import { buildOverlays } from "./chrome-overlays.ts";

const palettes = new Map<string, Colors>();

/** The theme's colours for the host: RGB on a truecolor host, the nearest xterm-256 index on a 256-colour one. */
function themeColors(mode: TuiThemeMode, depth: ColorDepth): Colors {
  const look = `${mode}/${depth}`;
  const known = palettes.get(look);
  if (known) return known;
  const palette = TUI_THEMES[mode];
  const colors = Object.fromEntries((Object.keys(palette) as TuiColorRole[]).map((role) => [role, depth === "256" ? nearest256(palette[role]) : palette[role]])) as Colors;
  palettes.set(look, colors);
  return colors;
}

/** How far a mouse selection's background moves from the theme's own toward white (a dark theme) or black (a light one). */
const SELECTION_MIX = 0.28;

/** A mouse selection's look: the theme's background mixed toward white or black, the theme's text on it. */
export function selectionColors(mode: TuiThemeMode, depth: ColorDepth): { fg: WrittenColor; bg: WrittenColor } {
  const { bg, text } = TUI_THEMES[mode];
  const toward = mode === "dark" ? 255 : 0;
  const mixed = bg.map((value) => Math.round(value + (toward - value) * SELECTION_MIX)) as unknown as readonly [number, number, number];
  return depth === "256" ? { fg: nearest256(text), bg: nearest256(mixed) } : { fg: text, bg: mixed };
}

/** The hc session named by a socket path, for the about line when the entry was handed no session name. */
export function sessionFromSocket(socket: string): string {
  const base = socket.split(/[\\/]/).at(-1) ?? "default";
  const stripped = base.replace(/\.sock$/, "");
  if (stripped === "hc" || stripped === "") return "default";
  return stripped.replace(/^herdr-core-[^-]*-/, "") || "default";
}

/** `text` cut to `room` columns, its last kept cell an `…` when anything was cut. */
function truncateEnd(text: string, room: number): string {
  const { cells, width } = measure(text);
  if (width <= room) return text;
  if (room <= 0) return "";
  let kept = "";
  for (const cell of cells) {
    if (cell.col + cell.width > room - 1) break;
    kept += cell.text;
  }
  return `${kept}${STRINGS.tabsCut}`;
}

interface BuiltChrome {
  readonly parts: Part[];
  readonly overlays: Part[];
  readonly input: Scene["input"];
  /** an overlay that dims every cell under it (the help, the about page, the text field and the confirm dialog) */
  readonly dim: boolean;
}

/** A part whose version is exactly the data it draws (and the colours it draws them in). */
function part<T>(key: string, rect: Rect, look: string, data: T, draw: (canvas: Canvas, data: T) => void): Part {
  return { key, rect, version: JSON.stringify([look, data]), draw: (canvas) => draw(canvas, data) };
}

/** The workspaces' header: its title and the blank row under it. */
const WORKSPACE_HEADER_ROWS = 2;
/** The agents' half: the rule, its header and the blank row under it. */
const AGENT_HEADER_ROWS = 3;

/** `fold`: a repository's workspace with worktree workspaces under it, unfolded or folded (`▾`, `▸` at its row's end) */
interface WorkspaceLine { readonly id: string; readonly status: KnownStatus; readonly name: string; readonly branch: string | null; readonly child: "" | "middle" | "last"; readonly front: boolean; readonly chosen: boolean; readonly fold?: "open" | "folded" }
/** A row of the sidebar's workspaces: a workspace, or the branch row under one that is a git checkout. */
type WorkspaceRow = { readonly kind: "workspace" | "branch"; readonly line: WorkspaceLine };

/** The workspaces in the sidebar's order (linked worktrees under their repository's), each with what marks it. */
function workspaceLines(state: ModelState, world: CoreView): WorkspaceLine[] {
  const shown = focused(state.world, state.focus);
  const front = shown.workspace?.id ?? null;
  const chosen = state.mode.name === "navigate" ? state.mode.preview ?? front : null;
  return world.workspaceGroups.flatMap((group) => {
    // a folded group still lists the worktree workspace in front, as herdr's does
    const children = group.collapsed ? group.children.filter((child) => child.id === front || child.id === chosen) : group.children;
    const fold = group.children.length === 0 ? {} : { fold: group.collapsed ? "folded" as const : "open" as const };
    return [
      { id: group.id, status: group.status, name: group.name, branch: group.branch, child: "" as const, ...fold },
      // a worktree workspace has no branch row of its own under its repository's
      ...children.map((child, at) => ({ id: child.id, status: child.status, name: child.name, branch: null, child: at === children.length - 1 ? "last" as const : "middle" as const })),
    ];
  }).map((row) => ({ ...row, front: row.id === front, chosen: row.id === chosen }));
}

/**
 * herdr's state dots in the sidebar: `●` for working, blocked and done, told apart by colour, `○` for idle, `·`
 * for none. herdr's done is teal and its idle green; the theme has one green, so done and idle share it and differ by
 * their shape, as idle does from the rest in herdr.
 */
/**
 * herdr's own colours in its sidebar and rail: the values its default theme writes there on any host, dark or light, as
 * its captures show (apps/tui/testing/herdr-captures/). The sidebar takes herdr's colours; everywhere else the screen keeps
 * the theme's.
 */
const HERDR_SIDEBAR = {
  /** the name in the row in front */
  name: [205, 214, 244],
  /** the other names */
  nameDim: [166, 173, 200],
  /** headings, buttons, separators, an agent's second row, a branch not in front, the no-state dot */
  label: [108, 112, 134],
  /** the row in front, and the rules and divider */
  raised: [30, 30, 46],
  /** the row a navigate points at */
  chosen: [49, 50, 68],
  working: [249, 226, 175],
  blocked: [243, 139, 168],
  done: [148, 226, 213],
  idle: [166, 227, 161],
  /** the branch of the workspace in front */
  branch: [203, 166, 247],
  /** a group's fold mark */
  accent: [137, 180, 250],
} as const satisfies Readonly<Record<string, readonly [number, number, number]>>;
type SidebarColors = Readonly<Record<keyof typeof HERDR_SIDEBAR, WrittenColor>>;

const sidebarPalettes = new Map<ColorDepth, SidebarColors>();

/** herdr's sidebar colours for the host: RGB on a truecolor host, the nearest xterm-256 index on a 256-colour one. */
function sidebarColors(depth: ColorDepth): SidebarColors {
  const known = sidebarPalettes.get(depth);
  if (known) return known;
  const colors = Object.fromEntries(Object.entries(HERDR_SIDEBAR).map(([role, rgb]) => [role, depth === "256" ? nearest256(rgb) : rgb])) as SidebarColors;
  sidebarPalettes.set(depth, colors);
  return colors;
}

const DOT_LOOK: Readonly<Record<KnownStatus, { glyph: string; role: keyof SidebarColors }>> = {
  blocked: { glyph: STRINGS.dotFull, role: "blocked" },
  failed: { glyph: STRINGS.glyphBlocked, role: "blocked" },
  done: { glyph: STRINGS.dotFull, role: "done" },
  working: { glyph: STRINGS.dotFull, role: "working" },
  waiting: { glyph: STRINGS.dotFull, role: "working" },
  idle: { glyph: STRINGS.dotEmpty, role: "idle" },
  unknown: { glyph: STRINGS.glyphUnknown, role: "label" },
};

/** An agent of the sidebar: its pane, its state, the workspace and tab it stands in, and what agent it is. */
interface SidebarAgent { readonly id: string; readonly status: KnownStatus; readonly workspace: string; readonly tab: string | null; readonly agent: string; readonly front: boolean }

/**
 * The sidebar's agents as herdr lists them: grouped by workspace in the sidebar's order, then by tab and pane, with no
 * state headings. A tab is named only where its workspace has several or the tab has a name of its own.
 */
function sidebarAgents(world: CoreView, frontPane: string | null): SidebarAgent[] {
  const rows = new Map(world.agents.map((agent) => [agent.paneId, agent]));
  const spaces = new Map(world.world.workspaces.map((workspace) => [workspace.id, workspace]));
  return world.workspaceGroups.flatMap((group) => [group.id, ...group.children.map((child) => child.id)]).flatMap((id) => {
    const workspace = spaces.get(id);
    if (!workspace) return [];
    return workspace.tabs.flatMap((tab, at) => tab.panes.flatMap((pane): SidebarAgent[] => {
      const row = rows.get(pane.id);
      if (!row) return [];
      const named = workspace.tabs.length > 1 || tab.name !== String(at + 1);
      return [{ id: pane.id, status: knownStatus(row.status), workspace: workspace.name, tab: named ? tab.name : null, agent: row.agent || row.name, front: pane.id === frontPane }];
    }));
  });
}

/** The rows an agent takes in the sidebar: its workspace and tab, then the agent. */
const AGENT_ROWS = 2;

/**
 * The sidebar as herdr draws it: its own cells write no background, so the host's shows, and only the shown
 * workspace's and agent's rows are lit; herdr's lower-case words, its dots, its two-row agents and the branch row of a
 * checkout.
 */
function sidebarPart(input: ChromeInput, colors: SidebarColors, look: string): Part {
  const { regions, state, world } = input;
  const rect = regions.sidebar;
  const width = Math.max(0, rect.width - 1);
  const heights = sidebarHalves(rect.height);
  const body = Math.max(0, heights.workspaces - WORKSPACE_HEADER_ROWS - 1);
  const rows = workspaceLines(state, world).flatMap((line): WorkspaceRow[] => line.branch === null ? [{ kind: "workspace", line }] : [{ kind: "workspace", line }, { kind: "branch", line }]);
  let wsStart = windowStart(rows.length, body, Math.max(0, rows.findIndex((row) => row.kind === "workspace" && (row.line.chosen || row.line.front))));
  // a window never opens on a branch row without its workspace
  if (rows[wsStart]?.kind === "branch") wsStart += 1;
  const frontPane = focused(state.world, state.focus).pane?.id ?? null;
  const agents = sidebarAgents(world, frontPane);
  const agentSlots = Math.floor(Math.max(0, heights.agents - AGENT_HEADER_ROWS - 1) / AGENT_ROWS);
  const agentStart = windowStart(agents.length, agentSlots, Math.max(0, agents.findIndex((agent) => agent.front)));
  const data = {
    workspaces: rows.slice(wsStart, wsStart + body),
    agents: agents.slice(agentStart, agentStart + agentSlots),
    divided: rect.height >= 6,
  };
  return part("sidebar", rect, look, data, (canvas, { workspaces, agents: agentList, divided }) => {
    if (rect.width <= 0 || rect.height <= 0) return;
    const plain = (fg: WrittenColor, flags = 0) => canvas.style({ fg, bg: null, flags });
    const lit = (front: boolean, chosen = false) => chosen ? colors.chosen : front ? colors.raised : null;
    const separator = plain(colors.raised);
    const heading = plain(colors.label, STYLE_BOLD);
    const dim = plain(colors.label);
    canvas.fill(plain(colors.name));
    const content: Rect = { x: rect.x, y: rect.y, width, height: rect.height };
    for (let r = rect.y; r < rect.y + rect.height; r++) canvas.put(rect.x + width, r, "│", 1, separator);
    printFit(canvas, rect.x, rect.y, ` ${STRINGS.workspacesSection}`, width, heading);
    let row = rect.y + WORKSPACE_HEADER_ROWS;
    for (const { kind, line } of workspaces) {
      const bg = lit(line.front, line.chosen);
      fillSpan(canvas, rect.x, row, width, canvas.style({ fg: colors.name, bg }));
      const end = rect.x + width - 2;
      // a linked worktree's tree mark, then the dot: the name, and a branch under it, start after them
      const lead = line.child === "" ? 1 : 7;
      if (kind === "branch") {
        printFit(canvas, rect.x + lead + 2, row, line.branch ?? "", end - rect.x - lead - 2, canvas.style({ fg: line.front ? colors.branch : colors.label, bg }));
      } else {
        let col = rect.x + 1;
        if (line.child !== "") col = printFit(canvas, rect.x, row, line.child === "last" ? "   └─ " : "   ├─ ", end - rect.x, canvas.style({ fg: colors.label, bg }));
        const dot = DOT_LOOK[line.status];
        col = printFit(canvas, col, row, dot.glyph, end - col, canvas.style({ fg: colors[dot.role], bg }));
        col = printFit(canvas, col, row, " ", end - col, canvas.style({ fg: colors.label, bg }));
        printFit(canvas, col, row, truncateEnd(line.name, end - col), end - col, canvas.style({ fg: line.front || line.chosen ? colors.name : colors.nameDim, bg, flags: line.front ? STYLE_BOLD : 0 }));
        if (line.fold) canvas.put(rect.x + width - 1, row, line.fold === "folded" ? STRINGS.groupCollapsed : STRINGS.groupExpanded, 1, canvas.style({ fg: colors.accent, bg }));
      }
      canvas.hit({ x: rect.x, y: row, width, height: 1 }, `workspace:${line.id}`);
      row++;
    }
    const footer = rect.y + heights.workspaces - 1;
    if (heights.workspaces > WORKSPACE_HEADER_ROWS) {
      printFit(canvas, rect.x, footer, STRINGS.newWorkspaceButton, width, dim);
      canvas.hit({ x: rect.x, y: footer, width: Math.min(5, width), height: 1 }, "new_workspace");
      const at = printRight(canvas, content, footer, STRINGS.menuTitle, dim);
      canvas.hit({ x: at, y: footer, width: rect.x + width - at, height: 1 }, "menu");
    }
    const detail = rect.y + heights.workspaces;
    if (divided) {
      for (let col = rect.x; col < rect.x + width; col++) canvas.put(col, detail, "─", 1, separator);
      printFit(canvas, rect.x, detail + 1, ` ${STRINGS.sidebarAgents}`, width, heading);
      printRight(canvas, content, detail + 1, STRINGS.agentsSort, heading);
    }
    row = detail + AGENT_HEADER_ROWS;
    for (const agent of agentList) {
      const bg = lit(agent.front);
      const end = rect.x + width;
      for (let at = 0; at < AGENT_ROWS; at++) fillSpan(canvas, rect.x, row + at, width, canvas.style({ fg: colors.name, bg }));
      const dot = DOT_LOOK[agent.status];
      let col = printFit(canvas, rect.x + 1, row, dot.glyph, end - rect.x - 1, canvas.style({ fg: colors[dot.role], bg }));
      col = printFit(canvas, col, row, " ", end - col, canvas.style({ fg: colors.label, bg }));
      col = printFit(canvas, col, row, agent.workspace, end - col, canvas.style({ fg: agent.front ? colors.name : colors.nameDim, bg, flags: STYLE_BOLD }), true);
      if (agent.tab !== null) printFit(canvas, col, row, ` · ${agent.tab}`, end - col, canvas.style({ fg: colors.label, bg }), true);
      printFit(canvas, rect.x + 3, row + 1, agent.agent, Math.max(0, end - rect.x - 3), canvas.style({ fg: colors.label, bg }), true);
      canvas.hit({ x: rect.x, y: row, width, height: AGENT_ROWS }, `agent:${agent.id}`);
      row += AGENT_ROWS;
    }
    if (rect.width > 1) {
      const toggle = { x: rect.x + rect.width - 2, y: rect.y + rect.height - 1, width: 1, height: 1 };
      canvas.put(toggle.x, toggle.y, STRINGS.sidebarToggleCollapse, 1, dim);
      canvas.hit(toggle, "toggle_sidebar");
    }
  });
}

/** The collapsed sidebar: a rail of numbered workspaces and agents with their dots, and the mark that expands it. */
function railPart(input: ChromeInput, colors: SidebarColors, look: string): Part {
  const { regions, state, world } = input;
  const rect = regions.sidebar;
  const width = Math.max(0, rect.width - 1);
  const halves = rect.height >= 7;
  const top = halves ? Math.ceil(rect.height / 2) : rect.height;
  const frontPane = focused(state.world, state.focus).pane?.id ?? null;
  const agents = sidebarAgents(world, frontPane).map(({ id, status, front }) => ({ id, status, front }));
  const data = {
    workspaces: workspaceLines(state, world).filter((line) => line.child === "").slice(0, top),
    agents: halves ? agents.slice(0, Math.max(0, rect.height - top - 2)) : [],
  };
  return part("sidebar", rect, look, data, (canvas, { workspaces, agents: agentList }) => {
    if (rect.width <= 0 || rect.height <= 0) return;
    canvas.fill(canvas.style({ fg: colors.name, bg: null }));
    const separator = canvas.style({ fg: colors.raised, bg: null });
    for (let r = rect.y; r < rect.y + rect.height; r++) canvas.put(rect.x + width, r, "│", 1, separator);
    const numbered = (row: number, number: number, status: KnownStatus, bg: WrittenColor | null, fg: WrittenColor) => {
      fillSpan(canvas, rect.x, row, width, canvas.style({ fg, bg }));
      printFit(canvas, rect.x, row, `${number}`.padEnd(2), Math.min(2, width), canvas.style({ fg, bg }));
      const mark = DOT_LOOK[status];
      printFit(canvas, rect.x + 2, row, mark.glyph, Math.max(0, width - 2), canvas.style({ fg: colors[mark.role], bg }));
    };
    workspaces.forEach((line, at) => {
      const row = rect.y + at;
      if (line.chosen) numbered(row, at + 1, line.status, colors.chosen, colors.name);
      else if (line.front) numbered(row, at + 1, line.status, colors.raised, colors.name);
      else numbered(row, at + 1, line.status, null, colors.label);
      canvas.hit({ x: rect.x, y: row, width, height: 1 }, `workspace:${line.id}`);
    });
    if (halves) {
      for (let col = rect.x; col < rect.x + width; col++) canvas.put(col, rect.y + top, "─", 1, separator);
      agentList.forEach((line, at) => {
        const row = rect.y + top + 1 + at;
        numbered(row, at + 1, line.status, line.front ? colors.raised : null, line.front ? colors.name : colors.label);
        canvas.hit({ x: rect.x, y: row, width, height: 1 }, `agent:${line.id}`);
      });
    }
    if (width > 0) {
      const toggle = { x: rect.x + Math.floor(width / 2), y: rect.y + rect.height - 1, width: 1, height: 1 };
      canvas.put(toggle.x, toggle.y, STRINGS.sidebarToggleExpand, 1, canvas.style({ fg: colors.label, bg: null }));
      canvas.hit(toggle, "toggle_sidebar");
    }
  });
}

/** How many of the agents stand in each state, in herdr's order, for the narrow header's second row. */
function agentSummary(world: CoreView): { status: KnownStatus; count: number }[] {
  const counts = new Map<KnownStatus, number>();
  for (const agent of world.agents) counts.set(knownStatus(agent.status), (counts.get(knownStatus(agent.status)) ?? 0) + 1);
  return (["blocked", "done", "working", "idle"] as const).flatMap((status) => (counts.get(status) ?? 0) > 0 ? [{ status, count: counts.get(status)! }] : []);
}

/**
 * herdr's narrow header, two rows over the whole width: the shown workspace with its state mark and, at the right, its
 * tab (and which of how many); under it how many agents stand in each state; at the right of both rows the switch
 * button, with a dot while an agent is blocked. A tap on the button opens the switcher.
 */
function headerPart(input: ChromeInput, colors: Colors, look: string): Part {
  const { regions, state, world } = input;
  const rect = regions.tabBar;
  const shown = focused(state.world, state.focus);
  const row = world.workspaceGroups.flatMap((group) => [group, ...group.children]).find((one) => one.id === shown.workspace?.id);
  const tabs = shown.workspace?.tabs ?? [];
  const tabAt = tabs.findIndex((tab) => tab.id === shown.tab?.id);
  const summary = agentSummary(world);
  const data = {
    status: row?.status ?? "unknown",
    name: row?.name ?? STRINGS.noSpaces,
    tab: tabAt < 0 ? "" : STRINGS.narrowTab(tabs[tabAt]!.name || String(tabAt + 1), tabs.length > 1 ? `${tabAt + 1}/${tabs.length}` : null),
    summary,
    blocked: summary.some((one) => one.status === "blocked"),
  };
  return part("header", rect, look, data, (canvas, { status, name, tab, summary: counts, blocked }) => {
    if (rect.width <= 0 || rect.height <= 0) return;
    const panelStyle = (fg: WrittenColor, flags = 0) => canvas.style({ fg, bg: colors.bgPanel, flags });
    canvas.fill(panelStyle(colors.text));
    const box = Math.max(rect.x, rect.x + rect.width - SWITCH_COLUMNS);
    const mark = STATE_LOOK[status];
    let col = printFit(canvas, rect.x, rect.y, ` ${mark.glyph} `, box - rect.x, panelStyle(colors[mark.role]));
    const tabAtCol = Math.max(col, box - 1 - widthOf(tab));
    printFit(canvas, col, rect.y, name, Math.max(0, tabAtCol - col - 1), panelStyle(colors.text, STYLE_BOLD), true);
    printFit(canvas, tabAtCol, rect.y, tab, box - 1 - tabAtCol, panelStyle(colors.textDim));
    if (rect.height > 1) {
      col = rect.x;
      const end = box - 1;
      if (counts.length === 0) printFit(canvas, col, rect.y + 1, ` ${STRINGS.noAgents}`, end - col, panelStyle(colors.textDim));
      counts.forEach(({ status: one, count }, at) => {
        const look = STATE_LOOK[one];
        if (at > 0) col = printFit(canvas, col, rect.y + 1, " · ", end - col, panelStyle(colors.textDim));
        else col = printFit(canvas, col, rect.y + 1, " ", end - col, panelStyle(colors.text));
        const text = one === "blocked" || one === "done" ? `${look.glyph} ${count} ${look.word}` : `${count} ${look.word}`;
        col = printFit(canvas, col, rect.y + 1, text, end - col, one === "blocked" ? panelStyle(colors.statusBlocked, STYLE_BOLD) : panelStyle(colors.textDim), true);
      });
    }
    const button = canvas.style({ fg: colors.text, bg: colors.bgHover });
    for (let y = rect.y; y < rect.y + rect.height; y++) {
      fillSpan(canvas, box, y, rect.x + rect.width - box, button);
      canvas.put(box, y, "│", 1, canvas.style({ fg: colors.border, bg: colors.bgHover }));
    }
    if (blocked && rect.x + rect.width - 1 > box) canvas.put(rect.x + rect.width - 1, rect.y, STRINGS.toastMark, 1, canvas.style({ fg: colors.statusBlocked, bg: colors.bgHover }));
    if (rect.height > 1) printFit(canvas, box + 1, rect.y + 1, ` ${STRINGS.switchButton}`, rect.x + rect.width - box - 1, canvas.style({ fg: colors.text, bg: colors.bgHover, flags: STYLE_BOLD }));
    canvas.hit({ x: box, y: rect.y, width: rect.x + rect.width - box, height: rect.height }, "menu");
  });
}

interface TabEntry { readonly id: string; readonly label: string; readonly width: number; readonly active: boolean; readonly named: boolean }

/** A tab's cell: its label and two columns of room on each side, at least this wide. */
const MIN_TAB_COLUMNS = 8;
const NEW_TAB_COLUMNS = 3;
const SCROLL_BUTTON_COLUMNS = 3;
const MIN_STRIP_COLUMNS = MIN_TAB_COLUMNS + NEW_TAB_COLUMNS + SCROLL_BUTTON_COLUMNS * 2;

/**
 * The tab shown first while the tabs overflow `room`, so that the tab in front stands in the middle of the strip: the tabs
 * before it are taken, nearest first, while they fit in the columns a centred tab in front leaves at its left.
 */
function tabCentringFirst(widths: readonly number[], front: number, room: number): number {
  let free = Math.floor((room - Math.min(widths[front] ?? 0, room)) / 2);
  let first = front;
  for (; first > 0 && widths[first - 1]! + 1 <= free; first--) free -= widths[first - 1]! + 1;
  return first;
}

/** The tab shown first when the strip ends at the last tab: the longest run of whole tabs at the end that fits `room`, at least the last tab. */
function tabEndFirst(widths: readonly number[], room: number): number {
  let taken = -1; // the first tab shown has no blank column before it
  for (let at = widths.length - 1; at >= 0; at--) {
    taken += widths[at]! + 1;
    if (taken > room) return Math.min(widths.length - 1, at + 1);
  }
  return 0;
}

function tabBarPart(input: ChromeInput, colors: Colors, look: string): Part {
  const { regions, state, world } = input;
  if (regions.narrow) return headerPart(input, colors, look);
  const rect = regions.tabBar;
  const shown = focused(state.world, state.focus);
  const entries = (shown.workspace?.tabs ?? []).map((tab, at): TabEntry => {
    const name = tab.name || String(at + 1);
    const label = `${name}${(world.tabs.get(tab.id)?.zoomed ?? null) !== null ? STRINGS.tabZoomSuffix : ""}`;
    return { id: tab.id, label, width: Math.max(MIN_TAB_COLUMNS, widthOf(label) + 4), active: tab.id === shown.tab?.id, named: tab.name !== "" && tab.name !== String(at + 1) };
  });
  const ownedBadge = ` ${STRINGS.appOwnedCore} `;
  const showOwned = !world.ownsLayout && rect.width - widthOf(ownedBadge) >= MIN_STRIP_COLUMNS;
  const content = rect.width - (showOwned ? widthOf(ownedBadge) + 1 : 0);
  const total = entries.reduce((sum, entry) => sum + entry.width, 0) + Math.max(0, entries.length - 1) + NEW_TAB_COLUMNS;
  const overflow = total > content && content >= MIN_STRIP_COLUMNS;
  const room = overflow ? content - NEW_TAB_COLUMNS - SCROLL_BUTTON_COLUMNS * 2 : content - NEW_TAB_COLUMNS;
  const widths = entries.map((entry) => entry.width);
  const start = overflow ? Math.min(tabCentringFirst(widths, Math.max(0, entries.findIndex((entry) => entry.active)), room), tabEndFirst(widths, room)) : 0;
  const data = { entries, start, overflow, room, content, showOwned, ownedBadge };
  return part("tabs", rect, look, data, (canvas, d) => {
    if (rect.width <= 0 || rect.height <= 0) return;
    const row = rect.y;
    const bar = canvas.style({ fg: colors.textDim, bg: colors.bgPanel });
    canvas.fill(bar);
    let x = rect.x;
    const scrollButton = canvas.style({ fg: colors.textDim, bg: colors.bgHover });
    if (d.overflow) {
      printFit(canvas, x, row, STRINGS.tabsBefore, SCROLL_BUTTON_COLUMNS, scrollButton);
      canvas.hit({ x, y: row, width: SCROLL_BUTTON_COLUMNS, height: 1 }, "tabs_before");
      x += SCROLL_BUTTON_COLUMNS;
    }
    const tabRight = rect.x + (d.overflow ? d.content - NEW_TAB_COLUMNS - SCROLL_BUTTON_COLUMNS : d.content - NEW_TAB_COLUMNS);
    let first = -1;
    let last = -1;
    for (let index = d.start; index < d.entries.length; index++) {
      const tab = d.entries[index]!;
      const width = Math.min(tab.width, tabRight - x);
      if (width <= 0) break;
      const style = tab.active
        ? canvas.style({ fg: colors.primaryText, bg: colors.accent, flags: tab.named ? STYLE_BOLD : 0 })
        : canvas.style({ fg: colors.textDim, bg: colors.bgHover });
      const pad = Math.max(0, width - widthOf(tab.label));
      fillSpan(canvas, x, row, width, style);
      printFit(canvas, x + Math.floor(pad / 2), row, tab.label, width - Math.floor(pad / 2), style);
      canvas.hit({ x, y: row, width, height: 1 }, `tab:${tab.id}`);
      if (first < 0) first = index;
      last = index;
      x += width + 1;
      if (width < tab.width) break;
    }
    let plus = Math.min(x, rect.x + d.content);
    if (d.overflow) {
      printFit(canvas, tabRight, row, STRINGS.tabsAfter, SCROLL_BUTTON_COLUMNS, scrollButton);
      canvas.hit({ x: tabRight, y: row, width: SCROLL_BUTTON_COLUMNS, height: 1 }, "tabs_after");
      plus = tabRight + SCROLL_BUTTON_COLUMNS;
    }
    const plusWidth = Math.min(NEW_TAB_COLUMNS, rect.x + d.content - plus);
    printFit(canvas, plus, row, STRINGS.newTabButton, plusWidth, bar);
    if (plusWidth > 0) canvas.hit({ x: plus, y: row, width: plusWidth, height: 1 }, "new_tab");
    const cut = canvas.style({ fg: colors.textDim, bg: colors.bgPanel });
    if (first > 0) canvas.put(d.overflow ? rect.x + SCROLL_BUTTON_COLUMNS : rect.x, row, STRINGS.tabsCut, 1, cut);
    if (last >= 0 && last + 1 < d.entries.length) canvas.put(d.overflow ? tabRight - 1 : rect.x + d.content - 1, row, STRINGS.tabsCut, 1, cut);
    if (d.showOwned) printRight(canvas, rect, row, d.ownedBadge, canvas.style({ fg: colors.notice, bg: colors.bgPanel }));
  });
}

type Tone = "error" | "warn" | "info";

/** What a pane's bottom border says of it: why its picture is not live, or who sizes it; null for a plain live pane. */
function paneBanner(view: PaneView | undefined, link: ShownLink): { text: string; tone: Tone } | null {
  if (!link.online) return { text: STRINGS.offlinePaneBanner(), tone: "warn" };
  if (!view) return null;
  const { state, sizedBy } = view;
  switch (state.kind) {
    case "Ended":
      return { text: STRINGS.endedCode(state.code), tone: "info" };
    case "Waiting":
      return { text: state.why === "lost" ? STRINGS.waitingNewShell : state.why === "offline" ? STRINGS.waitingOffline : STRINGS.waitingClosed, tone: "warn" };
    case "Failed":
      return { text: STRINGS.failedPane(state.reason), tone: "error" };
    case "Opening":
      return { text: STRINGS.openingPane, tone: "info" };
    case "Painting":
      return { text: STRINGS.paintingPane, tone: "info" };
    case "Closing":
      return { text: STRINGS.closingPane, tone: "info" };
    case "Idle":
      return { text: STRINGS.idlePane, tone: "info" };
    case "Live":
      return sizedBy === null ? null : { text: STRINGS.sizedByViewer(sizedBy.cols, sizedBy.rows), tone: "warn" };
  }
}

/**
 * A scrollbar's thumb in a track of `track` rows: as long as the screen's share of all the rows (at least one row), and as
 * far down the track as the view is down the history; null when nothing scrolls.
 */
function scrollThumb(scroll: PaneScroll, track: number): { top: number; length: number } | null {
  if (scroll.max <= 0 || track <= 0) return null;
  const length = Math.min(track, Math.max(1, Math.round((track * scroll.viewport) / (scroll.max + scroll.viewport))));
  const down = (scroll.max - scroll.offset) / scroll.max;
  return { top: Math.round((track - length) * down), length };
}

function bordersPart(input: ChromeInput, colors: Colors, look: string): Part {
  const { regions, spots, splits, state, world, panes, link, scroll } = input;
  const rect = regions.panes;
  const shown = focused(state.world, state.focus);
  const visible = spots.filter((spot) => !spot.covered);
  const offline = visible.length === 0 && !link.online ? STRINGS.offlineDetail(link.code) : null;
  const boxes = visible.map((spot) => {
    const summary = world.panes.get(spot.pane);
    const { outer, inner, gutter } = spot.cells;
    const focus = spot.pane === shown.pane?.id && link.online;
    const history = scroll?.get(spot.pane);
    return {
      outer,
      bordered: outer.width !== inner.width + (gutter.width > 0 ? 1 : 0) && outer.height !== inner.height,
      focused: focus,
      title: outer.width > 4 ? ` ${truncateEnd((summary?.label || summary?.title || spot.pane).trim(), outer.width - 4)} ` : null,
      banner: paneBanner(panes.get(spot.pane), link),
      gutter,
      thumb: history && gutter.width > 0 ? scrollThumb(history, gutter.height) : null,
    };
  });
  const dividers = splits.filter((split) => split.divider.width > 0).map(({ id, divider }) => ({ id, divider }));
  const data = { offline, broken: !link.online, boxes, dividers };
  return part("borders", rect, look, data, (canvas, { offline: lost, broken, boxes: drawn, dividers: seams }) => {
    if (rect.width <= 0 || rect.height <= 0) return;
    canvas.fill(canvas.style({ fg: colors.text, bg: colors.bg }));
    if (lost !== null) {
      printFit(canvas, rect.x + 2, rect.y + Math.max(0, Math.floor(rect.height / 2) - 1), lost, Math.max(0, rect.width - 4), canvas.style({ fg: colors.notice, bg: colors.bg, flags: STYLE_BOLD }), true);
      return;
    }
    for (const { id, divider } of seams) canvas.hit(divider, id);
    for (const pane of drawn) {
      if (pane.thumb) {
        const track = canvas.style({ fg: pane.focused ? colors.textDim : colors.border, bg: colors.bg });
        const thumb = canvas.style({ fg: colors.textDim, bg: colors.bg });
        for (let y = 0; y < pane.gutter.height; y++) {
          const inThumb = y >= pane.thumb.top && y < pane.thumb.top + pane.thumb.length;
          canvas.put(pane.gutter.x, pane.gutter.y + y, inThumb && pane.focused ? "▐" : "▕", 1, inThumb ? thumb : track);
        }
      }
      if (!pane.bordered) continue;
      const { outer } = pane;
      const line = broken ? colors.notice : pane.focused ? colors.accent : colors.textDim;
      box(canvas, outer, canvas.style({ fg: line, bg: colors.bg }));
      if (pane.title !== null) printFit(canvas, outer.x + 1, outer.y, pane.title, outer.width - 2, canvas.style({ fg: line, bg: colors.bg, flags: pane.focused ? STYLE_BOLD : 0 }));
      const room = Math.max(0, outer.width - 4);
      if (pane.banner && room > 0) {
        const fg = pane.banner.tone === "error" ? colors.dangerText : pane.banner.tone === "warn" ? colors.notice : colors.textDim;
        printFit(canvas, outer.x + 2, outer.y + outer.height - 1, ` ${pane.banner.text} `, room, canvas.style({ fg, bg: colors.bgElevated, flags: STYLE_BOLD }), true);
      }
    }
  });
}

/**
 * The banner of a pane drawn without a border (a tab's only pane): why its picture is not live, or who sizes it.
 * With no border to carry it, it goes in the row above the pane (the tab bar, or the narrow
 * screen's header) at that row's right end, clear of the narrow header's menu mark, so it never covers the pane's own
 * text. herdr has no such state on a pane, so there is no herdr place for it.
 */
function bannerParts(input: ChromeInput, colors: Colors, look: string): Part[] {
  return input.spots.filter((spot) => !spot.covered).flatMap((spot) => {
    const { outer, inner, gutter } = spot.cells;
    const bordered = outer.width !== inner.width + (gutter.width > 0 ? 1 : 0) && outer.height !== inner.height;
    const banner = bordered ? null : paneBanner(input.panes.get(spot.pane), input.link);
    if (!banner || outer.y === 0) return [];
    const text = ` ${banner.text} `;
    const right = outer.x + outer.width - (input.regions.narrow ? SWITCH_COLUMNS : 0);
    const width = Math.min(widthOf(text), right - outer.x);
    if (width <= 0) return [];
    const rect: Rect = { x: right - width, y: outer.y - 1, width, height: 1 };
    return [part(`banner:${spot.pane}`, rect, look, [text, banner.tone], (canvas) => {
      const fg = banner.tone === "error" ? colors.dangerText : banner.tone === "warn" ? colors.notice : colors.textDim;
      printFit(canvas, rect.x, rect.y, text, rect.width, canvas.style({ fg, bg: colors.bgElevated, flags: STYLE_BOLD }), true);
    })];
  });
}

/** Every chrome part and overlay of one frame pass. */
export function buildChrome(input: ChromeInput): BuiltChrome {
  const theme = input.theme ?? "dark";
  const depth = input.colors ?? "truecolor";
  const colors = themeColors(theme, depth);
  const look = `${theme}/${depth}`;
  const parts = [bordersPart(input, colors, look)];
  if (input.regions.sidebar.width > 0) parts.unshift(input.state.sidebarCollapsed ? railPart(input, sidebarColors(depth), look) : sidebarPart(input, sidebarColors(depth), look));
  if (input.regions.tabBar.width > 0) parts.push(tabBarPart(input, colors, look));
  const built = buildOverlays(input, colors);
  const { dim } = built;
  // under the dialogs and the mode bar: a borderless pane's banner first
  const overlays = [...bannerParts(input, colors, look), ...built.overlays];
  const copying = input.copying;
  if (!copying) return { parts, overlays, input: built.input, dim };
  for (const hint of copying.hints) {
    const rect = { x: hint.col, y: hint.row, width: hint.width, height: 1 };
    overlays.unshift(part(`copy-hint:${hint.digit}`, rect, look, hint.digit, (canvas, digit) => {
      const style = canvas.style({ fg: colors.primaryText, bg: colors.accent, flags: STYLE_BOLD });
      canvas.fill(style);
      canvas.put(rect.x, rect.y, String(digit), 1, style);
    }));
  }
  // copy mode's cursor is a cell of the pane drawn in the accent; the host's own cursor is hidden meanwhile
  if (copying.input !== null && copying.input !== "overlay" && built.input === null) {
    const point = copying.input;
    const scene = copying.pane;
    const gx = point.col - scene.rect.x + (scene.view?.col ?? 0);
    const gy = point.row - scene.rect.y + (scene.view?.row ?? 0);
    const grid = scene.grid.grid;
    const at = gy * grid.cols + gx;
    const text = gy >= 0 && gy < grid.rows && gx >= 0 && gx < grid.cols ? grid.text[at] || " " : " ";
    const wide = gy >= 0 && gy < grid.rows && gx >= 0 && gx < grid.cols && grid.width[at] === 2;
    const rect = { x: point.col, y: point.row, width: wide ? 2 : 1, height: 1 };
    overlays.unshift(part("copy-cursor", rect, look, [text, wide], (canvas) => {
      canvas.put(rect.x, rect.y, text, wide ? 2 : 1, canvas.style({ fg: colors.primaryText, bg: colors.accent, flags: STYLE_BOLD }));
    }));
    return { parts, overlays, input: "overlay", dim };
  }
  return { parts, overlays, input: built.input ?? copying.input, dim };
}
