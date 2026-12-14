import type { RefObject } from "react";
import { ClipboardCheck, Quote, TextSelect } from "lucide-react";
import type { GhosttyTerminal } from "../lib/ghostty/terminal.ts";
import { MAX_COMPOSER_CHARS } from "../lib/compose.ts";
import { composerDrafts } from "../lib/composerDraft.ts";
import { appendQuote, formatTerminalQuote } from "../lib/terminalQuote.ts";
import { copyText } from "../lib/clipboard.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import type { TerminalSelectionOffer } from "../lib/useTerminalMount.ts";
import type { TouchSelectionHandles } from "../lib/touchSelection.ts";
import { useT } from "../lib/i18n.ts";

export interface TerminalSelectionRowProps {
  paneId: string;
  machineId: string;
  title: string | null;
  selectionQuote: TerminalSelectionOffer | null;
  touchHandles: TouchSelectionHandles | null;
  paneRef: RefObject<string | null>;
  chatViewRef: RefObject<boolean>;
  termRef: RefObject<GhosttyTerminal | null>;
  cancelTouchRef: RefObject<() => void>;
  captureNativeSelectTextRef: RefObject<(() => string) | null>;
  selectionSheetGeneration: RefObject<number>;
  noteClipboard: (note: string) => void;
  setNativeSelectText: (text: string | null) => void;
}

/** The row a selection in the grid offers: Quote in message (or Copy), and Select text after a touch selection. */
export function TerminalSelectionRow({ paneId, machineId, title, selectionQuote, touchHandles, paneRef, chatViewRef, termRef, cancelTouchRef, captureNativeSelectTextRef, selectionSheetGeneration, noteClipboard, setNativeSelectText }: TerminalSelectionRowProps) {
  const t = useT();
  if (selectionQuote?.pane !== paneId && touchHandles === null) return null;
  return (
          <div className="terminal-banner-row">
            {selectionQuote?.pane === paneId && (
              <button type="button" className="terminal-banner terminal-banner-action terminal-quote"
                onMouseDown={(event) => { event.preventDefault(); }}
                onClick={() => {
                  if (selectionQuote.action === "copy") {
                    void copyText(selectionQuote.text).then((copied) => {
                      if (paneRef.current === paneId && !chatViewRef.current) noteClipboard(copied ? "copied to clipboard" : "clipboard write blocked by the browser");
                    });
                    return;
                  }
                  const block = formatTerminalQuote({ label: title?.trim() || paneId, range: selectionQuote.range, text: selectionQuote.text });
                  if (block === null) return;
                  const key = `ovis:composer-draft:${paneStorageId(machineId, paneId)}`;
                  const next = appendQuote(composerDrafts.read(key).text, block, MAX_COMPOSER_CHARS);
                  if (next === null) { noteClipboard(t("Too long for the message draft")); return; }
                  composerDrafts.set(key, next, "append");
                  termRef.current?.clearSelection();
                  noteClipboard(t("Added to the message draft"));
                }}>
                {selectionQuote.action === "copy" ? <><ClipboardCheck aria-hidden="true" />{t("Copy")}</> : <><Quote aria-hidden="true" />{t("Quote in message")}</>}
              </button>
            )}
            {touchHandles !== null && (
              <button type="button" className="terminal-banner terminal-banner-action terminal-quote terminal-select-trigger"
                onMouseDown={(event) => { event.preventDefault(); }}
                onClick={() => {
                  const snapshot = captureNativeSelectTextRef.current?.() ?? "";
                  cancelTouchRef.current();
                  if (snapshot) {
                    // Invalidate a paste still reading, even if the sheet closes before it answers.
                    selectionSheetGeneration.current++;
                    setNativeSelectText(snapshot);
                  }
                }}>
                <TextSelect aria-hidden="true" />
                {t("Select text")}
              </button>
            )}
          </div>
  );
}

type HandleDrag = (edge: "start" | "end", phase: "start" | "move" | "end" | "cancel", point?: { clientX: number; clientY: number }) => void;

/** The two handles a touch selection is dragged by, over the grid. */
export function TerminalSelectionHandles({ touchHandles, touchHandleDragRef }: { touchHandles: TouchSelectionHandles; touchHandleDragRef: RefObject<HandleDrag | null> }) {
  const t = useT();
  return (["start", "end"] as const).map((edge) => {
          const point = touchHandles[edge];
          return (
            <button
              key={edge}
              type="button"
              className={`terminal-selection-handle is-${edge}`}
              style={{ left: `${point.x}px`, top: `${point.y}px` }}
              aria-label={t(edge === "start" ? "Selection start" : "Selection end")}
              onPointerDown={(event) => {
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                touchHandleDragRef.current?.(edge, "start");
              }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                event.stopPropagation();
                touchHandleDragRef.current?.(edge, "move", { clientX: event.clientX, clientY: event.clientY });
              }}
              onPointerUp={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                event.stopPropagation();
                event.currentTarget.releasePointerCapture(event.pointerId);
                touchHandleDragRef.current?.(edge, "end");
              }}
              onPointerCancel={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
                event.stopPropagation();
                touchHandleDragRef.current?.(edge, "cancel");
              }}
            />
          );
        });
}
