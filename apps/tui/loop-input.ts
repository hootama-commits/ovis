/**
 * The loop's user input (CUTS 8.3, unit 17): an input event through the state core, or held behind a layout write, and
 * an effect performed. The loop (loop.ts startLoop) owns all of its state; what the input reads of it comes through
 * `loop`, read each time it is used, and the parts and steps it calls come through `parts`.
 */
import type { Effect, MouseInput } from "./model/effects.ts";
import type { DeferredMouse, PaneLook, Pointer, PointerAct, PointerScene } from "./view/mouse.ts";
import { type Following, type ModelEvent, type ModelState, reduce } from "./model/reduce.ts";
import type { LayoutDone, LayoutWrites } from "./core/layout.ts";
import type { HitMap, Painter, PaneScene } from "./view/paint.ts";
import type { PaneSpot, ScreenShape } from "./view/screen.ts";
import type { CopyView } from "./view/copy.ts";
import type { PaneInput, Panes, PaneView } from "./core/pane.ts";
import type { DividerWrites } from "./core/divider.ts";
import type { ScreenRange } from "./emulator/index.ts";
import type { Size } from "./core/size.ts";
import { focused } from "./model/focus.ts";
import { BEHIND_WRITE_BYTES, BEHIND_WRITE_EVENTS } from "./model/deadlines.ts";
import type { LoopClock, LoopOptions } from "./loop.ts";

export type HeldInput = (Extract<Effect, { type: "held_pane" }> & { readonly unassigned: boolean })
  | { type: "held_mouse"; input: MouseInput; continuation: boolean; route: DeferredMouse };

/**
 * What the user typed, pasted or clicked while a layout write that one of their actions started is under way: it
 * waits behind that write, in order, and goes through once the write is done, so it meets the layout the write
 * leaves (the pane a close focuses, the pane a split follows), as a later read would. null when no write holds it.
 * What waits is classified when read: pane input, and mouse reports bound to what they meet. A detach never waits,
 * and any other action, overlay or mode input is refused when it is read. `armed`: the prefix state of what was read,
 * kept apart so a refused chord takes no place in what waits. `awaiting`: the write is done
 * and the screen does not show what it did yet: the pane it made or moved (`follow`: what waits goes there once
 * focus follows it), or the panes a close ended still in the world (`gone`: what waits goes through once they left
 * and focus moved off them). It is refused if that is not so by `until`, never sent to the pane focused before.
 * `bytes`: the text among what waits (typed, pasted, or carried by a key); `full`: what waits reached
 * BEHIND_WRITE_EVENTS or BEHIND_WRITE_BYTES, and nothing more waits.
 */
export interface BehindWrite {
  readonly events: HeldInput[];
  /** the prefix state of what was read during the hold, kept apart from what waits */
  armed: boolean;
  /** Only a prefix begun in terminal context may survive release; overlay prefixes recognize held detach only. */
  terminalArmed: boolean;
  readonly mouse: ReturnType<Pointer["defer"]>;
  /** the buttons whose press was refused when it was read: their drag and their release go with it, and wait for nothing */
  readonly refused: Set<MouseInput["button"]>;
  /** Only the owning write's success can supply a recipient for input read without a pane. */
  inputTarget: string | null;
  awaiting: ({ readonly kind: "follow"; readonly following: Following } | { readonly kind: "gone"; readonly done: LayoutDone } | { readonly kind: "zoom"; readonly read: AbortController }) & { readonly until: number } | null;
  bytes: number;
  full: boolean;
  ready: boolean;
}

/** what the loop holds now, read when it is used: a turn changes it between two reads */
export interface LoopInputState {
  readonly state: ModelState;
  readonly painter: Painter | null;
  readonly shape: ScreenShape | null;
  readonly hits: HitMap | null;
  readonly paintedOverlay: ModelState["overlays"][number] | undefined;
  readonly overlayGeneration: number;
  readonly closing: boolean;
  readonly behindWrite: BehindWrite | null;
  readonly replaying: boolean;
}

/** the loop's parts and its steps that the input reaches */
export interface LoopInputParts {
  readonly options: LoopOptions;
  readonly clock: LoopClock;
  readonly act: (code: string) => void;
  readonly pointer: Pointer;
  readonly copyView: CopyView;
  readonly panes: Panes;
  readonly dividers: DividerWrites;
  readonly layout: LayoutWrites;
  readonly busy: (action: string) => void;
  readonly copy: (pane: string, range: ScreenRange, contentVersion: number) => void;
  readonly copyScene: (scene: PaneScene) => PaneScene;
  readonly dispatch: (event: ModelEvent, route?: DeferredMouse) => void;
  readonly drop: (reason: string, notify?: boolean) => void;
  readonly holdUntil: (writing: Promise<LayoutDone>, zoom?: { tab: string; pane: string; from: string | null }) => void;
  readonly lookOf: (pane: string) => PaneLook | null;
  readonly owePass: () => void;
  readonly pointerScene: () => PointerScene;
  readonly quit: () => void;
  readonly rereadBranches: () => void;
  readonly reshow: () => void;
  readonly routeMouse: (event: MouseInput, over: "overlay" | "screen", route?: DeferredMouse) => void;
  readonly sceneNow: (styles: Painter["styles"], spot: PaneSpot, view?: PaneView) => { scene: PaneScene; actual: Size; filled: boolean };
  readonly toPane: (pane: string, input: PaneInput) => void;
  readonly writeCopy: (text: string) => void;
}

export function loopInput(loop: LoopInputState, parts: LoopInputParts) {
  const { options, clock, act, pointer, copyView, panes, dividers, layout, busy, copy, copyScene, dispatch, drop, holdUntil, lookOf, owePass, pointerScene, quit, rereadBranches, reshow, routeMouse, sceneNow, toPane, writeCopy } = parts;

  /**
   * A user's input event: through the state core now, or behind the layout write under way. A detach among what would
   * wait leaves at once: a user leaving never waits for a write (what waited, typed before it, goes nowhere). A layout
   * action among it is refused now: once the write is done it would meet another layout and act on another target.
   */
  function userInput(event: ModelEvent): void {
    // nothing after a detach goes anywhere, from the same read either: the screen is leaving
    if (loop.closing) return;
    // the host's focus waits in order too: a focus loss returns an armed prefix to Idle, for the read-ahead and the replay alike
    if (loop.behindWrite === null || !(event.type === "key" || event.type === "text" || event.type === "paste" || event.type === "mouse" || event.type === "focus")) {
      dispatch(event);
      return;
    }
    // What waits is classified now: pane input, or a mouse report bound to what it meets. Overlay and mode input,
    // refused chords and prefixes take no place in it; the prefix state is kept apart.
    const pieces: HeldInput[] = [];
    if (event.type === "mouse") {
      // the pointer passing with no button held (the host reports every move, for the menus' hover) is no input to keep:
      // by the time the write is done it says nothing true, and it takes no place among what waits
      if (event.action === "motion" && event.button === undefined) return;
      const scene = pointerScene();
      const continuation = loop.behindWrite.mouse.continuation(event);
      if (!continuation) {
        const { refused } = loop.behindWrite;
        if (event.action !== "press") {
          // what follows a press refused here is refused with it, and takes no place among what waits
          if (refused.has(event.button)) {
            if (event.action === "release") refused.delete(event.button);
            return;
          }
        } else refused.delete(event.button);
        const blocked = loop.state.overlays.length > 0 || loop.state.mode.name !== "terminal";
        // the last accepted frame's overlay owns its cells even once the model closed it
        const hit = loop.hits?.at(event.col, event.row);
        if (blocked || (hit && "part" in hit && (hit.part.startsWith("overlay:") || hit.id === "menu"))) {
          // only a press asks for something: the release of the click that chose a menu's entry (and started this very
          // write), or the pointer passing over the menu, is refused without a word
          if (event.action === "press") {
            refused.add(event.button);
            busy(loop.state.overlays.at(-1)?.kind ?? (blocked ? loop.state.mode.name : "menu"));
          }
          return;
        }
        // a right press goes to a program or opens a menu on what it meets when it is read. A menu is refused now, as
        // the key that opens an overlay is; a press that goes nowhere waits for nothing
        const right = event.action === "press" && event.button === "right" ? pointer.rightPressGoes(event, scene) : null;
        if (right === "menu" || right === "nowhere") {
          refused.add(event.button);
          if (right === "menu") busy("context");
          return;
        }
        const route = loop.behindWrite.mouse.bind(event, scene);
        const owner = loop.overlayGeneration;
        pieces.push({ type: "held_mouse", input: event, continuation: false,
          // a right press that waited goes to the program it was read for, or nowhere: it opens no menu after the write
          route: (over, now) => owner === loop.overlayGeneration && loop.paintedOverlay === loop.state.overlays.at(-1) && (right === null || pointer.rightPressGoes(event, now) === "program")
            ? route(over, now) : pointer.cancel(now, event.at) });
      } else pieces.push({ type: "held_mouse", input: event, continuation: true, route: loop.behindWrite.mouse.bind(event, scene) });
    }
    // read the event the way the loop would, then each rest of a read it hands back, in order. The hold parser knows
    // pane input, prefix chords and detach only: it never runs the overlay or mode ladder
    const units: ModelEvent[] = [event];
    for (let next = units.shift(); next !== undefined; next = units.shift()) {
      const before = { ...loop.state, armed: loop.behindWrite.armed };
      const step = reduce(before, next, true);
      loop.behindWrite.armed = step.state.armed;
      if (!step.state.armed) loop.behindWrite.terminalArmed = false;
      else if (step.prefixStarted) loop.behindWrite.terminalArmed = before.overlays.length === 0 && before.mode.name === "terminal";
      for (const notice of step.state.notices) {
        if (notice.id >= before.nextNotice) dispatch({ type: "notice", code: notice.code, data: notice.data, ...(notice.calm ? { calm: true } : {}), at: clock.now() });
      }
      for (const effect of step.effects) {
        if (effect.type === "quit") {
          drop("detach", false);
          perform({ type: "quit" });
          return;
        }
        if (effect.type === "input") units.push(effect.event);
        if (effect.type === "busy") busy(effect.action);
        if (effect.type === "held_pane") pieces.push({ ...effect, unassigned: focused(before.world, before.focus).pane === null });
      }
    }
    // the host's focus is no pane input: the screen takes it now, after the hold's prefix state took it in order
    if (event.type === "focus") dispatch(event);
    if (loop.behindWrite.full) return;
    // the text a key typed (a kitty key reports it) costs its bytes too, as the same text read as text does
    const bytes = pieces.reduce((sum, piece) => sum + (piece.type === "held_pane" ? Buffer.byteLength(piece.input.text ?? "") : 0), 0);
    if (loop.behindWrite.events.length + pieces.length > BEHIND_WRITE_EVENTS || loop.behindWrite.bytes + bytes > BEHIND_WRITE_BYTES) {
      // nothing more waits, so what goes through later keeps its order and no paste is cut; a detach still leaves above
      loop.behindWrite.full = true;
      dispatch({ type: "notice", code: "input_dropped", data: { reason: "full" }, at: clock.now() });
      return;
    }
    loop.behindWrite.events.push(...pieces);
    loop.behindWrite.bytes += bytes;
  }

  function perform(effect: Effect, route?: DeferredMouse): void {
    switch (effect.type) {
      case "held_pane": {
        // Classification needs no current destination; the completed write supplies it at replay.
        const pane = focused(loop.state.world, loop.state.focus).pane;
        if (pane !== null) perform({ type: "pane", pane: pane.id, input: effect.input });
        return;
      }
      case "copy": {
        // a copy command reads the pane as it is now, not as the last frame drew it: what one read holds (a scroll, hint
        // mode, a label) acts as it does read apart, with a frame between each
        const spot = effect.command.kind === "leave" ? undefined : loop.shape?.spots.find((spot) => spot.pane === effect.pane && !spot.covered);
        const shownScene = loop.painter && spot ? sceneNow(loop.painter.styles, spot).scene : undefined;
        const answer = copyView.run(effect, panes.view(effect.pane), shownScene && copyScene(shownScene));
        // copy mode takes the mouse from here and swallows what it reads of it, a release too: a gesture under way ends now,
        // where its press went (a program that got the press gets its release, a divider its last ratio)
        if (effect.command.kind === "enter" && !answer.close) for (const step of pointer.cancel(pointerScene(), clock.now())) performPointer(step);
        if (answer.text !== undefined) writeCopy(answer.text);
        if (answer.close) dispatch({ type: "copy_closed", pane: effect.pane });
        if (answer.unavailable) dispatch({ type: "notice", code: "copy_unavailable", at: clock.now() });
        owePass();
        return;
      }
      case "pane":
        for (const step of pointer.typed(effect.pane, lookOf(effect.pane))) performPointer(step);
        toPane(effect.pane, effect.input);
        rereadBranches();
        return;
      case "run": {
        act(`run:${effect.action}`);
        if ((loop.behindWrite !== null || loop.replaying) && layout.writes(effect)) {
          busy(effect.action);
          return;
        }
        const writing = layout.run(effect);
        if (writing !== null) {
          // the pane the move left is the reducer's, taken before focus changed tabs: the state here already shows the new tab
          holdUntil(writing, effect.zoomTab && effect.target?.kind === "pane"
            ? { tab: effect.zoomTab, pane: effect.target.id, from: effect.zoomFrom ?? null } : undefined);
          return;
        }
        // An action without a performer is reported, never silently swallowed.
        dispatch({ type: "notice", code: "not_built", data: { action: effect.action }, at: clock.now() });
        return;
      }
      case "input":
        // the rest of a text run, behind the action before it: it meets the focus and mode that action left
        userInput(effect.event);
        return;
      case "quit":
        act("quit");
        quit();
        return;
      case "clipboard":
        writeCopy(effect.text);
        return;
      case "reload_keys":
        act("reload_keys");
        dispatch({ type: "keys", keys: options.readKeys ? options.readKeys() : options.keys, at: clock.now() });
        return;
      case "busy":
        busy(effect.action);
        return;
      case "mouse":
        act(`mouse:${effect.over}`);
        routeMouse(effect.event, effect.over, route);
        return;
      case "host_reply":
        return;
    }
  }

  function performPointer(step: PointerAct): void {
    switch (step.kind) {
      case "select":
        dispatch({ type: "select", target: step.target, at: clock.now() });
        return;
      case "action":
        dispatch({ type: "action", action: step.action, at: clock.now() });
        return;
      case "forward":
        toPane(step.pane, step.event);
        return;
      case "scroll":
        // the emulator marks every row of its screen changed when the screen moves: the next pass draws them all
        panes.view(step.pane)?.emulator?.scrollFromBottom(step.fromBottom);
        owePass();
        return;
      case "copy":
        copy(step.pane, step.range, step.contentVersion);
        return;
      case "divider":
        act(`divider:${step.done ? "done" : "move"}`);
        dividers.move(step.grab, step.tab, step.name, step.ratio, step.done);
        reshow();
        owePass();
        return;
      case "redraw":
        owePass();
        return;
      case "close_overlay":
        dispatch({ type: "close_overlay", at: clock.now() });
        return;
      case "context":
        act(`context:${step.target.kind}`);
        dispatch({ type: "context", target: step.target, cell: step.cell, at: clock.now() });
        return;
      case "choose_heading":
        dispatch({ type: "key", key: "ENTER", mods: {}, action: "press", at: clock.now() } as ModelEvent);
        return;
      case "hover":
        dispatch({ type: "hover", entry: step.entry, ...(step.heading ? { heading: true } : {}), at: clock.now() });
        return;
      case "choose":
        // its rows are the top overlay's as the pointer met them (`overlayShown`): the entry's index names the same entry here
        dispatch({ type: "choose", entry: step.entry, at: clock.now() });
        return;
      case "button":
        dispatch(step.button === "accept"
          ? { type: "key", key: "ENTER", mods: {}, action: "press", at: clock.now() }
          : { type: "key", key: "c", mods: { ctrl: true }, action: "press", at: clock.now() });
        return;
    }
  }

  return { userInput, perform, performPointer };
}
