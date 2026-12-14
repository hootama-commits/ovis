import assert from "node:assert/strict";
import type { SlashCommand } from "../../packages/protocol/protocol.ts";
import type { CaseRun } from "../skill-menu-case.ts";
import { openLens } from "../header-lens.ts";

export const agent = "claude";
/** the demo's own idle Claude pane: its transport answers this pane's commands as Claude's */
export const pane = "flaky";
const builtin = (name: string, description: string, rest: Partial<SlashCommand> = {}): SlashCommand => ({ name, description, source: "builtin", ...rest });
export const commands: SlashCommand[] = [
  builtin("compact", "Compact conversation context", { forms: [{ match: "bare", interaction: "none" }, { match: "other", interaction: "none" }] }),
  builtin("model", "Choose a model", { forms: [{ match: "bare", interaction: "dialog", dialog: "model" }, { match: "other", interaction: "none" }] }),
  builtin("resume", "Resume a conversation by ID or name"),
  builtin("heapdump", "Write a heap snapshot", { visibility: "agent-hidden" }),
  { name: "deploy", description: "Deploy this project.", source: "skill", origin: "project" },
];
export const turnText = "/deploy staging";
export const chips = ["/deploy"];
export const widths = [1280, 390, 320] as const;
export const schemes = ["light", "dark"] as const;
export const enterSendsAt = [320] as const;

export const expect = async ({ page, width, scheme, box, menu, scenario, clear, rowNames, menuFits, rowsBrief, submits }: CaseRun): Promise<void> => {
  const tag = `${scheme}-${width}`;
  const send = page.getByRole("button", { name: "Send message", exact: true });
  const chat = page.locator(".terminal-stack.is-chat:not(.is-peek)");

  await scenario(`chat command groups without terminal group at ${tag}`, `group-${tag}.png`, async (capture) => {
    await box.fill("/");
    await menu.locator(".menu-item").first().waitFor();
    assert.deepEqual(await menu.locator(".menu-heading").allTextContents(), ["Built in", "Project skills"]);
    assert.deepEqual((await rowNames()).sort(), commands.filter((command) => command.visibility !== "agent-hidden").map(({ name }) => name).sort());
    await menuFits("chat command groups");
    await rowsBrief("chat command groups");
    await capture();
  });

  await scenario(`/resume opens Earlier sessions without a send at ${tag}`, `resume-${tag}.png`, async (capture) => {
    await clear();
    await box.fill("/res");
    await menu.locator(".menu-item").first().waitFor();
    await box.press("Enter");
    await page.locator(".session-modal").waitFor();
    assert.deepEqual(await submits(), []);
    await capture();
    await page.keyboard.press("Escape");
    await page.locator(".session-modal").waitFor({ state: "detached" });
    await send.click();
    await page.locator(".session-modal").waitFor();
    assert.deepEqual(await submits(), []);
    await page.keyboard.press("Escape");
  });

  await scenario(`hidden commands still send normally at ${tag}`, `hidden-${tag}.png`, async (capture) => {
    await clear();
    await box.fill("/heapdump");
    assert.equal(await menu.count(), 0);
    await send.click();
    await page.locator(".chat-bubble-body", { hasText: "/heapdump" }).first().waitFor();
    assert.equal(await chat.count(), 1);
    assert.deepEqual(await submits(), ["/heapdump"]);
    await capture();
  });

  // the demo answers a typed /config as terminal-required: its chip opens a peek, never the send itself
  await scenario(`Open Terminal on a terminal-required chip at ${tag}`, `terminal-${tag}.png`, async (capture) => {
    const peek = page.locator(".terminal-stack.is-chat.is-peek");
    const hint = page.locator(".terminal-banner-command");
    const open = page.locator('.chat-outcome[data-outcome-state="terminal-required"] .chat-outcome-action');
    await page.locator('.composer-status[data-status="done"], .composer-status[data-status="idle"]').waitFor();
    await box.fill("/config");
    await send.click();
    await open.waitFor();
    assert.equal(await peek.count(), 0, "sending opens no terminal over the chat");
    assert.deepEqual(await submits(), ["/heapdump", "/config"]);
    await open.click();
    await peek.waitFor();
    await hint.getByText("/config ran", { exact: true }).waitFor();
    await capture();
    await hint.getByRole("button", { name: "Back to Chat", exact: true }).click();
    await chat.waitFor();
    assert.equal(await hint.count(), 0, "the chat's return clears the head");
    await open.click();
    await hint.getByRole("button", { name: "Keep Terminal", exact: true }).click();
    await page.locator(".terminal-stack:not(.is-chat) .xterm-screen").waitFor();
    assert.equal(await hint.count(), 0, "the terminal lens has no peek head");
    assert.deepEqual(await submits(), ["/heapdump", "/config"]);
    await openLens(page, "chat");
    await chat.waitFor();
  });
};
