import { useEffect, useLayoutEffect } from "react";
import { userText } from "./ChatTurn.tsx";
import type { LegendListRef } from "@legendapp/list/react";
import { chatRowMemory } from "../lib/chatRowState.tsx";
import { foldedRequestsMatch } from "../lib/workBlocks.ts";
import { dropPendingListScroll } from "../lib/followScroll.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { chatRestoreIndex, chatTurnAnchor, drawnMatch, readChatPosition, type ChatPosition } from "../lib/chatScrollMemory.ts";
import { shouldFoldUserMessage } from "../lib/userMessageFold.ts";
import { type ConversationSearchMatch, pickAhead, pickedTurn, pickSettled } from "../../../../packages/protocol/conversation-search.ts";
import type { ConversationTurn } from "../../../../packages/protocol/protocol.ts";
import type { RevealResult } from "./ConversationSearch.tsx";
import type { ChatViewScope } from "./chatViewScope.ts";

const LARGEST_PAGE = 50;
// a kept row with no time to bound the search: at most this many earlier pages are read to find it
const RESTORE_PAGES = 10;

function matchTop(row: HTMLElement, words: string): number | null {
  const found = drawnMatch<Node>(row, words);
  if (found === null) return null;
  const range = document.createRange();
  range.setStart(found.start, found.startOffset);
  range.setEnd(found.end, found.endOffset);
  return range.getBoundingClientRect().top - row.getBoundingClientRect().top;
}

/** Puts ChatView back on the row the reader left, and shows a turn a search picked. */
export function useChatRestore({
  connected, conversationRefresh, error, history, loadOlder, loaded, machineId, navigated, newestFailed, olderCount,
  olderCursor, olderGeneration, olderState, outcomes, outcomesRead, pagingAway, paneId, pollPrompt, prependAnchor,
  rememberPlace, restorePages, restoring, revealTick, revealing, rowMemories, scrollToBottom, scroller, setAway,
  setRevealTick, shownTurns, state, stickToBottom, stopRestore, timeline, timelineRows, visible
}: Pick<ChatViewScope, "connected" | "conversationRefresh" | "error" | "history" | "loadOlder" | "loaded" | "machineId" | "navigated" | "newestFailed" | "olderCount" | "olderCursor" | "olderGeneration" | "olderState" | "outcomes" | "outcomesRead" | "pagingAway" | "paneId" | "pollPrompt" | "prependAnchor" | "rememberPlace" | "restorePages" | "restoring" | "revealTick" | "revealing" | "rowMemories" | "scrollToBottom" | "scroller" | "setAway" | "setRevealTick" | "shownTurns" | "state" | "stickToBottom" | "stopRestore" | "timeline" | "timelineRows" | "visible">): (match: ConversationSearchMatch) => Promise<RevealResult> {
  const placeRow = (list: LegendListRef, node: HTMLDivElement, position: { readonly index: number; readonly offset: number; readonly layoutScroll?: boolean }): void => {
    const { index, offset, layoutScroll } = position;
    stopRestore.current?.();
    const key = timelineRows[index]!.key;
    pagingAway.current = true; stickToBottom.current = false; setAway(true);
    navigated();
    void list.scrollToIndex({ index, viewPosition: 0, viewOffset: offset, animated: false, layoutScroll });
    const olderAt = olderCount.current;
    let frame = 0, frames = 0, stable = 0;
    const stop = (): void => {
      cancelAnimationFrame(frame);
      for (const type of ["wheel", "touchmove", "pointerdown"]) node.removeEventListener(type, stop);
      document.removeEventListener("keydown", stop, true);
      if (stopRestore.current === stop) stopRestore.current = null;
    };
    const settle = (): void => {
      if (++frames > 30 || timeline.current !== list || olderCount.current !== olderAt || prependAnchor.current !== null) { stop(); return; }
      const row = node.querySelector<HTMLElement>(`[data-chat-row="${CSS.escape(key)}"]`);
      if (row !== null) {
        const delta = row.getBoundingClientRect().top - node.getBoundingClientRect().top - offset;
        if (Math.abs(delta) > 1) { stable = 0; void list.scrollToOffset({ offset: node.scrollTop + delta, animated: false, layoutScroll: true }); }
        else if (++stable >= 2) { stop(); rememberPlace(node); return; }
      }
      frame = requestAnimationFrame(settle);
    };
    for (const type of ["wheel", "touchmove", "pointerdown"]) node.addEventListener(type, stop, { passive: true });
    document.addEventListener("keydown", stop, true);
    stopRestore.current = stop;
    frame = requestAnimationFrame(settle);
  };
  // A retained pane can scroll during its hidden layout. Only a visible chat supplies a place.
  useLayoutEffect(() => {
    if (visible) return;
    stopRestore.current?.();
    // a restore on its way keeps going; a chat at its end (reached without a scroll too, when the whole
    // transcript came to fit) or with no transcript has no place to come back to
    if (restoring.current !== null || stickToBottom.current || state.source !== "conversation") return;
    const saved = readChatPosition(paneStorageId(machineId, paneId));
    restoring.current = saved?.atEnd === false ? saved : null;
    restorePages.current = 0;
  }, [visible, machineId, paneId]);
  // Where a kept row missing from the loaded rows can still come from: outcome rows come with the prompt
  // state, turns with earlier pages, until the loaded turns reach back past the row's time.
  const restoreReach = (saved: ChatPosition): "wait" | "older" | "gone" => {
    const outcome = saved.turn.startsWith("outcome|");
    if (outcome && (pollPrompt || !connected) && !outcomesRead) return "wait";
    const at = outcome ? outcomes.find((item) => `outcome|${item.id}` === saved.turn)?.created_at : saved.turn.split("|")[1];
    if ((outcome && at === undefined) || typeof olderCursor !== "string") return "gone";
    const time = Date.parse(at ?? "");
    const first = Date.parse(shownTurns.find((turn) => turn.ts !== undefined)?.ts ?? "");
    if (Number.isFinite(time)) return Number.isFinite(first) && first < time ? "gone" : "older";
    return restorePages.current < RESTORE_PAGES ? "older" : "gone";
  };
  useLayoutEffect(() => {
    const saved = restoring.current;
    if (saved === null || !visible || !loaded || error !== null || state.source !== "conversation") return;
    const list = timeline.current, node = scroller.current;
    if (node === null || list === null) return;
    if (saved.historyId !== (history.current ?? null)) {
      scrollToBottom("layout");
      return;
    }
    const index = chatRestoreIndex(saved, history.current ?? null, timelineRows.map((row) => row.turn === null ? `outcome|${row.outcome.id}` : chatTurnAnchor(row.turn)));
    if (index !== null) {
      restoring.current = null;
      placeRow(list, node, { index, offset: saved.offset, layoutScroll: true });
    } else if (restoreReach(saved) !== "gone") {
      // Remounts initially have only the newest page. Keep the place until its row is loaded.
      dropPendingListScroll(list);
      pagingAway.current = true; stickToBottom.current = false; setAway(true);
    } else scrollToBottom("layout");
  }, [visible, loaded, error, state.source, timelineRows, olderCursor, outcomesRead, pollPrompt, connected]);
  useEffect(() => {
    const saved = restoring.current;
    if (!visible || !loaded || error !== null || state.source !== "conversation" || saved === null || olderState !== "idle" || restoreReach(saved) !== "older") return;
    restorePages.current += 1;
    void loadOlder();
  }, [visible, loaded, error, state.source, olderState, olderCursor, loadOlder, outcomes, outcomesRead, pollPrompt, connected]);
  useLayoutEffect(() => {
    const pick = revealing.current;
    const list = timeline.current, node = scroller.current;
    if (pick === null) return;
    revealing.current = null;
    if (list === null || node === null) { pick.done("failed"); return; }
    const index = pickedTurn(timelineRows.map((row) => row.turn), pick.match);
    if (typeof index !== "number") { pick.done("missing"); return; }
    placeRow(list, node, { index, offset: 0 });
    const { turn, key } = timelineRows[index]!;
    const folded = turn !== null ? foldedRequestsMatch(turn, pick.match.match) : null;
    if (folded !== null) {
      chatRowMemory(rowMemories, key).toggles.set(`failed:${folded}`, true);
      const row = node.querySelector<HTMLDetailsElement>(`[data-chat-row="${CSS.escape(key)}"] details[data-failed-requests="${folded}"]`);
      if (row !== null) row.open = true;
    }
    if (turn !== null && turn.role === "user" && shouldFoldUserMessage(userText(turn))) {
      chatRowMemory(rowMemories, key).toggles.set("fold", true);
      node.querySelector<HTMLButtonElement>(`[data-chat-row="${CSS.escape(key)}"] .chat-bubble.is-capped .chat-bubble-fold`)?.click();
      const words = pick.match.match;
      requestAnimationFrame(() => {
        if (timeline.current !== list) return;
        const row = node.querySelector<HTMLElement>(`[data-chat-row="${CSS.escape(key)}"]`);
        const at = row === null ? null : matchTop(row, words);
        if (at !== null && at > node.clientHeight / 3) placeRow(list, node, { index, offset: Math.round(node.clientHeight / 3 - at) });
      });
    }
    pick.done("shown");
  }, [timelineRows, revealTick]);
  const revealTurn = async (match: ConversationSearchMatch): Promise<RevealResult> => {
    restoring.current = null;
    stopRestore.current?.();
    const reveal = (): Promise<RevealResult> => new Promise((done) => {
      revealing.current?.done("missing");
      revealing.current = { match, done };
      setRevealTick((tick) => tick + 1);
    });
    let read: readonly ConversationTurn[] = shownTurns;
    const generation = olderGeneration.current;
    const revealNewest = async (): Promise<RevealResult> => {
      await conversationRefresh.refreshed();
      if (olderGeneration.current !== generation) return "missing";
      return newestFailed.current ? "failed" : reveal();
    };
    if (pickAhead(read, match)) return revealNewest();
    if (pickSettled(read, match)) return reveal();
    for (let before = olderCursor; typeof before === "string";) {
      const page = await loadOlder({ before, prompts: LARGEST_PAGE });
      if (olderGeneration.current !== generation) return "missing";
      if (page === null) return "failed";
      read = [...page.turns, ...read];
      if (pickAhead(read, match)) return revealNewest();
      if (pickSettled(read, match)) return reveal();
      before = page.cursor;
    }
    return match.row !== undefined ? revealNewest() : reveal();
  };
  return revealTurn;
}
