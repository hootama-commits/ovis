import { useEffect, useState } from "react";
import { History, Share2 } from "lucide-react";

import { useT } from "../lib/i18n.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { SettingsRow } from "./SettingsControls.tsx";

/** Which switch of hc session the desktop app offers (apps/desktop/src/coreSession.ts sessionState), and why its last one did not happen. */
interface SessionState {
  offer: "shared" | "own" | null;
  /** beside the way back: the app's own core seen running (`running`), one that cannot be told for the app's (`back`), or none */
  note: "running" | "back" | null;
  refusal: string | null;
}

/** The desktop app's bridge (apps/desktop/src/preload.ts ovisSession); null elsewhere, where there is no row. */
interface SessionBridge {
  state(): Promise<unknown>;
  switch(): Promise<unknown>;
}

function sessionBridge(): SessionBridge | null {
  const bridge = typeof window === "undefined" ? undefined : (window as Window & { ovisSession?: Partial<SessionBridge> }).ovisSession;
  return typeof bridge?.state === "function" && typeof bridge.switch === "function" ? bridge as SessionBridge : null;
}

function parseState(value: unknown): SessionState | null {
  if (typeof value !== "object" || value === null) return null;
  const { offer, note, refusal } = value as Record<string, unknown>;
  if (offer !== "shared" && offer !== "own" && offer !== null) return null;
  return { offer, note: note === "running" || note === "back" ? note : null, refusal: typeof refusal === "string" ? refusal : null };
}

/**
 * Settings → Runtime in the desktop app: the switch between the app's own hc session and herdr-core's shared one.
 * Neither direction stops a terminal: the session left keeps its terminals running, and an install that switched gets
 * the way back on every platform, saying its terminals keep running only where the core there is positively the app's
 * (Linux), and that switching back shows them where it cannot be told (macOS, Windows). Going to the shared session asks first; a
 * refusal (another Ovis already serves the shared session) says why the app stayed.
 */
export function SharedSessionRow() {
  const t = useT();
  const [bridge] = useState(sessionBridge);
  const [state, setState] = useState<SessionState | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void bridge?.state().then((read) => { if (current) setState(parseState(read)); }).catch(() => {});
    return () => { current = false; };
  }, [bridge]);
  if (bridge === null || state === null || state.offer === null) return null;
  const switchNow = async (): Promise<void> => {
    setSwitching(true);
    setRefusal(null);
    const answer = await bridge.switch();
    const refused = typeof answer === "object" && answer !== null && (answer as { switched?: unknown }).switched !== true;
    const said = refused ? (answer as { refusal?: unknown }).refusal : null;
    setSwitching(!refused);
    if (refused) setRefusal(typeof said === "string" ? said : t("Ovis could not switch."));
  };
  const why = refusal ?? state.refusal;
  const status = switching ? <span className="settings-condition" role="status">{state.offer === "shared" ? t("Restarting Ovis on the shared session…") : t("Restarting Ovis on its own session…")}</span>
    : why !== null ? <span className="settings-condition" role="status" data-session-refused>{t("Ovis stayed where it was: {reason}", { reason: why })}</span>
    : undefined;
  if (state.offer === "own") {
    const note = state.note === "running" ? <span className="settings-condition" data-own-session-note>{t("The terminals from before the switch keep running in Ovis's own session. Switch back to see them, and close the ones you recognise there.")}</span>
      : state.note === "back" ? <span className="settings-condition" data-own-session-back>{t("Switching back shows the terminals still running in Ovis's own session again.")}</span>
      : undefined;
    return (
      <SettingsRow icon={History} label={t("Ovis's own session")}
        description={t("The session Ovis used before you switched to the shared one.")}
        condition={status ?? note}>
        <button type="button" className="btn" data-own-session disabled={switching} onClick={() => void switchNow()}>{t("Switch back")}</button>
      </SettingsRow>
    );
  }
  return (
    <>
      <SettingsRow icon={Share2} label={t("Shared terminals")}
        description={t("Ovis keeps its terminals in a session of its own. On herdr-core's shared session it also shows the terminals the hc command and the Herdr app open.")}
        condition={status}>
        <button type="button" className="btn" data-shared-session disabled={switching} onClick={() => setConfirming(true)}>{t("Switch")}</button>
      </SettingsRow>
      {confirming && (
        <ConfirmDialog
          title={t("Switch to the shared session?")}
          body={t("Ovis restarts on herdr-core's shared session and shows the terminals there, including the ones the hc command and the Herdr app open. The terminals in Ovis's own session keep running; Ovis just stops showing them. A Switch back button then stays here, and switching back shows them again.")}
          confirmLabel={t("Switch")}
          onConfirm={async () => {
            setConfirming(false);
            await switchNow();
          }}
          onClose={() => setConfirming(false)}
        />
      )}
    </>
  );
}
