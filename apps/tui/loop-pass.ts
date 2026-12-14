/**
 * The loop's render pass (CUTS 8.3, unit 17, step 2): each shown pane's picture copied, ONE write, then credit, then
 * panes whose first paint was drawn go live. The loop (loop.ts startLoop) owns every value the pass reads and sets; it
 * comes through `loop`, read and written each time it is used, and the parts and steps it calls come through `parts`.
 */
import { type ModelState, pickerShown } from "./model/reduce.ts";
import type { BehindWrite } from "./loop-input.ts";
import { type PaneLook, type PanePicture, type Pointer, type PointerScene, rowsAboveBottom } from "./view/mouse.ts";
import type { HitMap, Painter, PaneScene } from "./view/paint.ts";
import type { PaneSpot, ScreenShape } from "./view/screen.ts";
import type { TuiThemeMode } from "./theme.generated.ts";
import type { Panes, PaneView } from "./core/pane.ts";
import type { CopyView } from "./view/copy.ts";
import type { PaneScroll } from "./view/chrome-draw.ts";
import { type buildChrome, selectionColors } from "./view/chrome.ts";
import type { Size } from "./core/size.ts";
import { PASS_CREDIT_BYTES, STYLE_TABLE_LIMIT } from "./model/deadlines.ts";
import type { LoopOptions, Met } from "./loop.ts";

/** what the render pass reads and sets of the loop, each time it is used: the loop owns all of it */
export interface LoopPassState {
  ahead: (Met & { readonly of: ModelState }) | null;
  readonly behindWrite: BehindWrite | null;
  readonly draining: boolean;
  drawn: Map<string, PanePicture>;
  readonly ended: boolean;
  foreignAhead: boolean;
  readonly foreignMoves: number;
  hits: HitMap | null;
  inputAhead: boolean;
  readonly inputMoves: number;
  lastPass: number;
  overlayGeneration: number;
  paintedDelete: ModelState["overlays"][number] | undefined;
  paintedLayout: Pick<PointerScene, "tab" | "splits">;
  paintedOverlay: ModelState["overlays"][number] | undefined;
  paintedSpots: readonly PaneSpot[];
  readonly painter: Painter | null;
  readonly paneFocus: string | null;
  passOwed: boolean;
  passes: number;
  presented: { readonly pane: string | null; readonly overlay: boolean };
  readonly shape: ScreenShape | null;
  state: ModelState;
  readonly theme: TuiThemeMode;
  writes: number;
}

/** the loop's parts and the steps the render pass calls */
export interface LoopPassParts {
  readonly host: LoopOptions["host"];
  readonly panes: Panes;
  readonly pointer: Pointer;
  readonly copyView: CopyView;
  readonly chromeOf: (frameShape: ScreenShape, scroll: ReadonlyMap<string, PaneScroll>, copying: ReturnType<CopyView["draw"]>) => ReturnType<typeof buildChrome>;
  readonly copyScene: (scene: PaneScene) => PaneScene;
  readonly drainThenLive: (ready: string[]) => void;
  readonly layoutOf: (frameShape: ScreenShape) => Pick<PointerScene, "tab" | "splits">;
  readonly owePass: () => void;
  readonly rebuildPainter: () => void;
  readonly replay: () => void;
  readonly sceneNow: (styles: Painter["styles"], spot: PaneSpot, view?: PaneView) => { scene: PaneScene; actual: Size; filled: boolean };
  readonly scrollOf: (scroll: Map<string, PaneScroll>, pane: string, look: Pick<PaneLook, "history" | "grid">) => void;
  readonly sight: () => void;
}

export function loopPass(loop: LoopPassState, parts: LoopPassParts): (now: number) => void {
  const { host, panes, pointer, copyView, chromeOf, copyScene, drainThenLive, layoutOf, owePass, rebuildPainter, replay, sceneNow, scrollOf, sight } = parts;

  function pass(now: number): void {
    if (!loop.painter || !loop.shape || loop.ended) return;
    const releaseHeld = loop.behindWrite?.ready === true ? loop.behindWrite : null;
    const frameShape = loop.shape;
    const nextLayout = layoutOf(frameShape);
    const frameMoves = loop.inputMoves;
    const frameForeign = loop.foreignMoves;
    loop.passOwed = false;
    loop.lastPass = now;
    loop.passes++;
    // the style table only grows: past its limit the painter and every grid are made anew
    if (loop.painter.styles.get(STYLE_TABLE_LIMIT) !== undefined) rebuildPainter();
    const scenes: PaneScene[] = [];
    let copying: ReturnType<CopyView["draw"]> = null;
    const copied = new Set<string>();
    const nextDrawn = new Map<string, PanePicture>();
    const scroll = new Map<string, PaneScroll>();
    for (const spot of frameShape.spots) {
      if (spot.covered) continue;
      const view = panes.view(spot.pane);
      const { scene, actual, filled } = sceneNow(loop.painter.styles, spot, view);
      if (filled) copied.add(spot.pane);
      const copy = copyView.draw(copyScene(scene));
      if (copy) copying = copy;
      // copy mode clips the pane round its own cursor: the picture published is the one drawn
      const painted = copy?.pane ?? scene;
      const emulator = view?.emulator ?? null;
      const snapshot = filled && emulator ? emulator.frameScreen() : null;
      const look: PanePicture | null = snapshot?.ok && snapshot.value && emulator ? {
        rect: painted.rect, top: painted.view?.row ?? 0, left: painted.view?.col ?? 0, grid: actual, emulator,
        altScreen: snapshot.value.altScreen, screen: snapshot.value.screens, history: snapshot.value.history, contentVersion: snapshot.value.contentVersion,
      } : null;
      if (look) nextDrawn.set(spot.pane, look);
      if (look) scrollOf(scroll, spot.pane, look);
      const selection = pointer.shown(spot.pane, loop.paneFocus, look);
      scenes.push({ ...painted, scrolledBack: look !== null && rowsAboveBottom(look) > 0, ...(!copy && selection ? { selection: { ...selection, colors: selectionColors(loop.theme, host.colorDepth) } } : {}) });
    }
    const size = host.size();
    const frameMenu = loop.state.overlays.at(-1);
    // taken before the write, as the overlay is: input read during it may move the focus the frame does not show
    const frameFocus = loop.paneFocus;
    const chrome = chromeOf(frameShape, scroll, copying);
    const framePainter = loop.painter;
    const frame = loop.painter.paint({
      width: size.cols, height: size.rows, parts: chrome.parts,
      panes: scenes, overlays: chrome.overlays, focus: loop.paneFocus, input: chrome.input, dim: chrome.dim,
    });
    let taken = true;
    if (frame.bytes.length > 0) {
      loop.writes++;
      taken = host.write(frame.bytes);
    }
    loop.painter.taken(taken);
    if (loop.ended || !taken) return;
    loop.paintedDelete = framePainter === loop.painter && frameMenu?.kind === "confirm" && frameMenu.purpose === "remove_worktree"
      && chrome.overlays.some((part) => part.key === "overlay:confirm") ? frameMenu : undefined;
    loop.hits = frame.hits;
    loop.drawn = nextDrawn;
    loop.presented = { pane: frameFocus, overlay: frameMenu !== undefined };
    sight();
    loop.paintedLayout = nextLayout;
    loop.paintedSpots = frameShape.spots;
    if (loop.paintedOverlay !== frameMenu) {
      loop.paintedOverlay = frameMenu;
      loop.overlayGeneration++;
    }
    // a picker's row that stood in for one the world took is in a frame now: the same overlay, seen
    const shownPicker = pickerShown(loop.state, frameMenu);
    if (shownPicker !== loop.state) {
      loop.state = shownPicker;
      loop.paintedOverlay = loop.state.overlays.at(-1);
    }
    // this frame shows what the user's input did up to its composition; input read during its write is past it again
    if (loop.inputMoves === frameMoves) loop.inputAhead = false;
    if (loop.foreignMoves === frameForeign) loop.foreignAhead = false;
    loop.ahead = null;
    // credit after the write was taken: the focused pane first, then the others (the pane machine credits a covered pane nothing)
    let budget = PASS_CREDIT_BYTES;
    const order = [...frameShape.spots].sort((a, b) => Number(b.pane === loop.paneFocus) - Number(a.pane === loop.paneFocus));
    for (const spot of order) {
      if (budget <= 0) break;
      budget -= panes.credit(spot.pane, budget);
    }
    // bytes a covered pane owes stay owed by design (it takes no credit until the zoom ends): they owe no pass
    if (order.some((spot) => { const view = panes.view(spot.pane); return view !== undefined && !view.covered && view.owed > 0; })) owePass();
    const ready = [...copied].filter((pane) => panes.view(pane)?.ready);
    if (ready.length > 0 && !loop.draining) drainThenLive(ready);
    if (releaseHeld !== null && loop.behindWrite === releaseHeld) replay();
  }

  return pass;
}
