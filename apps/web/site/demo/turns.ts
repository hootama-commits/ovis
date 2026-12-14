/** The demo agents' turns: slash commands and their outcomes, agent screens, first messages, and replies. */
import type { CommandForm, CommandOutcome, ConversationTurn, PendingMessage, SlashCommand } from "../../../../packages/protocol/protocol.ts";
import { skillSyntax } from "../../../../packages/protocol/skill-syntax.ts";
import { scheduleChatTurnEnd } from "./chatTurnHold.ts";
import { screenAgent, screenCommand } from "./agentScreens.ts";
import commandsFixture from "./fixtures/commands.json";
import { STREAM_DEMO, agentOf, chats, keyOfPane, conversationChanged, sockets, replying, paneOf, setStatus, OUTCOME_PREVIEW_MS, demoAnswerText, DELTA_STREAM_AGENTS, CHAT_ANSWER_MS, conversationDelta, chunkStreamText, PROMPT_ANSWER_TURN_MS } from "./state.ts";
import type { DemoSocket } from "./socket.ts";

export let promptOpen = !STREAM_DEMO;

const CLAUDE_FORMS: Record<string, CommandForm[]> = {
  clear: [{ match: "bare", interaction: "none" }],
  compact: [{ match: "bare", interaction: "none" }, { match: "other", interaction: "none" }],
  init: [{ match: "bare", interaction: "none" }],
  login: [{ match: "bare", interaction: "dialog", dialog: "login" }],
  logout: [{ match: "bare", interaction: "none" }],
  memory: [{ match: "bare", interaction: "dialog", dialog: "memory" }],
  model: [{ match: "bare", interaction: "dialog", dialog: "model" }, { match: "other", interaction: "none" }],
  permissions: [{ match: "bare", interaction: "dialog", dialog: "permissions" }],
  "pr-comments": [{ match: "bare", interaction: "none" }, { match: "other", interaction: "none" }],
  review: [{ match: "bare", interaction: "none" }, { match: "other", interaction: "none" }],
  vim: [{ match: "bare", interaction: "none" }],
};
const DEMO_OMITTED_CLAUDE = new Set(["config", "cost", "doctor", "help", "release-notes", "status", "terminal-setup"]);
/** Claude's own menu hides these; they still run when typed, so the chat sends them as typed and never lists them. */
const CLAUDE_HIDDEN: SlashCommand[] = [
  { name: "agents", description: "Manage agent configurations", source: "builtin", visibility: "agent-hidden", forms: [{ match: "bare", interaction: "dialog", dialog: "agents" }] },
  { name: "heapdump", description: "Write a heap snapshot", source: "builtin", visibility: "agent-hidden", forms: [{ match: "bare", interaction: "none" }] },
];
/**
 * Claude builtins the recording predates: a side question (Chat asks it beside the conversation,
 * POST /api/pane/side-question), a context report the transcript keeps, /advisor with an argument,
 * and /resume (Chat opens the folder's earlier sessions for it, components/SessionHistory.tsx).
 */
const CLAUDE_LATER: SlashCommand[] = [
  { name: "btw", description: "Ask a side question without adding it to the conversation", source: "builtin" },
  { name: "resume", description: "Resume a conversation by ID or name", source: "builtin" },
  { name: "context", description: "Show how the context window is used", source: "builtin", forms: [{ match: "bare", interaction: "none" }] },
  { name: "advisor", description: "Choose the advisor model", source: "builtin", forms: [{ match: "other", interaction: "none" }] },
];

/**
 * The terminal screens the demo draws, by agent (apps/web/site/demo/agentScreens.ts): Claude's panels Chat leaves out of
 * its menu, and omp's /settings panel and /copy in an empty session (apps/host/skills/omp.ts). Another agent's
 * `/help` is a message.
 */
const DEMO_TERMINAL_PANELS: Readonly<Record<string, ReadonlySet<string>>> = {
  claude: DEMO_OMITTED_CLAUDE,
  omp: new Set(["settings", "copy"]),
};

export function paneCommandRows(paneId: string): SlashCommand[] {
  const rows = (commandsFixture as { commands: SlashCommand[] }).commands;
  if (agentOf(paneId) !== "claude") return rows;
  const described = rows.filter((row) => !DEMO_OMITTED_CLAUDE.has(row.name)).map((row) => {
    const forms = CLAUDE_FORMS[row.name];
    return { ...row, provenance: { transport: "static" as const, verified: false }, ...(forms ? { forms, id: row.name } : {}) };
  });
  return [...described, ...[...CLAUDE_LATER, ...CLAUDE_HIDDEN].map((row) => ({ ...row, provenance: { transport: "static" as const, verified: false }, id: row.name }))];
}

export const outcomesByPane = new Map<string, CommandOutcome[]>();
let nextOutcome = 1;
const settleAtTurnEnd = new Map<string, (() => void)[]>();

function recordOutcome(paneId: string, text: string, state: CommandOutcome["state"]): CommandOutcome {
  const at = now();
  const outcome: CommandOutcome = { id: `demo-outcome-${nextOutcome++}`, pane_id: paneId, text, state, evidence: [], created_at: at, updated_at: at };
  outcomesByPane.set(paneId, [...(outcomesByPane.get(paneId) ?? []), outcome].slice(-5));
  return outcome;
}

function settleOutcome(outcome: CommandOutcome, state: CommandOutcome["state"], evidence?: CommandOutcome["evidence"][number]["kind"]): void {
  outcome.state = state;
  outcome.updated_at = now();
  if (evidence !== undefined) outcome.evidence.push({ kind: evidence, at: outcome.updated_at });
}

function sentCommand(paneId: string, text: string): { name: string; form: CommandForm | null; listed: boolean } | null {
  const syntax = skillSyntax(agentOf(paneId));
  const [first = "", ...rest] = text.trim().split(/\s+/);
  const lead = /^([/$])([\w:-]+)$/.exec(first);
  let name = lead !== null && (lead[1] === "/" || syntax.skillTriggers.includes("$")) ? lead[2]! : null;
  if (name === null) {
    for (const trigger of syntax.inline) {
      const inline = new RegExp(`(?:^|\\s)\\${trigger}([\\w:-]+)`).exec(text);
      if (inline !== null) { name = inline[1]!; break; }
    }
  }
  if (name === null) return null;
  const row = paneCommandRows(paneId).find((candidate) => candidate.name === name);
  if (row === undefined) return lead !== null ? { name, form: null, listed: false } : null;
  const sub = lead !== null ? rest[0] : undefined;
  const form = row.forms?.find((candidate) => sub === undefined ? candidate.match === "bare" : typeof candidate.match === "object" && candidate.match.sub === sub)
    ?? row.forms?.find((candidate) => candidate.match === "other") ?? null;
  return { name, form, listed: true };
}

const HERMES_PRINTED: Record<string, string> = {
  status: ["Hermes CLI Status", "", "Session ID: 20261020_184853_b7a650", "Path: ~/.hermes", "Model: hermes-4-405b (nous)", "Approvals: smart",
    "Created: 2026-10-20 18:48", "Last Activity: 2026-10-20 18:48", "Tokens: 0", "Agent Running: No"].join("\n"),
};

function terminalPreview(paneId: string, text: string, name: string): string {
  return [`\u276f ${text}`, "", `${agentOf(paneId)} answered /${name} here, on its screen, and wrote nothing to its transcript.`, "The real app shows the pane's own lines; this is the demo's stand-in for them.", "", "\u276f "].join("\n");
}

export const now = () => new Date().toISOString();

/**
 * What Claude Code records when one of its panels closes (a `local_command` answer, which the chat
 * reads as a local-command notice), for the demo's terminal commands, as Claude Code 2.1.306 wrote
 * them. A command whose close leaves no record (`/doctor` here) is not listed: its terminal stays
 * until the reader leaves it.
 */
const CLAUDE_PANEL_CLOSED: Record<string, string> = {
  config: "Config dialog dismissed", status: "Settings dialog dismissed", cost: "Settings dialog dismissed", help: "Help dialog dismissed",
};
const openPanels = new Map<string, string>();

/** Escape typed into a Claude pane closes the panel a terminal command opened, and Claude records that it did. */
export function closeClaudePanel(paneId: string, text: string): void {
  const closed = openPanels.get(paneId);
  const chat = chats.get(keyOfPane.get(paneId) ?? "");
  if (closed === undefined || chat === undefined || text !== "\x1b") return;
  openPanels.delete(paneId);
  chat.turns.push({ role: "user", ts: now(), parts: [{ kind: "notice", text: closed, source: "local-command" }] });
  conversationChanged(paneId);
}

const agentScreens = new Map<string, { open: { name: string; text: string } | null; printed: string | null }>();
export const screenOf = (paneId: string) => agentScreens.get(paneId) ?? { open: null, printed: null };

export function drawAgentScreen(paneId: string): void {
  for (const socket of sockets) socket.drawScreen(paneId);
}

function openAgentScreen(paneId: string, text: string, name: string): void {
  const agent = screenAgent(agentOf(paneId));
  const effect = agent === null ? null : screenCommand(agent, name);
  if (effect === null) return;
  agentScreens.set(paneId, effect === "open" ? { open: { name, text }, printed: null } : { open: null, printed: "Nothing to copy yet." });
  drawAgentScreen(paneId);
}

export function closeAgentScreen(paneId: string, text: string): void {
  if (text !== "\x1b" || screenAgent(agentOf(paneId)) === null) return;
  const screen = screenOf(paneId);
  if (screen.open === null && screen.printed === null) return;
  agentScreens.set(paneId, { open: null, printed: null });
  drawAgentScreen(paneId);
}

/**
 * The first messages create requests queued for new panes' agents (`first_message`), by pane, as the
 * bridge keeps them: told to every socket attached to the pane, typed into the chat once when the
 * agent is first ready through the socket that asked (`first_message_connection`) while it is
 * attached, held once that socket closes first or when none was named, and discarded or sent now
 * through pending-action by any attached socket.
 */
export const firstMessages = new Map<string, PendingMessage>();
export const firstRequesters = new Map<string, string>();
let nextFirst = 1;
export const FIRST_MESSAGE_UNATTENDED = { code: "first_message_unattended", message: "The page that sent this first message is gone; send it now or discard it" };

export function queueFirstMessage(paneId: string, text: string, requester: unknown): PendingMessage {
  const asked = typeof requester === "string" && [...sockets].some((socket) => socket.connection === requester);
  const message: PendingMessage = { id: `demo-first-${nextFirst}`, request_id: -nextFirst, text, state: asked ? "queued" : "held",
    created_at: now(), ...(asked ? {} : { error: { ...FIRST_MESSAGE_UNATTENDED } }) };
  nextFirst += 1;
  firstMessages.set(paneId, message);
  if (asked) firstRequesters.set(paneId, requester as string); else firstRequesters.delete(paneId);
  publishFirstMessage(paneId);
  return message;
}

export function publishFirstMessage(paneId: string, removed?: { id: string; outcome: "sent" | "discarded" }[]): void {
  const message = firstMessages.get(paneId);
  for (const socket of sockets) if (socket.attachedTo(paneId)) socket.push({ type: "pending-messages", pane_id: paneId, messages: message ? [structuredClone(message)] : [], ...(removed ? { removed } : {}) });
}

/**
 * The pane's first message typed into its chat: on its own (`by` null) only while it waits and the socket that
 * asked is attached; on a socket's Send now (`by`) when that socket is attached.
 */
export function deliverFirstMessage(paneId: string, by: DemoSocket | null = null): boolean {
  const message = firstMessages.get(paneId);
  if (!message) return false;
  if (by === null ? message.state !== "queued" || ![...sockets].some((socket) => socket.connection === firstRequesters.get(paneId) && socket.attachedTo(paneId))
    : !by.attachedTo(paneId)) return false;
  firstMessages.delete(paneId);
  firstRequesters.delete(paneId);
  submitToChat(paneId, message.text);
  publishFirstMessage(paneId, [{ id: message.id, outcome: "sent" }]);
  return true;
}

export function finishDemoTurn(paneId: string, status: "idle" | "done" = "done"): void {
  replying.delete(paneId);
  if (!paneOf(paneId)) return;
  setStatus(paneId, status);
  if (deliverFirstMessage(paneId)) return;
  for (const socket of [...sockets].sort((a, b) => a.pendingOrder(paneId) - b.pendingOrder(paneId))) {
    if (socket.drainPending(paneId)) break;
  }
}

export function submitToChat(paneId: string, text: string): void {
  const key = keyOfPane.get(paneId);
  const chat = key ? chats.get(key) : undefined;
  if (!chat) return;
  const command = sentCommand(paneId, text);
  const printed = agentOf(paneId) === "hermes" && command !== null ? HERMES_PRINTED[command.name] : undefined;
  if (printed !== undefined) {
    // Hermes prints /status on its screen and keeps no turn for it: the bridge's result reader shows what it printed
    const outcome = recordOutcome(paneId, text, "accepted");
    setTimeout(() => { outcome.result_text = printed; settleOutcome(outcome, "result-observed", "recognized-result"); }, OUTCOME_PREVIEW_MS);
    return;
  }
  if (command !== null && DEMO_TERMINAL_PANELS[agentOf(paneId)]?.has(command.name)) {
    const outcome = recordOutcome(paneId, text, "terminal-required");
    const closes = agentOf(paneId) === "claude" ? CLAUDE_PANEL_CLOSED[command.name] : undefined;
    if (closes !== undefined) openPanels.set(paneId, closes); else openPanels.delete(paneId);
    openAgentScreen(paneId, text, command.name);
    setTimeout(() => { outcome.preview = terminalPreview(paneId, text, command.name); outcome.updated_at = now(); }, OUTCOME_PREVIEW_MS);
    return;
  }
  if (command !== null) {
    const outcome = recordOutcome(paneId, text, command.form?.interaction === "dialog" ? "interaction-required" : "accepted");
    settleAtTurnEnd.set(paneId, [...(settleAtTurnEnd.get(paneId) ?? []), () => {
      if (!command.listed) settleOutcome(outcome, "unknown");
      else settleOutcome(outcome, "result-observed", command.form?.interaction === "dialog" ? "dialog" : "transcript");
    }]);
  }
  chat.turns.push({ role: "user", ts: now(), parts: [{ kind: "text", text }] });
  conversationChanged(paneId);
  const agent = agentOf(paneId);
  if (replying.has(paneId)) return;
  replying.add(paneId);
  setStatus(paneId, "working");
  const answerText = demoAnswerText(agent, text);
  const streamsViaDelta = DELTA_STREAM_AGENTS.has(agent);
  const thoughtText = STREAM_DEMO && streamsViaDelta
    ? "Checking the request and working through the details before writing the reply…"
    : null;
  const finishDelay = STREAM_DEMO ? (streamsViaDelta ? 7200 : 800) : CHAT_ANSWER_MS;
  if (streamsViaDelta) {
    conversationDelta(paneId, { reset: true });
    if (thoughtText !== null) {
      const thoughtChunks = chunkStreamText(thoughtText, 10);
      thoughtChunks.forEach((delta, index) => {
        setTimeout(() => {
          if (!replying.has(paneId)) return;
          conversationDelta(paneId, { kind: "thinking", delta });
        }, 120 + index * 55);
      });
    }
    const chunks = chunkStreamText(answerText, STREAM_DEMO ? 105 : 18);
    const startDelay = STREAM_DEMO ? 740 : 260;
    const spanMs = Math.max(400, finishDelay - startDelay - 220);
    const stepMs = Math.max(35, Math.floor(spanMs / Math.max(1, chunks.length)));
    chunks.forEach((delta, index) => {
      setTimeout(() => {
        if (!replying.has(paneId)) return;
        conversationDelta(paneId, { kind: "text", delta });
      }, startDelay + index * stepMs);
    });
  }
  scheduleChatTurnEnd(() => {
    if (streamsViaDelta) conversationDelta(paneId, { reset: true, final: true });
    const parts: ConversationTurn["parts"] = thoughtText !== null
      ? [{ kind: "thinking", text: thoughtText }, { kind: "text", phase: "final_answer", text: answerText }]
      : [{ kind: "text", phase: "final_answer", text: answerText }];
    chat.turns.push({ role: "assistant", ts: now(), end_ts: now(), parts });
    conversationChanged(paneId);
    for (const settle of settleAtTurnEnd.get(paneId) ?? []) settle();
    settleAtTurnEnd.delete(paneId);
    finishDemoTurn(paneId);
  }, finishDelay);
}

export function answerPrompt(paneId: string, optionIndex: number | undefined): void {
  promptOpen = false;
  replying.add(paneId);
  setStatus(paneId, "working");
  const chat = chats.get("web");
  const declined = optionIndex === 2;
  setTimeout(() => {
    chat?.turns.push({
      role: "assistant", ts: now(), end_ts: now(),
      parts: declined
        ? [{ kind: "text", phase: "final_answer", text: "Understood, I won't push. The changes stay on `feat/export-guard` locally; tell me what to do differently." }]
        // Codex: its own call id, and no state once its output is recorded (it records no outcome)
        : [{ kind: "tool", name: "exec", summary: "git push origin feat/export-guard", input: JSON.stringify({ cmd: "git push origin feat/export-guard" }, null, 2), output: "To github.com:acme/checkout-api.git\n * [new branch]      feat/export-guard -> feat/export-guard", call_id: "call_demo_web_push" },
          { kind: "text", phase: "final_answer", text: "Pushed `feat/export-guard`. The export button is guarded and the branch is ready for a pull request." }],
    });
    if (chat) conversationChanged(paneId);
    finishDemoTurn(paneId);
  }, PROMPT_ANSWER_TURN_MS);
}
