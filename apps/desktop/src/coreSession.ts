/**
 * Which hc session the desktop app runs its core on. A new install takes hc's shared session (SHARED_SESSION), so the
 * terminals hc's command line and the Herdr app open there show in Ovis from its first start. An install from before
 * keeps the app's own session (APP_SESSION) until Settings → Runtime switches it (switchSession). The choice is kept in
 * `<userData>/core-session`, apart from the record of the session a launch did start its core on (hc-session,
 * packages/hc/app-session.ts), which the uninstallers read. A switch never stops a core: the session it leaves keeps
 * its terminals running, and Settings offers the way back to an install that switched from its own session (the
 * session switched from is kept beside the choice).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_SESSION, APP_SESSION_FILE, SHARED_SESSION, appCore, readAppSession } from "../../../packages/hc/app-session.ts";
import { runProcess } from "../../../packages/protocol/desktop-process.ts";

type Env = Record<string, string | undefined>;
export type Choice = typeof APP_SESSION | typeof SHARED_SESSION;

/** the file in the app's data folder that names the session this install chose */
export const CHOICE_FILE = "core-session";

const asChoice = (text: string | undefined): Choice | null => {
  const trimmed = text?.trim();
  return trimmed === APP_SESSION || trimmed === SHARED_SESSION ? trimmed : null;
};

/** The choice file's lines: the session chosen, then the one a switch left (none before any switch). */
function readChoiceFile(file: string): { choice: Choice | null; previous: Choice | null } {
  try {
    const [choice, previous] = readFileSync(file, "utf8").split("\n");
    return { choice: asChoice(choice), previous: asChoice(previous) };
  } catch { return { choice: null, previous: null }; }
}

/**
 * Keeps `choice` as this install's, with `previous`, the session a switch left, beside it; written aside and renamed
 * into place: a failed write throws and leaves the old one.
 */
export function saveChoice(userData: string, choice: Choice, previous?: Choice): void {
  mkdirSync(userData, { recursive: true });
  const file = join(userData, CHOICE_FILE);
  writeFileSync(`${file}.tmp`, `${choice}\n${previous === undefined ? "" : `${previous}\n`}`);
  renameSync(`${file}.tmp`, file);
}

/**
 * The session this install chose, chosen and kept on its first launch: an install from before (any record of a launch,
 * whatever session it names, as a launch once overridden with HC_SESSION recorded that run, or a copy of hc from before
 * records) stays on the app's own session; a new one takes the shared session.
 */
export function chosenSession(userData: string): Choice {
  const kept = readChoiceFile(join(userData, CHOICE_FILE)).choice;
  if (kept !== null) return kept;
  const before = readAppSession(join(userData, APP_SESSION_FILE)) !== null || existsSync(join(userData, "bin"));
  const choice = before ? APP_SESSION : SHARED_SESSION;
  saveChoice(userData, choice);
  return choice;
}

/**
 * What the app's own session's address holds where hc in `env` reaches it: no core (`absent`), a core positively the
 * app's (`present`: on Linux its one listener serves that session by its own environment, app-session.ts appCore), or
 * something this platform cannot tell for the app's (`unknown`: Windows' pipes, macOS's sockets, another session's core).
 */
export type OwnCore = "absent" | "present" | "unknown";

export function observeOwnCore(env: Env, platform: NodeJS.Platform = process.platform): OwnCore {
  const found = appCore({ ...env, HC_SESSION: APP_SESSION }, APP_SESSION, platform);
  switch (found.kind) {
    case "none": return "absent";
    case "app": return "present";
    case "unknown": return "unknown";
  }
}

/**
 * What Settings says beside the way back: that the terminals from before keep running (`running`: the core there is
 * positively the app's), that switching back shows what still runs there (`back`: macOS and Windows cannot tell it for
 * the app's), or nothing (no core there).
 */
export type OwnNote = "running" | "back" | null;

/**
 * The session the app's core runs on in `env` (HC_SESSION when it names one), and what Settings offers: the shared
 * session to an install on the app's own, the way back to an install that switched from its own session, on every
 * platform, and nothing where HC_SESSION decides. `observe` only chooses the note beside the way back.
 */
export function sessionState(env: Env, userData: string, observe: (env: Env) => OwnCore = observeOwnCore): { session: string; offer: "shared" | "own" | null; note: OwnNote } {
  const chosen = chosenSession(userData);
  const named = env["HC_SESSION"]?.trim();
  if (named) return { session: named, offer: null, note: null };
  if (chosen === APP_SESSION) return { session: chosen, offer: "shared", note: null };
  if (readChoiceFile(join(userData, CHOICE_FILE)).previous !== APP_SESSION) return { session: chosen, offer: null, note: null };
  const seen = observe(env);
  return { session: chosen, offer: "own", note: seen === "present" ? "running" : seen === "unknown" ? "back" : null };
}

/** Whether this app's server may serve a session's core: S3's lock on it free (core-lock.ts), or why not. */
export type Probe = { free: true } | { free: false; message: string };

/**
 * Asks S3's own lock (`ovis-server core-free`, apps/host/herdr-core/core-free.ts) whether a server may serve the core
 * hc in `env` reaches, taken and let go of at once, so nothing stops for a session another Ovis serves. `command` is
 * the server binary and its entry. Anything but a plain yes or no is a no, with what it said.
 */
export async function probeCore(command: readonly string[], env: Env): Promise<Probe> {
  const { code, output } = await runProcess(command[0]!, command.slice(1), env, null, 30_000);
  if (code === 0) return { free: true };
  return { free: false, message: output.trim() || `the herdr-core lock could not be checked (exit ${code ?? "on its timeout"})` };
}

/** What the switch asks of the app: its server stopped (its core and terminals run on), and started on a session. */
export interface SwitchSteps {
  probe(session: Choice): Promise<Probe>;
  stopServer(): Promise<void>;
  /** the app's core and server started on `session`: null once its server serves, else why not */
  launch(session: Choice): Promise<string | null>;
  /** the app started again on `session`, the one it had, once the switch was refused for `refusal`: null once its server serves there, else why not */
  restore(session: Choice, refusal: string): Promise<string | null>;
}

/**
 * How a switch ended: switched; refused with the app serving the session it had (`restored`, as it is before anything
 * stops); or refused with the app serving neither, and why the restore failed too.
 */
export type SwitchResult =
  | { switched: true }
  | { switched: false; refusal: string; restored: true }
  | { switched: false; refusal: string; restored: false; restoreFailure: string };

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** a launch or restore as an answer: null once it serves, else why not, a rejection included (a port that cannot be chosen) */
async function served(start: () => Promise<string | null>): Promise<string | null> {
  try { return await start(); } catch (error) { return reason(error); }
}

/**
 * Moves the app from session `from` to `to`, stopping no core: the target is probed first, and a target another Ovis
 * serves changes nothing. Only once the app's server serves the target is the choice saved; a target that refuses or
 * fails after all, or a choice that cannot be saved, starts the app again on `from`, its choice as it was, and only a
 * server that serves there again counts as restored.
 */
export async function switchSession(userData: string, from: Choice, to: Choice, steps: SwitchSteps): Promise<SwitchResult> {
  const probe = await steps.probe(to);
  if (!probe.free) return { switched: false, refusal: probe.message, restored: true };
  const back = async (refusal: string): Promise<SwitchResult> => {
    const down = await served(() => steps.restore(from, refusal));
    return down === null ? { switched: false, refusal, restored: true } : { switched: false, refusal, restored: false, restoreFailure: down };
  };
  await steps.stopServer();
  const refused = await served(() => steps.launch(to));
  if (refused !== null) return back(refused);
  try {
    saveChoice(userData, to, from);
    return { switched: true };
  } catch (error) {
    await steps.stopServer();
    return back(`the choice could not be saved (${reason(error)})`);
  }
}
