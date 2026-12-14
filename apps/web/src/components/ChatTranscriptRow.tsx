import { memo, useSyncExternalStore, type ReactNode } from "react";
import type { ConversationTurn } from "../../../../packages/protocol/protocol.ts";
import type { TranscriptRow } from "./chatViewState.ts";

export function createLiveChatTail() {
  let current: { key: string; turn: ConversationTurn } | undefined;
  const listeners = new Set<() => void>();
  return {
    read: (key: string) => current?.key === key ? current.turn : undefined,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(key: string | undefined, turn: ConversationTurn | undefined) {
      if (current?.key === key && current?.turn === turn) return;
      current = key !== undefined && turn !== undefined ? { key, turn } : undefined;
      for (const listener of listeners) listener();
    },
  };
}
type TranscriptTurnRenderer = (row: TranscriptRow, turn: ConversationTurn, last: boolean) => ReactNode;
const ignoreTail = () => () => {};
export const ChatTranscriptRow = memo(function ChatTranscriptRow({ row, tail, render }: {
  row: TranscriptRow;
  tail: ReturnType<typeof createLiveChatTail> | null;
  render: TranscriptTurnRenderer;
}) {
  // The former tail keeps its Turn mounted when it becomes part of history.
  const overlay = useSyncExternalStore(tail?.subscribe ?? ignoreTail, () => tail?.read(row.key));
  return render(row, overlay ?? row.turn, tail !== null);
});
