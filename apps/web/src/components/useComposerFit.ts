import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { useFacesArrived } from "../lib/fontFaces.ts";
import type { Settings } from "../lib/settings-model.ts";
import { fitComposerStatus } from "./ComposerStatus.tsx";

export interface ComposerFitInput {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  measurementRef: RefObject<HTMLTextAreaElement | null>;
  surfaceRef: RefObject<HTMLDivElement | null>;
  statusRef: RefObject<HTMLDivElement | null>;
  hintRef: RefObject<HTMLSpanElement | null>;
  text: string;
  placeholder: string;
  settings: Settings;
  resolvedLanguage: string;
  setCardWidth: (width: number) => void;
}

/** Sizes the message box to its text and fits the status row to the card, again whenever either can have changed. */
export function useComposerFit({ textareaRef, measurementRef, surfaceRef, statusRef, hintRef, text, placeholder, settings, resolvedLanguage, setCardWidth }: ComposerFitInput) {
  const [boxWidth, setBoxWidth] = useState(0);


  // The app's faces swap in after the first paint (fonts/fonts.css, font-display: swap) and are
  // not as wide as the fallback they replace. No box changes size for that, so nothing else
  // would measure again: each face's arrival (lib/fontFaces.ts) renders the composer once more, which sizes the message
  // box (below) and fits the model label (fitStatus) with the face that is drawn.
  const facesLoaded = useFacesArrived();

  const sizeTextarea = useCallback(() => {
    const element = textareaRef.current;
    const measurement = measurementRef.current;
    if (!element || !measurement) return;
    // Measuring the live field at auto height enlarges the transcript and clamps its scroll.
    element.style.height = `${measurement.scrollHeight}px`;
  }, []);

  // A keystroke burst coalesces into one measure per frame: the first character schedules the
  // frame, the rest leave it pending, and the callback clears its own id so the next burst re-arms.
  const sizeFrame = useRef(0);
  useLayoutEffect(() => {
    if (sizeFrame.current !== 0) return;
    sizeFrame.current = requestAnimationFrame(() => {
      sizeFrame.current = 0;
      sizeTextarea();
    });
  }, [sizeTextarea, text]);
  useEffect(() => () => cancelAnimationFrame(sizeFrame.current), []);

  // Rare events (the placeholder showing or hiding, a box width change, a face arriving) resize in
  // the same layout pass: a synchronous measure costs nothing there and avoids a frame of
  // visibly-wrong height. It also drops any pending coalesced frame, which would only re-measure.
  useLayoutEffect(() => {
    cancelAnimationFrame(sizeFrame.current);
    sizeFrame.current = 0;
    sizeTextarea();
  }, [sizeTextarea, text.length === 0 ? placeholder : null, boxWidth, facesLoaded]);

  useEffect(() => {
    const frame = requestAnimationFrame(sizeTextarea);
    return () => cancelAnimationFrame(frame);
  }, [sizeTextarea, settings.chatFontSize, settings.chatFontFamily, settings.uiFontFamily, resolvedLanguage, settings.density]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setBoxWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fitStatus = useCallback((): void => {
    const status = statusRef.current;
    if (status) fitComposerStatus(status, surfaceRef.current, hintRef.current);
  }, []);

  useEffect(() => {
    const frame = requestAnimationFrame(fitStatus);
    return () => cancelAnimationFrame(frame);
  }, [fitStatus, settings.uiFontSize, settings.uiFontFamily,
    settings.chatFontSize, settings.chatFontFamily, settings.density]);

  // A resize fits the row on the next frame: marking it inside the observer's own callback can
  // change the card's height there, which the browser reports as a ResizeObserver loop. The status
  // column is watched too: a control beside it (Send for Stop, the mic) narrows it in a card of the
  // same width, and the name it holds is never cut
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const status = statusRef.current;
    if (!surface) return;
    let frame = 0;
    let width = Math.round(surface.getBoundingClientRect().width);
    let statusWidth = Math.round(status?.getBoundingClientRect().width ?? 0);
    setCardWidth(width);
    const observer = new ResizeObserver(() => {
      const next = Math.round(surface.getBoundingClientRect().width);
      const nextStatus = Math.round(status?.getBoundingClientRect().width ?? 0);
      if (next === width && nextStatus === statusWidth) return;
      statusWidth = nextStatus;
      if (next !== width) {
        width = next;
        setCardWidth(width);
      }
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitStatus);
    });
    observer.observe(surface);
    if (status) observer.observe(status);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);

  return { facesLoaded, fitStatus };
}
