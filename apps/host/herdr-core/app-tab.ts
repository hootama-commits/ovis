/**
 * A tab asked for on a core the Herdr app arranges: Ovis does not write the app's layout, so the app
 * opens the tab itself (`herdr-app do tab.new`, unfocused) and Ovis answers with it as its next read shows it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AdapterError } from "../../../packages/hc/errors.ts";
import { isRecord } from "../../../packages/hc/record.ts";
import { OTHER_WORKSPACE_ID } from "../../../packages/hc/snapshot.ts";
import type { PaneInfo, SessionSnapshot, TabInfo } from "../../../packages/protocol/runtime-api.ts";

const APP_REFUSED = "the Herdr app arranges this core's workspaces, tabs and panes";
const APP_CALL_MS = 15_000;
const SHOWN_TRIES = 15;
const SHOWN_WAIT_MS = 200;

/** The Herdr app's CLI on this machine: HERDR_APP_BIN, else `herdr-app` on PATH, else its Windows install folder. */
export function herdrAppBinary(env: Record<string, string | undefined> = process.env): string | null {
  if (env["HERDR_APP_BIN"]) return env["HERDR_APP_BIN"];
  const onPath = Bun.which("herdr-app");
  if (onPath) return onPath;
  const installed = env["LOCALAPPDATA"] ? join(env["LOCALAPPDATA"], "Programs", "herdr-app", "herdr-app.exe") : null;
  return installed && existsSync(installed) ? installed : null;
}

export type RunApp = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Runs the CLI with no window of its own (CREATE_NO_WINDOW on Windows): `do` only talks to the open window. */
export const runApp: RunApp = async (argv) => {
  const child = Bun.spawn(argv, { windowsHide: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), APP_CALL_MS);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

/** `herdr-app do tab.new` in `space`, unfocused: the app's tab id and its terminal's address. */
export async function openAppTab(binary: string, request: { space: string; name?: string | undefined; folder?: string | undefined }, run: RunApp = runApp): Promise<{ tab: string; terminal: string }> {
  const args = { space: request.space, focus: false, ...(request.name ? { name: request.name } : {}), ...(request.folder ? { folder: request.folder } : {}) };
  const { code, stdout, stderr } = await run([binary, "do", "tab.new", JSON.stringify(args)]).catch((error: unknown) => {
    throw new AdapterError("unsupported", `${APP_REFUSED}, and its CLI could not start: ${error instanceof Error ? error.message : String(error)}`);
  });
  let answer: unknown = null;
  try { answer = JSON.parse(stdout); } catch { /* the app's text is said below */ }
  if (code === 0 && isRecord(answer) && typeof answer["tab"] === "string" && typeof answer["terminal"] === "string") return { tab: answer["tab"], terminal: answer["terminal"] };
  const said = isRecord(answer) && typeof answer["error"] === "string" ? answer["error"] : (stderr || stdout).trim();
  throw new AdapterError("unsupported", `${APP_REFUSED}, and it could not open the tab: ${said || `exit ${code}`}`);
}

export interface AppTabDeps {
  shown: SessionSnapshot;
  binary: string;
  /** a read that begins after the app wrote its layout */
  fresh: () => Promise<SessionSnapshot>;
  startFolder: (folder: string | undefined) => string | undefined;
  beforeWrite?: (() => void) | undefined;
  run?: RunApp;
  sleep?: (ms: number) => Promise<void>;
}

/** A tab of the app's space `workspaceId`, started where that space's first pane works unless `cwd` says. */
export async function createAppTab(deps: AppTabDeps, workspaceId: string, { name, cwd }: { name?: string | undefined; cwd?: string | undefined }): Promise<{ tab: TabInfo; root_pane: PaneInfo }> {
  // Other terminals and a space only labels name are no space of the app's
  if (workspaceId === OTHER_WORKSPACE_ID) throw new AdapterError("unsupported", `${APP_REFUSED}: Other terminals is no space of the app's`);
  if (!deps.shown.workspaces.some((workspace) => workspace.workspace_id === workspaceId)) throw new AdapterError("workspace_not_found", `workspace ${workspaceId} not found`);
  const worked = deps.shown.panes.find((pane) => pane.workspace_id === workspaceId)?.cwd || undefined;
  const folder = cwd ?? deps.startFolder(worked);
  deps.beforeWrite?.();
  const opened = await openAppTab(deps.binary, { space: workspaceId, name, folder }, deps.run);
  const sleep = deps.sleep ?? Bun.sleep;
  for (let attempt = 0; attempt < SHOWN_TRIES; attempt++) {
    const shown = await deps.fresh();
    const tab = shown.tabs.find((candidate) => candidate.tab_id === opened.tab);
    const root_pane = shown.panes.find((candidate) => candidate.pane_id === opened.terminal);
    if (tab && root_pane) return { tab, root_pane };
    await sleep(SHOWN_WAIT_MS);
  }
  throw new AdapterError("layout_not_saved", `the Herdr app opened tab ${opened.tab} (terminal ${opened.terminal}), but this core does not show it yet`);
}
