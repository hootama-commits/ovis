import type { RefObject } from "react";
import { ChevronRight, Clock, X } from "lucide-react";
import { messageQueues, type HeldMessage } from "../lib/messageQueue.ts";
import { MAX_COMPOSER_CHARS } from "../lib/compose.ts";
import { heldOpenOnFocus } from "../lib/heldRows.ts";
import { useT } from "../lib/i18n.ts";

export type HeldRowNote = { owner: string; id: string; text: string };

/** A refused Send now's note per pane, kept outside any mount: it is there when the user comes back. */
export const heldRowNotes = new Map<string, HeldRowNote>();

export interface HeldQueueProps {
  queueOwner: string;
  queued: readonly HeldMessage[];
  inert: boolean;
  readyForQueue: boolean;
  heldFold: boolean;
  heldHidden: boolean;
  heldToggle: boolean;
  setHeldToggle: (node: HTMLButtonElement | null) => void;
  setHeldOpened: (opened: boolean | ((opened: boolean) => boolean)) => void;
  heldListRef: RefObject<HTMLOListElement | null>;
  connected: boolean;
  held: boolean;
  secretActive: boolean;
  heldByOpenQueue: boolean;
  queueSending: string | null;
  setQueueSending: (id: string | null) => void;
  sendingRef: RefObject<boolean>;
  queueError: HeldRowNote | null;
  setQueueError: (note: HeldRowNote | null) => void;
  sendComposerText: (text: string) => false | Promise<true | string>;
}

/** The chat lens's held messages, each edited, sent now or discarded on its own. */
export function HeldQueue({ queueOwner, queued, inert, readyForQueue, heldFold, heldHidden, heldToggle, setHeldToggle, setHeldOpened, heldListRef, connected, held, secretActive, heldByOpenQueue, queueSending, setQueueSending, sendingRef, queueError, setQueueError, sendComposerText }: HeldQueueProps) {
  const t = useT();
  const queueStore = messageQueues;
  return (
        <section className={`composer-queue${readyForQueue ? " is-ready" : ""}${heldHidden ? " is-folded" : ""}`} aria-label={t("Queued messages")} inert={inert || undefined}>
          {(() => {
            const caption = <>
              <span className="composer-queue-mark" aria-hidden="true"><Clock /></span>
              <span className="composer-queue-caption">
                {t(readyForQueue ? "Held message — review and send" : "Held until the agent is ready")}
                <> · {queued.length === 1 ? t("{n} message", { n: 1 }) : t("{n} messages", { n: queued.length })}</>
              </span>
            </>;
            return <div className="composer-queue-heading">
              <strong className="visually-hidden">{t("Queued messages ({n})", { n: queued.length })}</strong>
              {heldToggle
                ? <button type="button" className="composer-queue-toggle" ref={setHeldToggle} aria-expanded={!heldHidden} aria-controls={`queued-list-${queueOwner}`}
                    onClick={() => { setHeldOpened(heldHidden); }}>
                    {caption}
                    <span className="composer-queue-toggle-caret" aria-hidden="true"><ChevronRight /></span>
                  </button>
                : caption}
            </div>;
          })()}
          {queueStore.isUnsaved(queueOwner) && <p className="composer-queue-error" role="status">{t("Queue could not be saved. Keep this tab open or copy the messages before reloading.")}</p>}
          <ol className="composer-queue-list" id={`queued-list-${queueOwner}`} ref={heldListRef} tabIndex={-1}
            onFocus={() => { setHeldOpened((opened) => heldOpenOnFocus(heldFold, opened)); }}>
          {queued.map((message, index) => <li className="composer-queue-item" key={message.id}>
            <label className="visually-hidden" htmlFor={`queued-${message.id}`}>{t("Message {n}", { n: index + 1 })}</label>
            <textarea
              id={`queued-${message.id}`}
              className="composer-queue-text"
              value={message.text}
              rows={Math.min(4, message.text.split("\n").length)}
              aria-label={t("Queued message {n}", { n: index + 1 })}
              maxLength={MAX_COMPOSER_CHARS}
              disabled={queueStore.isSending(message.id)}
              spellCheck autoCapitalize="sentences" autoCorrect="on"
              onChange={(event) => { queueStore.edit(queueOwner, message.id, event.target.value); }}
            />
            <div className="composer-queue-actions">
              <button type="button" className="composer-queue-send"
                disabled={!connected || held || secretActive || queueSending !== null || queued.some((item) => queueStore.isSending(item.id)) || heldByOpenQueue || message.text.trim().length === 0}
                title={heldByOpenQueue ? t("Codex has a question open in the terminal: answer it above first") : undefined}
                onClick={() => {
                  if (sendingRef.current || !queueStore.beginSend(queueOwner, message.id)) return;
                  sendingRef.current = true;
                  const owner = queueOwner;
                  setQueueSending(message.id); setQueueError(null); heldRowNotes.delete(owner);
                  void Promise.resolve(sendComposerText(message.text))
                    .then((result) => {
                      if (result === true) { queueStore.remove(owner, message.id); }
                      else setQueueError({ owner, id: message.id, text: typeof result === "string" ? result : t("Not sent. Reconnect and try again.") });
                    })
                    .catch(() => setQueueError({ owner, id: message.id, text: t("Not confirmed. Check the terminal before sending again.") }))
                    .finally(() => { queueStore.endSend(owner, message.id); sendingRef.current = false; setQueueSending(null); });
                }}>{t("Send now")}</button>
              <button type="button" className="composer-queue-discard" disabled={queueStore.isSending(message.id)}
                onClick={() => { queueStore.remove(queueOwner, message.id); }}>
                <span className="composer-queue-discard-text">{t("Discard")}</span><X aria-hidden="true" />
              </button>
            </div>
            {queueError?.owner === queueOwner && queueError.id === message.id && <p className="composer-queue-error" role="status">{queueError.text}</p>}
          </li>)}
          </ol>
        </section>
  );
}
