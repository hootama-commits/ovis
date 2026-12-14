import { describe, expect, test } from "bun:test";
import { SCREEN_AUTO_RETURN, paneLensFlags, peekFor, returnBlocked, watchReturn, type TerminalPeek } from "./terminalPeek.ts";

const peek: TerminalPeek = { slot: "a", machineId: "local", paneId: "w1:p1", command: "/usage", text: "/usage", knownOutcomeIds: ["o1"], auto: true, watch: null, inputRowSeen: true };

describe("paneLensFlags", () => {
  test("the chat lens covers the grid", () => {
    expect(paneLensFlags("chat", null)).toEqual({ chatMounted: true, gridCovered: true });
  });

  test("a peek keeps the chat mounted and uncovers the grid", () => {
    expect(paneLensFlags("chat", peek)).toEqual({ chatMounted: true, gridCovered: false });
  });

  test("the terminal lens has no chat to keep", () => {
    expect(paneLensFlags("terminal", null)).toEqual({ chatMounted: false, gridCovered: false });
    expect(paneLensFlags("terminal", peek)).toEqual({ chatMounted: false, gridCovered: false });
  });
});

describe("peekFor", () => {
  test("is the peek of its own half, PC and pane", () => {
    expect(peekFor(peek, "a", "local", "w1:p1")).toBe(peek);
  });

  test("no other half, PC or pane shows it", () => {
    expect(peekFor(peek, "b", "local", "w1:p1")).toBeNull();
    expect(peekFor(peek, "a", "remote", "w1:p1")).toBeNull();
    expect(peekFor(peek, "a", "local", "w1:p2")).toBeNull();
    expect(peekFor(peek, "a", "local", null)).toBeNull();
    expect(peekFor(null, "a", "local", "w1:p1")).toBeNull();
  });
});

describe("SCREEN_AUTO_RETURN", () => {
  const RECORDED: Record<string, string[]> = {
    codex: ["permissions", "theme", "statusline", "resume", "review", "rename", "new", "fork", "usage", "diff"],
    omp: ["settings", "hotkeys", "tree", "resume", "extensions", "agents", "usage", "context", "btw"],
    pi: ["settings", "tree", "resume", "scoped-models"],
    gjc: ["settings", "theme", "tree", "resume", "sessions", "transcript", "routing"],
    omo: ["settings", "tree", "thinking", "scoped-models", "favorite-models", "sessions", "resume", "rename", "share", "trust"],
    hermes: ["model", "reload-mcp", "new", "reset", "clear"],
    devin: ["model", "models", "config", "resume", "theme", "shortcuts", "mode", "btw"],
    agy: ["model", "resume", "config", "permissions", "mcp", "skills", "usage", "context", "help", "tasks", "rewind", "artifact", "codesearch", "diff", "changelog"],
    grok: ["settings", "sessions", "resume", "plugins", "skills", "hooks", "help", "usage", "context", "history"],
  };

  test("lists exactly the recorded commands", () => {
    expect(Object.fromEntries(Object.entries(SCREEN_AUTO_RETURN).map(([agent, known]) => [agent, [...known.bare]]))).toEqual(RECORDED);
  });
});

describe("watchReturn", () => {
  test("arms on the agent's arm set, returns on the next ready frame", () => {
    expect(watchReturn("codex", false, "gone")).toEqual({ step: "wait", armed: true });
    expect(watchReturn("codex", true, "gone")).toEqual({ step: "wait", armed: true });
    expect(watchReturn("codex", true, "ready")).toEqual({ step: "return" });
    expect(watchReturn("agy", false, "covered")).toEqual({ step: "wait", armed: true });
    expect(watchReturn("codex", false, "covered")).toEqual({ step: "wait", armed: false });
    // Hermes draws its row again before every screen: only a covered row arms it
    expect(watchReturn("hermes", false, "gone")).toEqual({ step: "wait", armed: false });
    expect(watchReturn("hermes", false, "covered")).toEqual({ step: "wait", armed: true });
  });

  test("a ready or draft frame before arming, and a blank frame, change nothing", () => {
    expect(watchReturn("omp", false, "ready")).toEqual({ step: "wait", armed: false });
    expect(watchReturn("omp", false, "draft")).toEqual({ step: "wait", armed: false });
    expect(watchReturn("omp", false, "unknown")).toEqual({ step: "wait", armed: false });
    expect(watchReturn("omp", true, "unknown")).toEqual({ step: "wait", armed: true });
  });

  test("a draft after arming, or an agent with no screen return, leaves it to the reader", () => {
    expect(watchReturn("grok", true, "draft")).toEqual({ step: "manual" });
    expect(watchReturn("claude", false, "gone")).toEqual({ step: "manual" });
    expect(watchReturn("opencode", true, "ready")).toEqual({ step: "manual" });
  });
});

describe("returnBlocked", () => {
  const none = { heldDraft: false, findOpen: false, composing: false };
  test("nothing in the way lets the chat come back", () => {
    expect(returnBlocked(none)).toBe(false);
  });

  test("held terminal input, the find bar or a composition keeps the terminal", () => {
    expect(returnBlocked({ ...none, heldDraft: true })).toBe(true);
    expect(returnBlocked({ ...none, findOpen: true })).toBe(true);
    expect(returnBlocked({ ...none, composing: true })).toBe(true);
  });
});
