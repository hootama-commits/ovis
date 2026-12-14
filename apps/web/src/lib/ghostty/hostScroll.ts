import { VIEW_MOVED_EVENT } from "./viewMoved.ts";

/** what the pane's host hears for its terminal's view, and the terminal answers */
export interface HostScrollTerminal {
  /** whether a wheel scrolls the terminal's own history */
  wheelScrolls(event: WheelEvent): boolean;
  cellHeight(): number;
  rows(): number;
  scrollPixels(pixels: number): void;
  /** a mouse press: a view between rows lands on whole rows */
  mousePressed(): void;
  /** a wheel, a swipe or herdr's view moved */
  viewMoved(): void;
  /** the screen's box changed */
  measure(): void;
}

/** listens on `host` and `screen` for what scrolls or sizes the terminal's view; returns what stops it */
export function listenHostScroll(host: HTMLElement, screen: HTMLElement, terminal: HostScrollTerminal): () => void {
  // a wheel over history this terminal keeps scrolls its view by its pixels, a line the height of a row; the input
  // layer turns it into a report or arrow keys where the program reads the mouse or its screen keeps no history
  const onWheel = (event: WheelEvent): void => {
    if (!terminal.wheelScrolls(event)) return;
    const cellH = terminal.cellHeight();
    terminal.scrollPixels(event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * cellH : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? event.deltaY * cellH * terminal.rows() : event.deltaY);
  };
  host.addEventListener("wheel", onWheel, { passive: true });
  // a mouse press lands on whole rows: the selection and the program read the row under the pointer from the grid
  const onPress = (event: PointerEvent): void => { if (event.pointerType === "mouse") terminal.mousePressed(); };
  host.addEventListener("pointerdown", onPress, { capture: true });
  const viewMoved = (): void => terminal.viewMoved();
  for (const gesture of ["wheel", "touchmove", VIEW_MOVED_EVENT]) host.addEventListener(gesture, viewMoved, { capture: true, passive: true });
  const resize = new ResizeObserver(() => terminal.measure());
  resize.observe(screen);
  return () => {
    host.removeEventListener("wheel", onWheel);
    host.removeEventListener("pointerdown", onPress, { capture: true });
    for (const gesture of ["wheel", "touchmove", VIEW_MOVED_EVENT]) host.removeEventListener(gesture, viewMoved, { capture: true });
    resize.disconnect();
  };
}
