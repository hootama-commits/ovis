import { useCallback, useEffect, useLayoutEffect, type RefObject } from "react";
import type { GhosttyTerminal } from "./ghostty/terminal.ts";
import type { HerdrSocket } from "./ws.ts";
import type { PaneControls } from "./actions.ts";
import type { ShortcutOverrides } from "./shortcutBindings.ts";
import { isAppShortcut } from "./shortcuts.ts";
import { plainPageDirection } from "./pageScroll.ts";
import { mirrorWheelReports } from "./wheelSteps.ts";
import { modalOpen } from "./focus.ts";

export interface PanePagingInputs {
  active: boolean;
  paneId: string | null;
  controls?: { current: PaneControls | null } | undefined;
  pageScroll: RefObject<((direction: -1 | 1) => void) | null>;
  shortcutSettings: RefObject<ShortcutOverrides>;
  paneRef: RefObject<string | null>;
  socketRef: RefObject<HerdrSocket | null>;
  termRef: RefObject<GhosttyTerminal | null>;
  stackRef: RefObject<HTMLDivElement | null>;
  agentRef: RefObject<string | null>;
  mirroredRef: RefObject<boolean | null>;
  activeRef: RefObject<boolean>;
  presentedRef: RefObject<boolean>;
  chatViewRef: RefObject<boolean>;
  observeRef: RefObject<boolean>;
  heldRef: RefObject<boolean>;
  endedRef: RefObject<boolean>;
  releasedRef: RefObject<boolean>;
  secretRef: RefObject<string | null>;
  composingRef: RefObject<boolean>;
  compositionCommitPendingRef: RefObject<boolean>;
  cancelTouchRef: RefObject<() => void>;
}

/** Page keys over the chat, the program's own page and wheel input, and the controls App reaches the active pane by. */
export function usePanePaging({ active, paneId, controls, pageScroll, shortcutSettings, paneRef, socketRef, termRef, stackRef, agentRef, mirroredRef, activeRef, presentedRef, chatViewRef, observeRef, heldRef, endedRef, releasedRef, secretRef, composingRef, compositionCommitPendingRef, cancelTouchRef }: PanePagingInputs): { sendApplicationPage: (direction: -1 | 1) => void; sendApplicationWheel: (lines: number) => boolean } {
  useEffect(() => {
    if (!active || !paneId) return;
    const onPage = (event: KeyboardEvent) => {
      const direction = plainPageDirection(event);
      if (direction === null || event.defaultPrevented || !activeRef.current || !presentedRef.current || !chatViewRef.current || modalOpen()
          || isAppShortcut(event, shortcutSettings.current) || pageScroll.current === null) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, [contenteditable=true]") && !target.matches(".composer-text")) return;
      event.preventDefault();
      event.stopPropagation();
      pageScroll.current(direction);
    };
    window.addEventListener("keydown", onPage, true);
    return () => window.removeEventListener("keydown", onPage, true);
  }, [active, paneId]);

  const sendApplicationPage = useCallback((direction: -1 | 1) => {
    const pane = paneRef.current, socket = socketRef.current;
    if (!pane || !socket?.connected || !activeRef.current || !presentedRef.current || chatViewRef.current || modalOpen()
        || observeRef.current || heldRef.current || endedRef.current || releasedRef.current || secretRef.current !== null
        || composingRef.current || compositionCommitPendingRef.current) return;
    // An explicit page action follows the program's own history when herdr has none.
    // The live input lease refuses an unready pane and never queues this key for later.
    cancelTouchRef.current();
    socket.sendInput(pane, direction < 0 ? "\x1b[5~" : "\x1b[6~");
  }, []);

  const sendApplicationWheel = useCallback((lines: number): boolean => {
    const pane = paneRef.current, socket = socketRef.current, term = termRef.current;
    if (!pane || !term || !socket?.connected || !activeRef.current
        || !presentedRef.current || chatViewRef.current || modalOpen() || observeRef.current || heldRef.current || endedRef.current
        || releasedRef.current || secretRef.current !== null || composingRef.current || compositionCommitPendingRef.current) return false;
    const reports = mirrorWheelReports(mirroredRef.current === true, agentRef.current, lines, term.cols, term.rows, socket.offersWindowsFit(pane));
    if (reports === null) return false;
    socket.sendInput(pane, reports);
    return true;
  }, []);

  useLayoutEffect(() => {
    if (!controls || !active || !paneId) return;
    const current: PaneControls = {
      focusInput: () => {
        if (!activeRef.current || !presentedRef.current || modalOpen() || observeRef.current) return;
        const stack = stackRef.current;
        const secret = stack?.querySelector<HTMLInputElement>(".secret-input input");
        if (secret) { secret.focus({ preventScroll: true }); return; }
        const input = stack?.querySelector<HTMLTextAreaElement>(chatViewRef.current ? ".composer-text" : ".terminal-input-text");
        if (input) input.focus({ preventScroll: true });
        else if (!chatViewRef.current && !heldRef.current && !endedRef.current) termRef.current?.focus();
      },
      scrollPage: (direction) => {
        if (activeRef.current && presentedRef.current && !modalOpen()) pageScroll.current?.(direction);
      },
    };
    controls.current = current;
    return () => { if (controls.current === current) controls.current = null; };
  }, [controls, active, paneId]);
  return { sendApplicationPage, sendApplicationWheel };
}
