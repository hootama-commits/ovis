import { useEffect, type RefObject } from "react";
import { createDoubleTap } from "./doubleTap.ts";

/** A double tap on the grid pastes (Settings, a touch screen's terminal lens). */
export function useDoubleTapPaste({ hostRef, doubleTapPaste, pasteFromBar }: { hostRef: RefObject<HTMLDivElement | null>; doubleTapPaste: boolean; pasteFromBar: () => void }): void {
  useEffect(() => {
    const host = hostRef.current;
    if (!doubleTapPaste || !host) return;
    const taps = createDoubleTap();
    const point = (touch: Touch, event: TouchEvent) => ({ x: touch.clientX, y: touch.clientY, at: event.timeStamp });
    const onStart = (event: TouchEvent): void => {
      const touch = event.touches[0];
      if (touch) taps.start(point(touch, event), event.touches.length);
    };
    const onEnd = (event: TouchEvent): void => {
      const touch = event.changedTouches[0];
      if (!touch || event.touches.length > 0 || !taps.end(point(touch, event))) return;
      // the second tap pastes only: no word selection, zoom or focus of its own
      event.preventDefault();
      pasteFromBar();
    };
    const onMove = (event: TouchEvent): void => {
      const touch = event.touches[0];
      if (touch) taps.move(point(touch, event));
    };
    const onCancel = (): void => taps.cancel();
    host.addEventListener("touchstart", onStart, { capture: true, passive: true });
    host.addEventListener("touchmove", onMove, { capture: true, passive: true });
    host.addEventListener("touchend", onEnd, { capture: true, passive: false });
    host.addEventListener("touchcancel", onCancel, { capture: true, passive: true });
    return () => {
      host.removeEventListener("touchstart", onStart, { capture: true });
      host.removeEventListener("touchmove", onMove, { capture: true });
      host.removeEventListener("touchend", onEnd, { capture: true });
      host.removeEventListener("touchcancel", onCancel, { capture: true });
    };
  }, [doubleTapPaste, pasteFromBar]);
}
