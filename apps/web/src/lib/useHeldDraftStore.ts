import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { paneLifetimes } from "./paneLifetime.ts";
import { draftIsEmpty, EMPTY_DRAFT, HELD_RECORD_VERSION, restoreDraft, type InputDraft } from "./draft.ts";
import { looksLikeKey } from "../../../../packages/protocol/secret-prompt.ts";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";

/** The input held while disconnected, written to the pane's storage and read again when another herdr takes the PC's pane IDs. */
export function useHeldDraftStore({ paneId, machineId, draftState, draft, setDraft }: { paneId: string | null; machineId: string; draftState: { owner: string | null; value: InputDraft }; draft: InputDraft; setDraft: (value: InputDraft) => void }): void {
  useEffect(() => {
    if (!paneId || draftState.owner !== paneStorageId(machineId, paneId)) return;
    const key = `ovis:terminal-draft:${draftState.owner}`;
    // held text that looks like a key stays on screen only: never written down, as the input line's (#2523)
    try { if (draftIsEmpty(draft) || looksLikeKey(draft.text)) paneLifetimes.paneStorage.removeItem(key); else paneLifetimes.paneStorage.setItem(key, JSON.stringify({ ...draft, at: Date.now(), v: HELD_RECORD_VERSION })); } catch {}
  }, [draftState, paneId, machineId, draft]);
  // Another herdr took the PC's pane IDs (lib/paneLifetime.ts): the input held for the last one's
  // pane is not this one's. Read again before paint, without the reattach a pane change brings.
  const lifetime = useSyncExternalStore(paneLifetimes.subscribe, () => paneLifetimes.generation(machineId));
  const lifetimeRef = useRef(lifetime);
  useLayoutEffect(() => {
    if (lifetimeRef.current === lifetime) return;
    lifetimeRef.current = lifetime;
    // input held a moment ago may not be saved yet (the effect above saves it after paint): to recovery with the rest
    if (paneId && draftState.owner === paneStorageId(machineId, paneId) && draft.text.trim() !== "" && !looksLikeKey(draft.text)) paneLifetimes.keep(machineId, paneId, "held", draft.text);
    let saved = EMPTY_DRAFT;
    try { saved = paneId ? restoreDraft(paneLifetimes.paneStorage.getItem(`ovis:terminal-draft:${paneStorageId(machineId, paneId)}`), Date.now()) : EMPTY_DRAFT; } catch {}
    setDraft(saved);
  }, [lifetime]);
}
