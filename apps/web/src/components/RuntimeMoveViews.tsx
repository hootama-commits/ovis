import type { ReactNode } from "react";
import { Check } from "lucide-react";

import type { MoveLeft, MovePane, MovePlan, MoveStatus, MoveStopAllOffer, MoveStopping } from "../../../../packages/protocol/runtime-move.ts";
import type { Translate } from "../lib/i18n.ts";
import { agentName, blockingPanes, moveReasonText, moveStepText, moveWhyText, paneAgent, paneTitle, tabPaneIds, verdictTag, type MoveMode } from "../lib/runtimeMove.ts";

const STEPS = ["ending_agents", "building", "starting_agents", "switching"] as const;
/** an import builds on the core the app already serves: nothing switches */
const IMPORT_STEPS: readonly (typeof STEPS)[number][] = STEPS.filter((step) => step !== "switching");

function PaneLine({ t, pane, action }: { t: Translate; pane: MovePane; action?: ReactNode }) {
  const tag = verdictTag(t, pane.verdict);
  return (
    <>
      <span className="runtime-move-pane-text">
        <span className="runtime-move-pane-name">{paneTitle(t, pane)}</span>
        {pane.cwd !== null && <span className="runtime-move-cwd">{pane.cwd}</span>}
      </span>
      <span className="runtime-move-tag" data-tone={tag.tone}>{tag.text}</span>
      {action}
    </>
  );
}

interface WaitActions {
  stopping: readonly MoveStopping[];
  pending: boolean;
  /** null: the desktop app's import, which ends nothing in herdr */
  onStop: ((pane: MovePane, force: boolean) => void) | null;
  onOpenPane: ((paneId: string) => void) | null;
}

/** An agent is never ended from here: its pane opens, and the person ends it there. */
function PaneAction({ t, pane, stopping, pending, onStop, onOpenPane }: WaitActions & { t: Translate; pane: MovePane }) {
  const { verdict } = pane;
  if (verdict.kind === "busy" && verdict.reason === "command_running") {
    if (onStop === null) return null;
    const tried = stopping.find((entry) => entry.pane_id === pane.pane_id);
    if (tried?.force) return <button type="button" className="btn btn-danger" disabled={pending} onClick={() => onStop(pane, true)}>{t("Force end")}</button>;
    if (tried) return <button type="button" className="btn" disabled>{t("Ending…")}</button>;
    return <button type="button" className="btn" disabled={pending} onClick={() => onStop(pane, false)}>{t("End")}</button>;
  }
  if (paneAgent(pane) === null || onOpenPane === null) return null;
  return <button type="button" className="btn" onClick={() => onOpenPane(pane.pane_id)}>{t("Open the agent's pane")}</button>;
}

export function PlanView({ t, plan, leadId }: { t: Translate; plan: MovePlan; leadId: string }) {
  const byId = new Map(plan.panes.map((pane) => [pane.pane_id, pane]));
  return (
    <>
      <p className="runtime-move-note" id={leadId}>{t("Scrollback and programs running in shells do not come along. herdr itself stays as it is.")} {t("Each pane opens a new shell from your login profile: variables set by hand in a pane stay behind.")}</p>
      <ul className="runtime-move-tree">
        {plan.workspaces.map((workspace) => (
          <li key={workspace.workspace_id}>
            <span className="runtime-move-workspace">{workspace.name}</span>
            <ul>
              {workspace.tabs.map((tab) => (
                <li key={tab.tab_id}>
                  <span className="runtime-move-tab">{tab.name}</span>
                  <ul>
                    {tabPaneIds(tab.root).flatMap((paneId) => { const pane = byId.get(paneId); return pane ? [<li key={paneId} className="runtime-move-pane"><PaneLine t={t} pane={pane} /></li>] : []; })}
                  </ul>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </>
  );
}

export function WaitingView({ t, plan, leadId, confirming, mode, ...actions }: WaitActions & { t: Translate; plan: MovePlan; leadId: string; confirming: MoveStopAllOffer["panes"] | null; mode: MoveMode }) {
  const held = blockingPanes(plan);
  return (
    <>
      <p className="runtime-move-lead" id={leadId} role="status">{held.length === 1 ? t("One pane is at work. Everything moves at once when it is done.") : t("{n} panes are at work. Everything moves at once when they are done.", { n: held.length })}</p>
      <ul className="runtime-move-list">
        {held.map((pane) => <li key={pane.pane_id} className="runtime-move-pane"><PaneLine t={t} pane={pane} action={<PaneAction t={t} pane={pane} {...actions} />} /></li>)}
      </ul>
      {confirming === null
        ? <p className="runtime-move-note">{mode === "import" ? t("End each command and close each agent marked above in herdr yourself; the import goes on by itself once nothing runs there.") : t("End an agent marked above yourself; the move goes on by itself once nothing runs.")}</p>
        : <div className="runtime-move-confirm" role="alert">
            {confirming.length === 1 ? t("Ends 1 running command. Unsaved work may be lost.") : t("Ends {n} running commands. Unsaved work may be lost.", { n: confirming.length })}
            {/* each pane the server's token covers, which may differ from the last poll's rows: its command and where */}
            <ul className="runtime-move-confirm-list">
              {confirming.map((covered) => {
                const pane = plan.panes.find((entry) => entry.pane_id === covered.pane_id);
                const where = pane?.name ?? pane?.cwd ?? null;
                return <li key={covered.pane_id}>{where === null ? covered.command : `${covered.command} · ${where}`}</li>;
              })}
            </ul>
          </div>}
    </>
  );
}

export function MovingView({ t, status, leadId, mode }: { t: Translate; status: Extract<MoveStatus, { state: "moving" }>; leadId: string; mode: MoveMode }) {
  const steps: readonly (typeof STEPS)[number][] = mode === "import" ? IMPORT_STEPS : STEPS;
  const at = steps.indexOf(status.step);
  return (
    <ol className="runtime-move-steps" id={leadId} aria-live="polite">
      {steps.map((step, index) => (
        <li key={step} data-state={index < at ? "done" : index === at ? "now" : "later"}>
          <span className="runtime-move-mark" aria-hidden="true">{index < at && <Check />}</span>
          <span>{moveStepText(t, step, mode)}</span>
          {index === at && <span className="runtime-move-count">{status.done}/{status.total}</span>}
        </li>
      ))}
    </ol>
  );
}

/**
 * What the server found of an interrupted move's agent (its `why`), the group it is listed in: an ended one it offers to
 * reopen apart from the other ended ones, anything it did not check as unknown, a reopen whose start was never confirmed
 * on its own (it may run in herdr now), and a reopen that failed with its reason.
 */
const GROUPS = { herdr_core_copy_ended: "ended", running_on_herdr_core: "running", herdr_core_unknown: "unknown", unchecked: "unknown", reopened: "reopened", reopen_unconfirmed: "unconfirmed" } as const;
type Group = (typeof GROUPS)[keyof typeof GROUPS] | "reopenable" | "other";
const ORDER: readonly Group[] = ["reopenable", "ended", "running", "unknown", "reopened", "unconfirmed", "other"];

function PaneList({ t, items, byId, why }: { t: Translate; items: MoveLeft[]; byId: ReadonlyMap<string, MovePane>; why: boolean }) {
  return (
    <ul className="runtime-move-list">
      {items.map((item) => {
        // the agent the move ended or started there, under the name the person gave its pane: the pane itself may show a
        // shell by now
        const name = byId.get(item.pane_id)?.name ?? null;
        return (
          <li key={item.pane_id} className="runtime-move-pane">
            <span className="runtime-move-pane-text">
              <span className="runtime-move-pane-name">{name ?? agentName(item.agent)}</span>
              {why && <span className="runtime-move-why">{moveWhyText(t, item.why)}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** what the move or import started may still run, its rollback not having confirmed it gone */
function Uncleared({ t, mode }: { t: Translate; mode: MoveMode }) {
  return <p className="runtime-move-note">{mode === "import" ? t("Some terminals the import started in the app may still run.") : t("Some terminals the move started on herdr-core may still run.")}</p>;
}

export function ResultView({ t, plan, status, leadId, mode }: { t: Translate; plan: MovePlan; status: Extract<MoveStatus, { state: "rolled_back" | "interrupted" }>; leadId: string; mode: MoveMode }) {
  const byId = new Map(plan.panes.map((pane) => [pane.pane_id, pane]));
  if (status.state === "rolled_back") {
    return (
      <>
        <p className="runtime-move-lead" id={leadId} role="status">{t("Could not move. Ovis put back what it could; anything it could not is listed below.")}</p>
        <p className="runtime-move-reason">{moveReasonText(t, status.reason, mode)}</p>
        {status.left.length > 0 && <>
          <p className="runtime-move-note">{t("Not reopened in herdr:")}</p>
          <PaneList t={t} items={status.left} byId={byId} why />
        </>}
        {status.uncleared === true && <Uncleared t={t} mode={mode} />}
      </>
    );
  }
  const offered = new Set(status.reopen?.panes ?? []);
  const groupOf = (item: MoveLeft): Group => {
    const group = (GROUPS as Record<string, Group>)[item.why] ?? "other";
    return group === "ended" && offered.has(item.pane_id) ? "reopenable" : group;
  };
  const heading: Record<Group, string> = {
    reopenable: t("Their copy on herdr-core has ended, and no herdr pane holds their conversation. Ovis can reopen these in their own panes:"),
    ended: t("Their copy on herdr-core has ended:"),
    running: status.reason === "core_taken" ? t("Still running on herdr-core, which another Ovis now serves:") : t("Still running on herdr-core:"),
    unknown: mode === "import" ? t("Ovis could not check whether these run in the app.") : t("Ovis could not check whether these still run on herdr-core."),
    reopened: t("Reopened in herdr:"),
    unconfirmed: t("Ovis began reopening these in herdr and could not confirm it. Check each one's herdr pane before you start it yourself:"),
    other: t("Not reopened in herdr:"),
  };
  return (
    <>
      <p className="runtime-move-reason" id={leadId} role="status">{moveReasonText(t, status.reason, mode)}</p>
      {ORDER.map((group) => {
        const items = status.left.filter((item) => groupOf(item) === group);
        return items.length === 0 ? null : (
          <div key={group} className="runtime-move-group" data-group={group}>
            <p className="runtime-move-note">{heading[group]}</p>
            <PaneList t={t} items={items} byId={byId} why={group === "other"} />
          </div>
        );
      })}
      {status.uncleared === true && <Uncleared t={t} mode={mode} />}
      <p className="runtime-move-note">{mode === "import" ? t("Agents that reopened in the app run there. To go on with an ended conversation, reopen it from herdr yourself.") : t("To reach the agents still running, open the Ovis that serves herdr-core. To go on with an ended conversation, reopen it from herdr yourself.")}</p>
    </>
  );
}
