import { useCallback, useEffect, type RefObject } from "react";
import type { GhosttyTerminal } from "./ghostty/terminal.ts";
import { keyboardTypingField, keyboardUp } from "./keyboard.ts";
import { keyboardControl } from "./keyboardControl.ts";
import { modalOpen } from "./focus.ts";

export interface KeyboardRequestInputs {
  paneId: string | null;
  active: boolean;
  presented: boolean;
  keyboardOwner: string;
  keyboardOwnerRef: RefObject<string>;
  setKeyboardRequested: (requested: boolean) => void;
  keyboardControlUsableRef: RefObject<boolean>;
  keyboardToggleFocusRef: RefObject<boolean>;
  stackRef: RefObject<HTMLDivElement | null>;
  termRef: RefObject<GhosttyTerminal | null>;
  activeRef: RefObject<boolean>;
  presentedRef: RefObject<boolean>;
  observeRef: RefObject<boolean>;
  heldRef: RefObject<boolean>;
  endedRef: RefObject<boolean>;
  releasedRef: RefObject<boolean>;
  composingRef: RefObject<boolean>;
  lineComposingRef: RefObject<boolean>;
  compositionCommitPendingRef: RefObject<boolean>;
}

/** The keyboard the key bar's control asked for (Settings > Keyboard only from the key bar), its owner's release, and the control's tap. */
export function useKeyboardRequest({ paneId, active, presented, keyboardOwner, keyboardOwnerRef, setKeyboardRequested, keyboardControlUsableRef, keyboardToggleFocusRef, stackRef, termRef, activeRef, presentedRef, observeRef, heldRef, endedRef, releasedRef, composingRef, lineComposingRef, compositionCommitPendingRef }: KeyboardRequestInputs): () => void {
  useEffect(() => {
    setKeyboardRequested(false);
    let up = keyboardUp();
    const unsubscribe = keyboardControl.subscribe(() => {
      const now = keyboardUp();
      if (up && !now) setKeyboardRequested(false);
      up = now;
    });
    const stack = stackRef.current;
    let timer: number | null = null;
    const onFocusOut = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const focused = document.activeElement;
        if (!(focused instanceof HTMLElement && stack?.contains(focused) === true && focused.matches(".terminal-input-text, .xterm-helper-textarea"))) setKeyboardRequested(false);
      }, 0);
    };
    const onFocusIn = (event: FocusEvent): void => {
      if (!keyboardControlUsableRef.current && event.target instanceof HTMLElement && event.target.matches(".terminal-input-text, .xterm-helper-textarea")) setKeyboardRequested(true);
    };
    stack?.addEventListener("focusout", onFocusOut);
    stack?.addEventListener("focusin", onFocusIn);
    return () => {
      unsubscribe();
      stack?.removeEventListener("focusout", onFocusOut);
      stack?.removeEventListener("focusin", onFocusIn);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [paneId]);
  useEffect(() => {
    if (!active || !presented) return;
    return () => keyboardControl.release(keyboardOwner);
  }, [active, presented, keyboardOwner]);

  // the key bar's keyboard control: the soft keyboard for the current input mode, shown or put away
  // without a key, a mode change, a fit or a resize (the grid under a keyboard stays, #1045). Label
  // and tap share lib/keyboardControl.ts's tap word, so a mid-animation keyboard cannot read the tap
  // for itself. The focus runs inside the tap's own gesture, which is what lets a phone raise its
  // keyboard; Show's blur-and-refocus of an already focused field is a new input session, which a
  // keyboard a back gesture put away needs. A composition in either field, a commit on its way or a
  // paste reading the clipboard refuses the tap outright: nothing runs later, no compositionend is
  // forced. Safari's Hangul or dictation preedit has no composition events and waits for a blur
  // (the xterm patch): Hide's blur types it, as a key-bar key does first (commitPendingText)
  const toggleKeyboard = useCallback(() => {
    if (!activeRef.current || !presentedRef.current || modalOpen() || observeRef.current || heldRef.current || endedRef.current || releasedRef.current) return;
    const stack = stackRef.current;
    const focused = document.activeElement;
    const hideTarget = focused instanceof HTMLElement && stack?.contains(focused) === true && focused.closest(".key-bar") === null ? focused : null;
    const line = stack?.querySelector<HTMLElement>(".terminal-input-text") ?? termRef.current?.textarea ?? null;
    const action = keyboardControl.press({
      refused: composingRef.current || lineComposingRef.current || compositionCommitPendingRef.current,
      hideTarget: hideTarget !== null,
      showTarget: line !== null,
      owner: keyboardOwnerRef.current,
    });
    if (action !== "show" && action !== "hide") return;
    setKeyboardRequested(action === "show");
    const show = (): void => {
      if (line === null) return;
      line.removeAttribute("inputmode");
      if (line === document.activeElement) {
        // a keyboard already put away while the field kept the focus (the back gesture): a blur and
        // a focus inside the tap is a new input session, which is what a phone raises a keyboard for
        line.blur();
      }
      if (line === termRef.current?.textarea) termRef.current?.focus();
      else line.focus({ preventScroll: true });
    };
    keyboardToggleFocusRef.current = true;
    try {
      if (action === "show") show();
      else hideTarget?.blur();
    } finally {
      keyboardToggleFocusRef.current = false;
    }
    keyboardControl.settled(action, !keyboardTypingField(document.activeElement));
  }, []);
  return toggleKeyboard;
}
