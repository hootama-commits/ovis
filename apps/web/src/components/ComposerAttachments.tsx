import { FileText, TriangleAlert, X } from "lucide-react";

import type { DraftRefusal } from "../lib/compose.ts";
import { useT } from "../lib/i18n.ts";
import type { UserFailure } from "../lib/userError.ts";

export type Attachment = {
  id: number;
  file: File;
  previewUrl: string;
  path: string | null;
  state: "uploading" | "ready" | "error" | "no-room";
  missing?: number;
  leftOut: string | null;
};

export type PastedAttachmentNote = { readonly pastedAttachment: Attachment; readonly text: string; readonly place: number; readonly lines: number; readonly chars: number };
export type UploadFailure = { attachment: Attachment; failure: UserFailure; readonly pastedFallback?: PastedAttachmentNote };
export type TooLargePasteNote = { readonly attachment: Attachment; readonly message: string; readonly pastedFallback: PastedAttachmentNote };
export type ComposerNote = string | DraftRefusal | UploadFailure | TooLargePasteNote | PastedAttachmentNote;

/** The files attached to the message, one tile each: its preview or name, how its upload stands, and its remove button. */
export function AttachmentTiles({ attachments, onPreview, onRemove }: {
  attachments: readonly Attachment[];
  onPreview: (id: number) => void;
  onRemove: (attachment: Attachment) => void;
}) {
  const t = useT();
  return (
    <div className="composer-attachments" aria-label={t("Attached files")}>
      {attachments.map((attachment) => {
        const ready = attachment.state === "ready";
        const attachedWord = t("Attached");
        return (
          <div
            className={`composer-attachment is-${attachment.state}`}
            data-kind={attachment.previewUrl ? "image" : "file"}
            key={attachment.id}
          >
            {attachment.previewUrl ? (
              <button
                type="button"
                className="composer-attachment-preview"
                aria-label={ready
                  ? `${t("Preview {file}", { file: attachment.file.name })} (${attachedWord})`
                  : t("Preview {file}", { file: attachment.file.name })}
                title={ready ? `${attachment.file.name} · ${attachedWord}` : attachment.file.name}
                onClick={() => onPreview(attachment.id)}
              >
                <img src={attachment.previewUrl} alt={attachment.file.name} />
              </button>
            ) : (
              <span
                className="composer-attachment-file"
                title={ready ? `${attachment.file.name} · ${attachedWord}` : attachment.file.name}
                aria-label={ready ? `${attachment.file.name} (${attachedWord})` : attachment.file.name}
              >
                <FileText aria-hidden="true" />
                <span>{attachment.file.name}</span>
              </span>
            )}
            {!ready && (
              <span className="composer-attachment-state">
                {/* a tile that failed or has no room shows the glyph alone: the line above or below the box
                    already says what happened, once */}
                {attachment.state === "no-room" || attachment.state === "error"
                  ? <><TriangleAlert aria-hidden="true" /><span className="visually-hidden">{t(attachment.state === "error" ? "Failed" : "No room")}</span></>
                  : t("Uploading")}
              </span>
            )}
            <button
              type="button"
              className="composer-attachment-remove"
              aria-label={t("Remove {file}", { file: attachment.file.name })}
              onClick={() => onRemove(attachment)}
            >
              <X aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
