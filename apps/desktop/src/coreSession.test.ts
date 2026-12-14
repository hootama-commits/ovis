import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_SESSION_FILE } from "../../../packages/hc/app-session.ts";
import { CHOICE_FILE, chosenSession, sessionState, switchSession, type OwnCore, type SwitchSteps } from "./coreSession.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** a data folder (`<userData>`) holding what an earlier install left there */
function userData(left: { record?: string; bin?: true; choice?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-session-"));
  dirs.push(dir);
  if (left.record !== undefined) writeFileSync(join(dir, APP_SESSION_FILE), left.record);
  if (left.bin) mkdirSync(join(dir, "bin"));
  if (left.choice !== undefined) writeFileSync(join(dir, CHOICE_FILE), left.choice);
  return dir;
}

const choiceIn = (dir: string): string | null => existsSync(join(dir, CHOICE_FILE)) ? readFileSync(join(dir, CHOICE_FILE), "utf8") : null;

describe("the session a launch runs the app's core on", () => {
  it("is hc's shared session for a new install, and stays so once the install has run", () => {
    const dir = userData();
    expect(chosenSession(dir)).toBe("default");
    expect(choiceIn(dir)).toBe("default\n");
    // its first launch left a copy of hc and a record behind: still a choice made, not an install from before
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, APP_SESSION_FILE), "ovis\n");
    expect(chosenSession(dir)).toBe("default");
  });

  it.each([
    ["a record of the app's own session", { record: "ovis\n/run/user/1000/herdr-core/ovis.sock\n" }],
    ["a record from before endpoints", { record: "ovis\n" }],
    ["a record of another session the app was started on", { record: "ost\n" }],
    ["only its copy of hc, from before records", { bin: true }],
    // a launch once overridden with HC_SESSION=default recorded that run, not a choice
    ["a last record of the shared session from a one-off override, beside its copy of hc", { record: "default\n", bin: true }],
    ["a last record of the shared session from a one-off override", { record: "default\n" }],
  ] as const)("keeps an install from before on the app's own session (%s)", (_, left) => {
    const dir = userData(left);
    expect(chosenSession(dir)).toBe("ovis");
    expect(choiceIn(dir)).toBe("ovis\n");
  });

  it("works the choice out again where the file names neither session", () => {
    expect(chosenSession(userData({ choice: "work\n" }))).toBe("default");
    expect(chosenSession(userData({ choice: "work\n", bin: true }))).toBe("ovis");
  });
});

describe("what Settings offers", () => {
  const env = (dir: string) => ({ PATH: "/usr/bin:/bin", HOME: join(dir, "home"), XDG_RUNTIME_DIR: join(dir, "run"), XDG_CONFIG_HOME: join(dir, "config") });
  /** what the app's own session's address is said to hold, whatever this host's platform */
  const seen = (said: OwnCore) => (): OwnCore => said;

  it("offers the shared session to an install on the app's own session, and nothing where HC_SESSION names one", () => {
    const own = userData({ choice: "ovis\n" });
    expect(sessionState(env(own), own, seen("present"))).toEqual({ session: "ovis", offer: "shared", note: null });
    expect(sessionState({ ...env(own), HC_SESSION: " ost " }, own, seen("present"))).toEqual({ session: "ost", offer: null, note: null });
  });

  it.each([
    // on Linux, a core positively the app's: its terminals keep running there
    ["a core positively the app's", "present", "running"],
    // macOS's sockets and Windows' pipes cannot be told for the app's: switching back shows what still runs there
    ["a listener that cannot be told for the app's", "unknown", "back"],
    ["no core there", "absent", null],
  ] as const)("offers the way back to an install that switched from its own session, whatever is seen there: %s", (_, said, note) => {
    const dir = userData({ choice: "default\novis\n" });
    expect(sessionState(env(dir), dir, seen(said))).toEqual({ session: "default", offer: "own", note });
  });

  it.each(["present", "unknown", "absent"] as const)("offers nothing to an install that took the shared session from its start, beside a core seen as %s", (said) => {
    const dir = userData({ choice: "default\n" });
    expect(sessionState(env(dir), dir, seen(said))).toEqual({ session: "default", offer: null, note: null });
  });

  it("keeps the session switched to as the choice, the one switched from beside it", () => {
    expect(chosenSession(userData({ choice: "default\novis\n" }))).toBe("default");
  });
});

describe("the switch between sessions", () => {
  /** steps that write down what was asked of them: the target's probe answers `probe`, a launch and the restore answer as given */
  function steps(probe: Awaited<ReturnType<SwitchSteps["probe"]>>, answers: { launch?: (session: string) => Promise<string | null>; restore?: () => Promise<string | null> } = {}) {
    const asked: string[] = [];
    const given: SwitchSteps = {
      probe: async (session) => { asked.push(`probe ${session}`); return probe; },
      stopServer: async () => { asked.push("stop server"); },
      launch: async (session) => { asked.push(`launch ${session}`); return (answers.launch ?? (async () => null))(session); },
      restore: async (session) => { asked.push(`restore ${session}`); return (answers.restore ?? (async () => null))(); },
    };
    return { asked, given };
  }

  it("stops and changes nothing where another Ovis already serves the target, and gives its refusal", async () => {
    const dir = userData({ choice: "ovis\n" });
    const { asked, given } = steps({ free: false, message: "Another Ovis already serves this herdr-core (/run/default.sock)" });
    expect(await switchSession(dir, "ovis", "default", given)).toEqual({ switched: false, refusal: "Another Ovis already serves this herdr-core (/run/default.sock)", restored: true });
    expect({ asked, choice: choiceIn(dir) }).toEqual({ asked: ["probe default"], choice: "ovis\n" });
  });

  it("saves the target only once Ovis serves it", async () => {
    const dir = userData({ choice: "ovis\n" });
    const { asked, given } = steps({ free: true });
    expect(await switchSession(dir, "ovis", "default", given)).toEqual({ switched: true });
    expect({ asked, choice: choiceIn(dir) }).toEqual({ asked: ["probe default", "stop server", "launch default"], choice: "default\novis\n" });
  });

  it("restores the session it had, its choice unchanged, where the target refuses after all", async () => {
    const dir = userData({ choice: "ovis\n" });
    const { asked, given } = steps({ free: true }, { launch: async (session) => session === "default" ? "Another Ovis already serves this herdr-core" : null });
    expect(await switchSession(dir, "ovis", "default", given)).toEqual({ switched: false, refusal: "Another Ovis already serves this herdr-core", restored: true });
    expect({ asked, choice: choiceIn(dir) }).toEqual({ asked: ["probe default", "stop server", "launch default", "restore ovis"], choice: "ovis\n" });
  });

  it("restores the session it had where the target's launch rejects, as a port that cannot be chosen does", async () => {
    const dir = userData({ choice: "ovis\n" });
    const { asked, given } = steps({ free: true }, { launch: async () => { throw new Error("listen EADDRINUSE"); } });
    expect(await switchSession(dir, "ovis", "default", given)).toEqual({ switched: false, refusal: "listen EADDRINUSE", restored: true });
    expect({ asked, choice: choiceIn(dir) }).toEqual({ asked: ["probe default", "stop server", "launch default", "restore ovis"], choice: "ovis\n" });
  });

  it.each([
    ["is refused too, as where another Ovis took the session it left", async (): Promise<string> => "Another Ovis already serves this herdr-core (/run/ovis.sock)", "Another Ovis already serves this herdr-core (/run/ovis.sock)"],
    ["rejects", async (): Promise<string> => { throw new Error("listen EADDRINUSE"); }, "listen EADDRINUSE"],
  ] as const)("says the session it had is not served again where its restore %s, with both reasons", async (_, restore, down) => {
    const dir = userData({ choice: "ovis\n" });
    const { given } = steps({ free: true }, { launch: async () => "Another Ovis already serves this herdr-core (/run/default.sock)", restore });
    expect(await switchSession(dir, "ovis", "default", given)).toEqual({ switched: false, refusal: "Another Ovis already serves this herdr-core (/run/default.sock)", restored: false, restoreFailure: down });
    expect(choiceIn(dir)).toBe("ovis\n");
  });

  it("restores the session it had, its choice unchanged, where the choice cannot be saved", async () => {
    const dir = userData({ choice: "ovis\n" });
    // the choice is written aside, then renamed into place: a folder where its file would go fails the write
    mkdirSync(join(dir, `${CHOICE_FILE}.tmp`));
    const { asked, given } = steps({ free: true });
    const result = await switchSession(dir, "ovis", "default", given);
    expect({ switched: result.switched, restored: result.switched ? null : result.restored }).toEqual({ switched: false, restored: true });
    expect({ asked, choice: choiceIn(dir) }).toEqual({ asked: ["probe default", "stop server", "launch default", "stop server", "restore ovis"], choice: "ovis\n" });
  });
});
