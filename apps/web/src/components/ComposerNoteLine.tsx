import { FileText, TriangleAlert } from "lucide-react";

import { formatChars } from "../lib/composerLength.ts";
import { useT } from "../lib/i18n.ts";
import { failureReason, offersRetry } from "../lib/userError.ts";
import type { Attachment, ComposerNote, PastedAttachmentNote } from "./ComposerAttachments.tsx";

export interface ComposerNoteLineProps {
  note: ComposerNote | null;
  attachments: readonly Attachment[];
  connected: boolean;
  sending: boolean;
  /** Send is off for the message in the box: what disables Send anyway and Clear it and send */
  cannotSend: boolean;
  onRetry: (attachment: Attachment) => void;
  onPasteAsText: (entry: PastedAttachmentNote) => void;
  onSendDraft: (draft: string) => void;
  /** `clearDraft` and `sendAnyway` as Composer's send takes them */
  onSendOver: (clearDraft?: string, sendAnyway?: boolean) => void;
}

/** Why the message in the box did not go: on the box's top edge, read with it, its one way on beside it. */
export function ComposerNoteLine({ note, attachments, connected, sending, cannotSend, onRetry, onPasteAsText, onSendDraft, onSendOver }: ComposerNoteLineProps) {
  const t = useT();
  const failed = note !== null && typeof note === "object" && "failure" in note ? note : null;
  const pastedNote = note !== null && typeof note === "object" && "pastedAttachment" in note ? note : null;
  const pastedTile = pastedNote === null ? undefined : attachments.find(({ id }) => id === pastedNote.pastedAttachment.id);
  const pastedFallback = failed?.pastedFallback;
  const failedReason = failed === null ? null : failureReason(failed.failure);
  const shownDetail = failed === null ? null
    : failed.failure.cause !== null || (failed.failure.detail !== null && failedReason !== failed.failure.detail)
      ? failed.failure.detail
      : null;
  const noteLine = note === null ? null : typeof note === "string" ? note : "failure" in note
    ? [failedReason === null ? t("{name} could not be attached", { name: note.attachment.file.name }) : t("{name} could not be attached: {reason}", { name: note.attachment.file.name, reason: failedReason }), note.attachment.leftOut].filter((part) => part !== null).join(" ")
    : "message" in note ? note.message
    : "pastedAttachment" in note
      ? pastedTile === undefined ? null
        : pastedTile.state === "uploading" ? t("Uploading file…")
        : note.lines === 1
          ? t("Attached 1 line ({chars} chars) as {name}.", { chars: formatChars(note.chars), name: pastedTile.file.name })
          : t("Attached {lines} lines ({chars} chars) as {name}.", { lines: formatChars(note.lines), chars: formatChars(note.chars), name: pastedTile.file.name })
    : note.note;
  if (note === null || noteLine === null) return null;
  return (
    <div className={`composer-note${pastedNote !== null ? " is-info" : ""}`} role={pastedNote !== null ? "status" : "alert"}>
      {pastedNote !== null ? <FileText className="composer-note-icon" aria-hidden="true" /> : <TriangleAlert className="composer-note-icon" aria-hidden="true" />}
      <div className="composer-note-text">
        {noteLine}
        {failed !== null && (failed.failure.advice !== null || shownDetail !== null) && <details className="composer-note-details">
          <summary>{t("Details")}</summary>
          {failed.failure.advice !== null && <p>{failed.failure.advice}</p>}
          {shownDetail !== null && <code>{shownDetail}</code>}
        </details>}
      </div>
      {/* the draft named above, never what has replaced it since: the server checks; a box it could
          not tell empty, sent over only in the same Claude terminal the refusal was for */}
      {typeof note === "object" && ("failure" in note
        ? (offersRetry(note.failure) || pastedFallback !== undefined) && <div className="composer-note-actions">
          {offersRetry(note.failure) && <button type="button" className="composer-note-action" disabled={!connected} onClick={() => onRetry(note.attachment)}>{t("Try again")}</button>}
          {pastedFallback !== undefined && <button type="button" className="composer-note-action" onClick={() => onPasteAsText(pastedFallback)}>{t("Paste as text")}</button>}
        </div>
        : "message" in note
          ? <button type="button" className="composer-note-action" onClick={() => onPasteAsText(note.pastedFallback)}>{t("Paste as text")}</button>
        : "pastedAttachment" in note
          ? <button type="button" className="composer-note-action" onClick={() => onPasteAsText(note)}>{t("Paste as text")}</button>
        : <div className="composer-note-actions">
          {"draft" in note && <button type="button" className="composer-note-action" disabled={!connected || sending} onClick={() => onSendDraft(note.draft)}>{t("Send it")}</button>}
          <button type="button" className="composer-note-action" disabled={cannotSend}
            onClick={() => "draft" in note ? onSendOver(note.draft) : onSendOver(undefined, true)}>{"draft" in note ? t("Clear it and send") : t("Send anyway")}</button>
        </div>)}
    </div>
  );
}
