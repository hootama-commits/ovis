import { describe, expect, it } from "bun:test";
import { AdapterError } from "../../../packages/hc/errors.ts";
import { OTHER_WORKSPACE_ID } from "../../../packages/hc/snapshot.ts";
import type { SessionSnapshot } from "../../../packages/protocol/runtime-api.ts";
import { createAppTab, herdrAppBinary, openAppTab, type RunApp } from "./app-tab.ts";

const snapshot = (tabs: { tab_id: string; pane: string }[]): SessionSnapshot => ({
  workspaces: [{ workspace_id: "sp1", label: "Home", number: 1, active_tab_id: "tb0", agent_status: "unknown", focused: false, pane_count: tabs.length, tab_count: tabs.length }],
  tabs: tabs.map(({ tab_id }, index) => ({ tab_id, workspace_id: "sp1", label: String(index + 1), number: index + 1, agent_status: "unknown", focused: false, pane_count: 1 })),
  panes: tabs.map(({ tab_id, pane }) => ({ pane_id: pane, workspace_id: "sp1", tab_id, cwd: "C:\\work" })),
} as unknown as SessionSnapshot);

const answering = (stdout: string, code = 0) => {
  const asked: string[][] = [];
  const run: RunApp = async (argv) => { asked.push(argv); return { code, stdout, stderr: "" }; };
  return { asked, run };
};

describe("openAppTab", () => {
  it("asks the app for an unfocused tab in the space and answers its tab and terminal", async () => {
    const { asked, run } = answering(JSON.stringify({ space: "sp1", tab: "tb9", terminal: "t9" }));
    expect(await openAppTab("herdr-app", { space: "sp1", name: "api", folder: "C:\\work" }, run)).toEqual({ tab: "tb9", terminal: "t9" });
    expect(asked).toEqual([["herdr-app", "do", "tab.new", JSON.stringify({ space: "sp1", focus: false, name: "api", folder: "C:\\work" })]]);
  });

  it("says the app's error as unsupported", async () => {
    const { run } = answering(JSON.stringify({ error: "no window is open" }), 1);
    const failed = await openAppTab("herdr-app", { space: "sp1" }, run).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(AdapterError);
    expect((failed as AdapterError).code).toBe("unsupported");
    expect((failed as AdapterError).message).toContain("no window is open");
  });

  it("says a CLI that cannot start as unsupported", async () => {
    const run: RunApp = async () => { throw new Error("ENOENT: no such file or directory"); };
    await expect(openAppTab("C:\\gone\\herdr-app.exe", { space: "sp1" }, run)).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("createAppTab", () => {
  const deps = (reads: SessionSnapshot[], run: RunApp, wrote: string[] = []) => ({
    shown: snapshot([{ tab_id: "tb0", pane: "t0" }]),
    binary: "herdr-app",
    fresh: async () => (reads.length > 1 ? reads.shift()! : reads[0]!),
    startFolder: (folder: string | undefined) => folder,
    beforeWrite: () => { wrote.push("guard"); },
    run,
    sleep: async () => {},
  });

  it("starts in the space's folder and answers the tab once a read shows it", async () => {
    const { asked, run } = answering(JSON.stringify({ space: "sp1", tab: "tb9", terminal: "t9" }));
    const wrote: string[] = [];
    const before = snapshot([{ tab_id: "tb0", pane: "t0" }]);
    const after = snapshot([{ tab_id: "tb0", pane: "t0" }, { tab_id: "tb9", pane: "t9" }]);
    const made = await createAppTab(deps([before, after], run, wrote), "sp1", { name: undefined, cwd: undefined });
    expect(made.tab.tab_id).toBe("tb9");
    expect(made.root_pane.pane_id).toBe("t9");
    expect(wrote).toEqual(["guard"]);
    expect(JSON.parse(asked[0]![3]!)).toEqual({ space: "sp1", focus: false, folder: "C:\\work" });
  });

  it("refuses Other terminals and an unknown space without asking the app", async () => {
    const { asked, run } = answering("{}");
    await expect(createAppTab(deps([], run), OTHER_WORKSPACE_ID, {})).rejects.toMatchObject({ code: "unsupported" });
    await expect(createAppTab(deps([], run), "sp-gone", {})).rejects.toMatchObject({ code: "workspace_not_found" });
    expect(asked).toEqual([]);
  });

  it("says the tab opened but is not shown when no read shows it", async () => {
    const { run } = answering(JSON.stringify({ space: "sp1", tab: "tb9", terminal: "t9" }));
    await expect(createAppTab(deps([snapshot([{ tab_id: "tb0", pane: "t0" }])], run), "sp1", {})).rejects.toMatchObject({ code: "layout_not_saved" });
  });
});

describe("herdrAppBinary", () => {
  it("takes HERDR_APP_BIN first", () => {
    expect(herdrAppBinary({ HERDR_APP_BIN: "C:\\tools\\herdr-app.exe" })).toBe("C:\\tools\\herdr-app.exe");
  });
});
