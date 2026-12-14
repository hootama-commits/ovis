import type { HerdrAction } from "../../../packages/protocol/herdr-keys.ts";
import { CATALOGUE_BY_ID } from "./catalogue.ts";
import type { CopyAction } from "./copy-keys.ts";
import { clearDeadline, type Deadlines, NOTICE_SHOW_MS, NOTICES_KEPT, setDeadline } from "./deadlines.ts";
import type { Seen } from "./effects.ts";
import { directionalNeighbour, type Focus, focused, type Focused, focusOn, type PaneNode, shownZoom, type Target } from "./focus.ts";
import { type KeyAction, unlockChords } from "./keymap.ts";
import { field, HELP_OPEN, type Overlay } from "./overlays.ts";
import { pickerPlaces } from "./picker.ts";
import type { Acc, ModelState, ModeState, Notice } from "./reduce.ts";
import { NARROW_COLUMNS } from "./screen-size.ts";
import { switcherEntries, switcherStart } from "./switcher.ts";

function sameData(a: Readonly<Record<string, string | number>>, b: Readonly<Record<string, string | number>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function noticeDeadline(deadlines: Deadlines, notices: readonly Notice[]): Deadlines {
  return notices.length === 0 ? clearDeadline(deadlines, "notice") : setDeadline(deadlines, "notice", Math.min(...notices.map((n) => n.until)));
}

/** Shows a notice; the same code with the same data replaces the older one instead of stacking. */
export function notice(acc: Acc, code: string, data: Readonly<Record<string, string | number>>, at: number, calm = false): void {
  const s = acc.s;
  const shown: Notice = { id: s.nextNotice, code, data, until: at + NOTICE_SHOW_MS, ...(calm ? { calm: true } : {}) };
  const notices = [...s.notices.filter((n) => !(n.code === code && sameData(n.data, data))), shown].slice(-NOTICES_KEPT);
  acc.s = { ...s, notices, nextNotice: s.nextNotice + 1, deadlines: noticeDeadline(s.deadlines, notices) };
}

export function fire(acc: Acc, name: string, at: number): void {
  const s = acc.s;
  const due = s.deadlines.get(name);
  if (due === undefined || due > at) return;
  if (name === "notice") {
    const notices = s.notices.filter((n) => n.until > at);
    acc.s = { ...s, notices, deadlines: noticeDeadline(s.deadlines, notices) };
  }
}

/** Whether the host is a narrow screen (a size not yet told is not). */
const narrowHost = (s: ModelState): boolean => s.host.cols > 0 && s.host.cols <= NARROW_COLUMNS;

/** The switcher as it opens, its cursor on the shown workspace. */
function openSwitcher(s: ModelState): Overlay {
  return { kind: "switcher", cursor: switcherStart(s.world, s.focus), entries: switcherEntries(s.world, s.focus) };
}

/**
 * Focus moved by the user. In a tab whose shared zoom covers the pane now shown, the zoom follows it with one layout write
 * (herdr: a zoomed tab shows its focused pane), so the keys that move focus keep working while a pane is zoomed.
 */
export function focusTo(acc: Acc, focus: Focus): void {
  const s = acc.s;
  const { tab } = focused(s.world, focus);
  const requested = tab && focus.panes[tab.id];
  const zoom = shownZoom(tab);
  if (tab && requested && zoom && requested !== zoom && s.host.cols > 0) {
    // the pane this move leaves, read before focus changes: in another tab, `focus` already shows that tab's zoomed pane
    const before = focused(s.world, s.focus).pane?.id ?? null;
    // A refused or lost write must change neither what unzoom restores nor where last-pane goes.
    acc.s = { ...s, focus: { ...focus, panes: s.focus.panes, previous: s.focus.previous }, following: null };
    acc.effects.push({ type: "run", action: "zoom_follow", target: { kind: "pane", id: requested }, zoomTab: tab.id, zoomFrom: before, index: null, name: null });
  } else acc.s = { ...s, focus, following: null };
}

export function setMode(acc: Acc, mode: ModeState): void {
  const was = acc.s.mode;
  // copy mode ends on the screen in the order of the input that ended it: the scroll offset it was entered at comes back
  // before anything later in the same read (text for the pane, copy mode entered again) meets the pane
  if (was.name === "copy" && !(mode.name === "copy" && mode.pane === was.pane)) acc.effects.push({ type: "copy", pane: was.pane, command: { kind: "leave" } });
  acc.s = { ...acc.s, mode };
}

export function moveFocus(acc: Acc, target: Target | undefined): void {
  if (target === undefined) return;
  const focus = focusOn(acc.s.world, acc.s.focus, target);
  if (focus !== null) focusTo(acc, focus);
}

/** The item `step` places from `id` in `list`, wrapping round. */
function around<T extends { readonly id: string }>(list: readonly T[], id: string | undefined, step: number): T | undefined {
  if (list.length === 0) return undefined;
  const at = list.findIndex((item) => item.id === id);
  return list[(((at < 0 ? 0 : at) + step) % list.length + list.length) % list.length];
}

const NAVIGATE_FOCUS: Readonly<Record<string, HerdrAction>> = {
  navigate_pane_left: "focus_pane_left", navigate_pane_down: "focus_pane_down", navigate_pane_up: "focus_pane_up", navigate_pane_right: "focus_pane_right",
};

/** The actions of the screen's own modes and its lock. */
export function runLocal(acc: Acc, action: Exclude<KeyAction, HerdrAction | CopyAction>, index: number | null, at: number): void {
  const s = acc.s;
  const shown = focused(s.world, s.focus);
  switch (action) {
    case "lock":
      if (s.locked) acc.s = { ...s, locked: false };
      else if (unlockChords(s.keymap).length === 0) notice(acc, "lock_unbound", {}, at);
      else {
        acc.s = { ...s, locked: true, overlays: [] };
        setMode(acc, { name: "terminal" });
      }
      return;
    case "menu":
      // a narrow screen has herdr's switcher, which holds the menu, where a wide one has its menu button
      acc.s = { ...s, overlays: [...s.overlays, narrowHost(s) ? openSwitcher(s) : { kind: "menu", cursor: 0 }] };
      return;
    case "navigate_workspace_up":
    case "navigate_workspace_down": {
      if (s.mode.name !== "navigate") return;
      const next = around(s.world.workspaces, s.mode.preview ?? undefined, action === "navigate_workspace_up" ? -1 : 1);
      setMode(acc, { name: "navigate", preview: next?.id ?? null });
      return;
    }
    case "navigate_pane_left":
    case "navigate_pane_down":
    case "navigate_pane_up":
    case "navigate_pane_right":
      runHerdr(acc, NAVIGATE_FOCUS[action]!, null, at);
      return;
    case "navigate_focus":
      if (s.mode.name === "navigate" && s.mode.preview !== null) moveFocus(acc, { kind: "workspace", id: s.mode.preview });
      setMode(acc, { name: "terminal" });
      return;
    case "navigate_index": {
      const workspace = index === null ? undefined : s.world.workspaces[index - 1];
      if (workspace !== undefined) {
        moveFocus(acc, { kind: "workspace", id: workspace.id });
        setMode(acc, { name: "terminal" });
      }
      return;
    }
    case "navigate_cycle_next":
    case "navigate_cycle_previous":
      moveFocus(acc, target(around(shown.tab?.panes ?? [], shown.pane?.id, action === "navigate_cycle_next" ? 1 : -1), "pane"));
      return;
    case "navigate_move_up":
    case "navigate_move_down":
      if (s.mode.name === "navigate" && s.mode.preview !== null) acc.effects.push({ type: "run", action, target: { kind: "workspace", id: s.mode.preview }, index: null, name: null });
      return;
    case "navigate_move_pane": {
      if (s.mode.name !== "navigate" || s.mode.preview === null) return;
      if (shown.pane === null || shown.tab === null) {
        notice(acc, "nothing_focused", { action }, at);
        return;
      }
      // the new tab there takes the pane's name, else its tab's
      acc.effects.push({ type: "run", action, target: { kind: "pane", id: shown.pane.id }, index: null, name: shown.pane.name || shown.tab.name, to: s.mode.preview });
      setMode(acc, { name: "terminal" });
      return;
    }
    case "navigate_cancel":
    case "resize_leave":
      setMode(acc, { name: "terminal" });
      return;
    default: {
      const never: never = action;
      return never;
    }
  }
}

/** The terminals of `panes` as the screen shows them. */
export function seenOf(panes: readonly PaneNode[]): Seen[] {
  return panes.map((pane) => ({ id: pane.id, created: pane.created ?? null }));
}

function target<T extends { readonly id: string }>(node: T | undefined | null, kind: Target["kind"]): Target | undefined {
  return node === undefined || node === null ? undefined : { kind, id: node.id };
}

/** One of herdr's actions: a parity one shows a notice naming it; a built one gives its effect. */
export function runHerdr(acc: Acc, action: HerdrAction, index: number | null, at: number, place?: Focused): void {
  const entry = CATALOGUE_BY_ID[action];
  if (entry.status === "parity") {
    notice(acc, "not_built", { action }, at);
    return;
  }
  const s = acc.s;
  // where it works: what a right-click menu was opened on, else what is focused
  const shown = place ?? focused(s.world, s.focus);
  const pushOverlay = (overlay: Overlay) => { acc.s = { ...acc.s, overlays: [...acc.s.overlays, overlay] }; };
  const runOn = (on: Target | undefined | null, name: string | null = null) => {
    const neighbor = directionalNeighbour(shown.tab, shown.pane, action);
    if (on === undefined || on === null) notice(acc, "nothing_focused", { action }, at);
    else acc.effects.push({ type: "run", action, target: on, index, name, ...(neighbor === undefined ? {} : { neighbor }) });
  };
  switch (action) {
    case "help":
      pushOverlay(HELP_OPEN);
      return;
    case "goto":
      // the picker opens on the terminal in front, as herdr's does
      pushOverlay({ kind: "goto", field: field(""), searching: false, places: pickerPlaces(s.world), chosen: focused(s.world, s.focus).pane?.id ?? null });
      return;
    case "workspace_picker":
      // herdr's prefix+w opens its switcher on a narrow screen, navigate mode on a wide one
      if (narrowHost(s)) acc.s = { ...s, overlays: [...s.overlays, openSwitcher(s)] };
      else setMode(acc, { name: "navigate", preview: shown.workspace?.id ?? null });
      return;
    case "copy_mode":
      if (shown.pane === null) notice(acc, "nothing_focused", { action }, at);
      else {
        const pane = shown.pane.id;
        setMode(acc, { name: "copy", pane, phase: "browse" });
        acc.effects.push({ type: "copy", pane, command: { kind: "enter" } });
      }
      return;
    case "resize_mode":
      if (shown.pane === null) notice(acc, "nothing_focused", { action }, at);
      else setMode(acc, { name: "resize" });
      return;
    case "detach":
      acc.effects.push({ type: "quit" });
      return;
    case "reload_config":
      acc.effects.push({ type: "reload_keys" });
      return;
    case "toggle_sidebar":
      acc.s = { ...s, sidebarCollapsed: !s.sidebarCollapsed };
      return;
    case "rename_workspace":
    case "rename_tab":
    case "rename_pane": {
      const node = action === "rename_workspace" ? shown.workspace : action === "rename_tab" ? shown.tab : shown.pane;
      const kind = action === "rename_workspace" ? "workspace" : action === "rename_tab" ? "tab" : "pane";
      if (node === null) notice(acc, "nothing_focused", { action }, at);
      else pushOverlay({ kind: "text", purpose: action, target: { kind, id: node.id }, field: field(node.name) });
      return;
    }
    case "new_tab":
      if (shown.workspace === null) notice(acc, "nothing_focused", { action }, at);
      // herdr fills in the number the new tab will have
      else pushOverlay({ kind: "text", purpose: "new_tab", target: { kind: "workspace", id: shown.workspace.id }, field: field(String(shown.workspace.tabs.length + 1)) });
      return;
    case "close_workspace":
    case "close_tab":
    case "close_pane": {
      const workspace = shown.workspace;
      const node = action === "close_workspace" ? workspace : action === "close_tab" ? shown.tab : shown.pane;
      if (workspace === null || node === null) {
        notice(acc, "nothing_focused", { action }, at);
        return;
      }
      const all = workspace.tabs.flatMap((tab) => tab.panes);
      const ends = action === "close_pane" ? [shown.pane!] : action === "close_tab" ? shown.tab!.panes : all;
      // as herdr: only a close that ends the whole workspace asks first
      if (ends.length >= all.length) pushOverlay({ kind: "confirm", purpose: "close_workspace", target: { kind: "workspace", id: workspace.id }, seen: seenOf(all) });
      else acc.effects.push({ type: "run", action, target: { kind: action === "close_tab" ? "tab" : "pane", id: node.id }, index, name: null, seen: seenOf(ends) });
      return;
    }
    case "previous_workspace":
    case "next_workspace":
      moveFocus(acc, target(around(s.world.workspaces, shown.workspace?.id, action === "next_workspace" ? 1 : -1), "workspace"));
      if (s.mode.name === "navigate") setMode(acc, { name: "navigate", preview: acc.s.focus.workspace });
      return;
    case "previous_tab":
    case "next_tab":
      moveFocus(acc, target(around(shown.workspace?.tabs ?? [], shown.tab?.id, action === "next_tab" ? 1 : -1), "tab"));
      return;
    case "switch_tab":
      moveFocus(acc, target(index === null ? undefined : shown.workspace?.tabs[index - 1], "tab"));
      return;
    case "switch_workspace":
      moveFocus(acc, target(index === null ? undefined : s.world.workspaces[index - 1], "workspace"));
      return;
    case "cycle_pane_next":
    case "cycle_pane_previous":
      moveFocus(acc, target(around(shown.tab?.panes ?? [], shown.pane?.id, action === "cycle_pane_next" ? 1 : -1), "pane"));
      return;
    case "last_pane":
      moveFocus(acc, s.focus.previous === null ? undefined : { kind: "pane", id: s.focus.previous });
      return;
    case "new_workspace":
      acc.effects.push({ type: "run", action, target: null, index, name: null });
      return;
    case "open_notification_target": {
      // the next agent that needs the user, after the one shown, round; from any other pane the first
      const waiting = s.world.waiting ?? [];
      if (waiting.length === 0) notice(acc, "nothing_waiting", {}, at, true);
      else moveFocus(acc, { kind: "pane", id: waiting[(waiting.indexOf(shown.pane?.id ?? "") + 1) % waiting.length]! });
      return;
    }
    case "previous_agent":
    case "next_agent": {
      const agents = s.world.agents ?? [];
      const step = action === "next_agent" ? 1 : -1;
      const here = agents.indexOf(shown.pane?.id ?? "");
      // from a pane that runs no agent: the first agent going down the list, the last going up
      const next = here < 0 ? (step > 0 ? 0 : agents.length - 1) : (here + step + agents.length) % agents.length;
      moveFocus(acc, target(agents[next] === undefined ? undefined : { id: agents[next]! }, "pane"));
      return;
    }
    case "focus_agent": {
      const pane = index === null ? undefined : s.world.agents?.[index - 1];
      moveFocus(acc, target(pane === undefined ? undefined : { id: pane }, "pane"));
      return;
    }
    case "move_tab_previous":
    case "move_tab_next":
      runOn(target(shown.tab, "tab"));
      return;
    case "focus_pane_left":
    case "focus_pane_down":
    case "focus_pane_up":
    case "focus_pane_right": {
      const neighbour = directionalNeighbour(shown.tab, shown.pane, action);
      if (neighbour != null) moveFocus(acc, { kind: "pane", id: neighbour });
      return;
    }
    case "swap_pane_left":
    case "swap_pane_down":
    case "swap_pane_up":
    case "swap_pane_right":
    case "split_vertical":
    case "split_horizontal":
    case "zoom":
    case "resize_pane_left":
    case "resize_pane_down":
    case "resize_pane_up":
    case "resize_pane_right":
      runOn(target(shown.pane, "pane"));
      return;
    case "settings":
    case "new_worktree":
    case "open_worktree":
    case "remove_worktree":
    case "edit_scrollback":
    case "clear_pane":
      // parity entries: answered above
      return;
    default: {
      const never: never = action;
      return never;
    }
  }
}
