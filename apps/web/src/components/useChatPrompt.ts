import { useEffect } from "react";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import { invalidatePaneCommands } from "../lib/paneCommandCache.ts";
import { isSessionChange, noteCatalogChanges } from "../lib/outcomeChip.ts";
import { polledPrompt } from "../lib/promptText.ts";
import { paneLifetimes } from "../lib/paneLifetime.ts";
import { getMemoryCardText, setCardText } from "../lib/cardText.ts";
import { composerDraftKey, composerDrafts } from "../lib/composerDraft.ts";
import type { InteractivePrompt } from "../../../../packages/protocol/protocol.ts";
import { sameJson } from "./chatViewState.ts";
import { PROMPT_POLL_MS } from "./ChatFallback.tsx";
import type { ChatViewScope } from "./chatViewScope.ts";

/**
 * herdr can say blocked before the agent has drawn its question: while the pane waits and no read
 * has found the question yet, the next reads come this soon, this many times, before the poll's 2 s.
 */
const BLOCKED_PROMPT_READ_MS = 250;
const BLOCKED_PROMPT_READS = 6;
const PROMPT_STALE_READS = 2;
/** The prompt each pane's chat last read (by paneStorageId): a chat drawn again (back from the
 * Terminal lens) shows its card before paint, as it shows its turns, while its first read revalidates
 * it. Only while herdr still says the pane waits, and for the session it was read in: one answered in
 * the terminal, or asked by the pane's session before, is not drawn again. Another herdr's pane IDs
 * forget it (lib/paneLifetime.ts). */
export const lastPrompts = new Map<string, { machineId: string; session: string | null; prompt: InteractivePrompt }>();
paneLifetimes.onRetire((machineId) => {
  for (const [key, kept] of lastPrompts) if (kept.machineId === machineId) lastPrompts.delete(key);
});
export const keptPrompt = (kept: { session: string | null; prompt: InteractivePrompt } | undefined, session: string | null): InteractivePrompt | null =>
  kept !== undefined && kept.session === session ? kept.prompt : null;

/** ChatView's poll of the pane's prompt (its own 2 s poll, apart from the transcript's) and what it hands up. */
export function useChatPrompt({
  answeredPrompt, approvalReflowPromptId, approvalReflowRevision, blocked, catalogNoted, enteredMoves,
  failedPromptReads, fetchPanePromptState, machineId, onApprovalReflowRead, onPendingAnswerDone,
  onPrompt, onRestoredRef, onSuggestionRef, paneId, pollPrompt, prompt, promptGone, promptPollKey, promptRefreshKey,
  readApprovalReflow, readApprovalReflowRef, sentKeyRef, sessionRef, setAnsweredPrompt, setOutcomes, setOutcomesRead,
  setPrompt, setPromptStale, setReadApprovalReflow, setRestored, shownAt, visible
}: Pick<ChatViewScope, "answeredPrompt" | "approvalReflowPromptId" | "approvalReflowRevision" | "blocked" | "catalogNoted" | "enteredMoves" | "failedPromptReads" | "fetchPanePromptState" | "machineId" | "onApprovalReflowRead" | "onPendingAnswerDone" | "onPrompt" | "onRestoredRef" | "onSuggestionRef" | "paneId" | "pollPrompt" | "prompt" | "promptGone" | "promptPollKey" | "promptRefreshKey" | "readApprovalReflow" | "readApprovalReflowRef" | "sentKeyRef" | "sessionRef" | "setAnsweredPrompt" | "setOutcomes" | "setOutcomesRead" | "setPrompt" | "setPromptStale" | "setReadApprovalReflow" | "setRestored" | "shownAt" | "visible">): void {
  useEffect(() => {
    const promptKey = paneStorageId(machineId, paneId);
    // (the same question asked by another session is another question: its card does not get the text)
    const keepCardText = (shown: string | null, session: string | null): void => {
      const typed = getMemoryCardText(promptKey);
      if (typed === undefined || (typed.promptId === shown && typed.session === session)) return;
      setCardText(promptKey, null);
      if (typed.text.trim() !== "") composerDrafts.restorePending(composerDraftKey(promptKey), typed.text);
    };
    if (promptGone) { lastPrompts.delete(promptKey); keepCardText(null, null); setPrompt(null); }
    if (!pollPrompt) { setPromptStale(false); failedPromptReads.current = 0; setRestored(null); onSuggestionRef.current?.(paneId, null); onRestoredRef.current?.(paneId, null); return; }
    if (!visible) return;
    const controller = new AbortController();
    let cancelled = false;
    let timer = 0;
    let quickReads = blocked ? BLOCKED_PROMPT_READS : 0;
    const needsReflowRead = () => approvalReflowRevision !== 0 && readApprovalReflowRef.current !== approvalReflowRevision;
    let reflowRetries = needsReflowRead() ? BLOCKED_PROMPT_READS : 0;
    const finishReflowRead = () => {
      if (!needsReflowRead()) return;
      readApprovalReflowRef.current = approvalReflowRevision;
      setReadApprovalReflow(approvalReflowRevision);
    };
    const readPrompt = async (): Promise<void> => {
      const sent = sentKeyRef.current;
      const session = sessionRef.current;
      const lifetime = paneLifetimes.generation(machineId);
      let quick = false;
      try {
        const next = await fetchPanePromptState(paneId, controller.signal);
        if (!cancelled) {
          failedPromptReads.current = 0;
          setPromptStale(false);
          // a read begun under a herdr that has gone since draws no card and keeps nothing for the new one
          if (paneLifetimes.generation(machineId) === lifetime) {
            // The old card, a blank frame and a fallback menu can all precede Claude's redraw.
            // Bound the wait so a resize that doesn't change the ID still lets the user answer.
            if (needsReflowRead() && reflowRetries > 0
              && (next.prompt === null || next.prompt.fallback === true || next.prompt.id === approvalReflowPromptId)) {
              reflowRetries -= 1;
              quick = true;
              return;
            }
            keepCardText(next.prompt?.id ?? null, session);
            setPrompt((current) => polledPrompt(current, next.prompt));
            if (next.prompt === null) lastPrompts.delete(promptKey); else lastPrompts.set(promptKey, { machineId, session, prompt: next.prompt });
            finishReflowRead();
          }
          if (next.prompt === null && quickReads > 0) { quickReads -= 1; quick = true; } else quickReads = 0;
          setAnsweredPrompt(null);
          setOutcomes((current) => sameJson(current, next.outcomes) ? current : next.outcomes);
          setOutcomesRead(true);
          enteredMoves.current ??= new Set(next.outcomes.filter((outcome) => isSessionChange(outcome)
            && Date.parse(outcome.created_at) < shownAt.current).map((outcome) => outcome.id));
          noteCatalogChanges(next.outcomes, catalogNoted.current, () => invalidatePaneCommands(paneId, machineId));
          if (sentKeyRef.current === sent) {
            onSuggestionRef.current?.(paneId, next.suggestion);
            setRestored(next.restored);
            onRestoredRef.current?.(paneId, next.restored);
          }
        }
      }
      // a read that failed (a network error, a server hiccup) says nothing about the screen: the card,
      // the suggestion and the restored send stay as they are until the next read answers. Reads that
      // keep failing let the card say so (#1335): answering stays safe, the server re-reads first
      catch {
        if (!cancelled) {
          setOutcomesRead(true);
          failedPromptReads.current += 1;
          if (failedPromptReads.current >= PROMPT_STALE_READS) {
            setPromptStale(true);
            // Restore the normal stale-card path: the answer still checks the live prompt.
            finishReflowRead();
          }
        }
      }
      finally { if (!cancelled) timer = window.setTimeout(() => void readPrompt(), quick ? BLOCKED_PROMPT_READ_MS : PROMPT_POLL_MS); }
    };
    // The geometry frame can precede the PTY resize and Claude's redraw. Coalesce resize bursts
    // before reading again; the answer endpoint still checks against the live screen.
    if (needsReflowRead()) {
      timer = window.setTimeout(() => void readPrompt(), BLOCKED_PROMPT_READ_MS);
    } else void readPrompt();
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timer); };
  }, [pollPrompt, promptGone, paneId, machineId, promptPollKey, promptRefreshKey, approvalReflowRevision, approvalReflowPromptId, fetchPanePromptState, visible, blocked]);

  useEffect(() => {
    onPrompt?.(paneId, prompt, prompt !== null && answeredPrompt === prompt.id);
    return () => onPrompt?.(paneId, null);
  }, [onPrompt, paneId, prompt, answeredPrompt]);

  // The effect above gives the composer its new card before it can send an answer again.
  useEffect(() => {
    if (readApprovalReflow !== 0 && readApprovalReflow === approvalReflowRevision) onApprovalReflowRead?.(paneId, readApprovalReflow);
  }, [approvalReflowRevision, onApprovalReflowRead, paneId, readApprovalReflow]);

  useEffect(() => () => { onSuggestionRef.current?.(paneId, null); onRestoredRef.current?.(paneId, null); }, [paneId]);

  // away from the page, the prompt is not read: it can be answered in the terminal and asked
  // again unseen, so a typed pick waiting for Confirm does not outlive the page being hidden
  useEffect(() => {
    if (!visible) onPendingAnswerDone?.(paneId);
  }, [visible, onPendingAnswerDone, paneId]);
}
