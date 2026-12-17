import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_ASK_BRIDGE_DIRECTORY, PI_ASK_EVENTS } from "../../../packages/protocol/pi-ask-bridge.ts";
import type { HerdrPane, ServerMessage, SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { answerPiAskUser, bindPiAsk, piAskUserPrompt } from "../agents/pi/pi-ask-bridge.ts";
import * as pi from "../agents/pi/pi.ts";
import * as claude from "../agents/claude/claude-sessions.ts";
import { forgetAbsentClaudePanes, selectedClaudePane } from "../agents/claude/claude-selection.ts";
import * as agy from "../panes/agy-selection.ts";
import { readOmoSnapshot } from "../agents/gjc/gjc-status.ts";
import * as receipts from "../agents/pi/pi-delivery.ts";
import { piHandoff } from "./pi-handoff.fake.ts";
import * as client from "../herdr/client.ts";
import { createPiAskBridge } from "../integrations/pi-ask.ts";
import { ConversationUnavailable, paneConversation, toolOutput } from "../panes/conversation.ts";
import { readKnownPrompt } from "../panes/prompt-read.ts";
import * as live from "../dialogs/live.ts";
import questionnaire from "../fixtures/pi-questionnaire.json";
import { conversationImage } from "../panes/transcript-images.ts";
import * as birth from "../platform/process-start.ts";
import { connectionData, type Client } from "./connections.ts";
import { createPendingDelivery, FIRST_MESSAGE_OWNER } from "./pending.ts";
import { createSubmitText } from "./composer.ts";
import { SessionManager } from "./session-manager.ts";
import * as piTargets from "./pi-target.ts";
import { confirmedTargets } from "./session-targets.ts";
import { forgetReports } from "../herdr/report-clock.ts";
import { submitNotTyped } from "../../../packages/protocol/submit-outcome.ts";

const unix = it.skipIf(process.platform === "win32");
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  mock.restore();
  for (const finish of cleanup.splice(0)) await finish();
});
const line = (entry: unknown) => JSON.stringify(entry) + "\n";
const message = (id: string, parentId: string | null, role: string) =>
  ({ type: "message", id, parentId, message: { role, content: [{ type: "text", text: id }] } });

/** herdr's snapshot answer as the delivery's status hub reads it: what it shows is told as herdr answers (readOmoSnapshot). */
const answered = (snapshot: () => Promise<SessionSnapshot>): Promise<SessionSnapshot> =>
  readOmoSnapshot(snapshot, { refresh: async () => {}, apply: (shot: SessionSnapshot) => shot } as never);

/** `linked`: Pi's agent directory is reached through a symlink, as with a linked ~/.pi or a macOS temp folder. */
async function fixture(legacy = false, linked = false) {
  // herdr shows no pane p yet: the pane each test makes is a new one, as a pane herdr gives that ID again is
  await answered(async () => ({ panes: [] }) as unknown as SessionSnapshot);
  const real = mkdtempSync(join(tmpdir(), "pb-"));
  const root = linked ? `${real}-alias` : real;
  if (linked) symlinkSync(real, root);
  mkdirSync(join(root, "sessions"));
  const path = join(root, "sessions", "test.jsonl");
  const bus = new EventEmitter();
  const bridge = createPiAskBridge({
    socketPath: join(root, PI_ASK_BRIDGE_DIRECTORY, "41001.sock"), pid: 41001,
    events: {
      on(key, cb) { bus.on(key, cb); return () => bus.off(key, cb); },
      emit(key, data) { bus.emit(key, data); },
    },
  });
  cleanup.push(async () => { await bridge.stop(); rmSync(root, { recursive: true, force: true }); rmSync(real, { recursive: true, force: true }); });
  const prompt = message("prompt", null, "user");
  const a = message("A", "prompt", "assistant"), b = message("B", "prompt", "assistant");
  writeFileSync(path, [{ type: "session", version: 3, id: "header" }, prompt, a, b].map(line).join(""));
  let branch: Array<{ id: string }> = [];
  let missing = false;
  const select = async (...entries: Array<{ id: string }>) => {
    branch = entries.length ? [prompt, ...entries] : [];
    await bridge.start({ hasUI: true, sessionManager: { getSessionFile: () => path, getBranch: () => {
      if (missing) throw new Error("branch unavailable");
      return branch;
    } } });
  };
  let stopLegacy: (() => Promise<void>) | undefined;
  if (legacy) {
    mkdirSync(join(root, PI_ASK_BRIDGE_DIRECTORY), { mode: 0o700, recursive: true });
    const server = Bun.serve({ unix: join(root, PI_ASK_BRIDGE_DIRECTORY, "41001.sock"),
      fetch: () => Response.json({ version: 1, pid: 41001, sessionFile: path, flows: [], openCalls: [] }) });
    stopLegacy = () => server.stop(true);
    cleanup.unshift(stopLegacy);
  } else await select(a);
  const processes = [{ pid: 41001, name: "pi", argv: ["pi"] }];
  const pane: HerdrPane = {
    pane_id: "p", terminal_id: "p", tab_id: "t", workspace_id: "w", focused: true, revision: 1,
    agent: "pi", cwd: root, agent_status: "working", agent_session: { agent: "pi", source: "herdr:pi", kind: "path", value: path },
  };
  // each answer brings its own report object, as herdr's does
  const snapshot = async () => ({ panes: [{ ...pane, agent_session: pane.agent_session && { ...pane.agent_session } }], agents: [{ ...pane }] }) as unknown as SessionSnapshot;
  spyOn(client, "sessionSnapshot").mockImplementation(snapshot);
  spyOn(birth, "processStartedAtAsync").mockResolvedValue(1000);
  spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000, foreground_processes: processes });
  spyOn(client, "paneGet").mockImplementation(async () => { await f.reportRead("pane"); return f.lastRead(); });
  const resolve = pi.piTranscriptPath;
  let lookups = 0, beside = false;
  // the submission lookup's last round has asked herdr again (lookup 1's agentAfter)
  const roundAsked = Promise.withResolvers<void>();
  const f = { a, b, path, bus, select, pane, leaf: () => branch.at(-1)?.id,
    // the pane snapshots the delivery reads; after besideRound() they answer only once the submission lookup's round has
    // asked, so that lookup runs beside the admission snapshot and neither of their reads is ordered after the other
    snapshot: (): Promise<SessionSnapshot> => beside ? roundAsked.promise.then(snapshot) : snapshot(),
    besideRound: () => { beside = true; },
    missing: (value = true) => { missing = value; },
    add: (entry: { id: string }) => branch.push(entry), checked: false,
    // herdr's agent.get for the numbered lookup omits its session report while every other read keeps it
    reportless: (_lookup: number) => false, lookups: () => lookups,
    // the agent record the numbered lookup starts from (null: agent.get failed)
    agentAt: (call: number): HerdrPane | null => f.reportless(call) ? { ...pane, agent_session: null } : { ...pane },
    // herdr's pane as a later read of its report shows it (the numbered lookup's last agent read; pane.get with none)
    lastRead: (_lookup?: number): HerdrPane => ({ ...pane }),
    // each herdr record the numbered lookup hands over, as it hands it over
    told: (_lookup: number, _agent: HerdrPane) => {},
    // runs during every read of herdr's report (a lookup's first, its last before the branch proof, pane.get), and after each lookup
    reportRead: async (_phase: "start" | "again" | "pane") => {}, looked: (_lookup: number) => {}, wrote: (_write: string) => {},
    // runs as the numbered lookup reads the processes in front again
    after: async (_lookup: number) => {},
    // the processes in front as a lookup's foreground check reads them
    front: processes as readonly { pid: number; name: string; argv: string[] }[] };
  const lookupStarted = Promise.withResolvers<void>();
  const lookup = spyOn(pi, "piTranscriptPath").mockImplementation(async (id, dir, opts) => {
    lookupStarted.resolve();
    const call = ++lookups;
    await f.reportRead("start");
    const found = await resolve(id, dir, {
      ...opts, agent: f.agentAt(call), processes, environOf: () => [`PI_CODING_AGENT_DIR=${root}`],
      onAgent: agent => { opts?.onAgent?.(agent); f.told(call, agent as HerdrPane); },
      processesAfter: async () => { await f.after(call); return f.front; },
      agentAfter: async () => {
        if (call === 1) roundAsked.resolve();
        await f.reportRead("again");
        const now = f.lastRead(call);
        return f.reportless(call) ? { ...now, agent_session: null } : now;
      },
    } as Parameters<typeof resolve>[2]);
    f.looked(call);
    if (opts?.confirmExtensionSession && pane.agent_status === "idle") f.checked = true;
    return found;
  });
  return Object.assign(f, { lookup, lookupStarted: lookupStarted.promise, stopLegacy });
}

/** `told`: `clientSnapshot` already goes through herdr's answer itself (readOmoSnapshot); otherwise the writer's reads do. */
function writer(writes: string[], clientSnapshot: () => Promise<SessionSnapshot>, submitText?: ReturnType<typeof createSubmitText>, told = false) {
  // Hold the synthetic Agy owner steady so only Pi evidence can veto the test writer.
  spyOn(agy, "agySelection").mockResolvedValue("owner");
  spyOn(client, "paneRead").mockResolvedValue({ text: "" } as Awaited<ReturnType<typeof client.paneRead>>);
  const frames: ServerMessage[] = [];
  const owner = {
    data: connectionData({ deviceId: undefined, readOnly: false }), getBufferedAmount: () => 0,
    send(value: string) { frames.push(JSON.parse(value)); return 1; },
  } as unknown as Client;
  owner.data.attached.set("p", { keepSize: false });
  const facts = { attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true,
    claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 120 };
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(_pane: string, task: () => T | Promise<T>) => {
    const run = tail.catch(() => {}).then(task);
    tail = run;
    return run;
  };
  const clients = new Set([owner]);
  const delivery = createPendingDelivery({
    options: { submitDelayMs: 0 }, clients, attachments: new Map(),
    sight: (() => ({ facts: () => facts, write: () => {} })) as unknown as Parameters<typeof createPendingDelivery>[0]["sight"],
    // the test's snapshot stands for herdr's answer, read as the status hub reads it
    serialize, lastTyped: new Map(), submitText: submitText ?? (async () => { writes.push("unpinned composer"); }), authorizeSocket: () => {},
    clientSnapshot: told ? clientSnapshot : () => answered(clientSnapshot),
    omo: { sessionOf: () => null }, SUBMIT_DEADLINE_MS: 45000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
  });
  // another page of the same browser: it claims the receipts its resume ID names
  const page = (receiptResumeId: string) => {
    const next = { ...owner, data: connectionData({ deviceId: undefined, readOnly: false }) } as unknown as Client;
    next.data.attached.set("p", { keepSize: false, receiptResumeId });
    clients.add(next);
    return next;
  };
  return { delivery, owner, frames, serialize, clients, page, block: (gate: Promise<void>) => { tail = gate; } };
}

unix("queues inside Pi with Alt+Enter on a pinned working branch", async () => {
  const f = await fixture();
  const writes: string[] = [];
  const { delivery, owner } = writer(writes, f.snapshot);
  const line = "─".repeat(60);
  spyOn(client, "paneRead").mockResolvedValue({ text: `── ⠙ Working ${line}\n\n${line}\n/tmp\n1.0% / 128k` } as Awaited<ReturnType<typeof client.paneRead>>);
  spyOn(client, "paneSendText").mockImplementation(async (_id, text) => { writes.push(text); });
  spyOn(client, "paneSendKeys").mockImplementation(async (_id, keys) => { writes.push(...keys); });
  await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "later", payload: "later",
    delivery: "queue", queue_agent: "pi", agent_only: true });
  expect(writes).toEqual(["\u001b[200~later\u001b[201~", "alt+enter"]);
});

const routes = ["immediate", "queue", "working", "steer"] as const;
unix.each(routes.flatMap(route => ["stable", "switch", "ABA"].map(change => [route, change] as const)))(
  "Pi %s pins the branch before a slow roster and lane (%s)", async (route, change) => {
    const f = await fixture();
    f.pane.agent_status = route === "working" ? "working" : "idle";
    const writes: string[] = [];
    const roster = Promise.withResolvers<void>(), lane = Promise.withResolvers<void>();
    let seeding = route === "steer";
    const { delivery, owner, serialize, block } = writer(writes, async () => {
      if (!seeding) await roster.promise;
      return f.snapshot();
    });
    cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push((enter ? "Enter:" : "paste:") + f.leaf()) }));
    const submit = (how: "hold" | "queue" | "immediate") => delivery.pendingFrames.submit(owner, {
      type: "submit", id: 1, pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP", delivery: how,
    });
    let id = "";
    if (seeding) {
      // Send now is the first chance to choose a branch for a held, unpinned message.
      await f.select();
      await submit("hold");
      const held = delivery.pending.list(owner, "p")[0]!;
      expect(held.state).toBe("held");
      id = held.id;
      await f.select(f.a);
      f.lookup.mockClear();
      seeding = false;
    }
    block(lane.promise);
    const sending = route === "steer"
      ? delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: id, action: "steer" })
      : submit(route === "immediate" ? "immediate" : "queue");
    const early = await f.lookup.mock.results[0]?.value;
    if (change !== "stable") await f.select(f.b);
    if (change === "ABA") await f.select(f.a);
    roster.resolve();
    lane.resolve();
    await sending;
    if (route === "working") expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
    f.pane.agent_status = "idle";
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    expect(writes).toEqual(change === "stable" ? ["paste:A", "Enter:A"] : []);
    if (change !== "stable") expect(early).toMatchObject({ selection: { leaf: "A" } });
  },
);

unix.each(["immediate", "queue"] as const)("never sends an unpinned %s to a Pi hidden by the roster", async route => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames } = writer(writes, async () => {
    const snapshot = await f.snapshot();
    return { ...snapshot, panes: [{ ...f.pane, agent: route === "queue" ? "agy" : null, agent_session: null }] };
  });
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(enter ? "Enter" : "paste") }));
  await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP", delivery: route });
  expect(writes).toEqual([]);
  expect(frames.find(frame => frame.type === "submit-result")).toMatchObject({ ok: false, code: "pending_target_changed" });
});

unix.each(["missing", "changed"] as const)("holds an immediate Pi send when its writer is %s", async state => {
  const f = await fixture();
  const writes: string[] = [];
  const lane = Promise.withResolvers<void>();
  const { delivery, owner, frames, block } = writer(writes, async () => ({
    ...await f.snapshot(), panes: [{ ...f.pane, agent: state === "missing" ? null : "codex", agent_session: null }],
  }));
  block(lane.promise);
  if (state === "missing") f.lookup.mockResolvedValue(null);
  const sending = delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x" });
  const seen = await f.lookup.mock.results[0]?.value;
  if (state === "changed") expect(seen).toMatchObject({ selection: { leaf: "A" } });
  spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000,
    foreground_processes: state === "missing" ? [] : [{ pid: 41002, name: "codex", argv: ["codex"] }] });
  lane.resolve();
  await sending;
  expect(writes).toEqual([]);
  expect(frames.find(frame => frame.type === "submit-result")).toMatchObject({ ok: false, code: "pending_target_changed" });
});

unix.each((["immediate", "queue"] as const).flatMap(route => ["empty", "node", "replacement"].map(front => [route, front] as const)))(
  "holds the %s send for a stale label during late Pi discovery (%s)", async (route, front) => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const lane = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    f.after = async () => { opened.resolve(); await release.promise; };
    const { delivery, owner, block, frames } = writer(writes, async () => ({
      ...await f.snapshot(), panes: [{ ...f.pane, agent: "agy", agent_session: null }],
    }));
    spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000, foreground_processes:
      front === "empty" ? [] : front === "node" ? [{ pid: 41001, name: "node", argv: ["node"] }] : [{ pid: 41002, name: "agy", argv: ["agy"] }] });
    cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(enter ? "Enter" : "paste") }));
    block(lane.promise);
    const sending = delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x", delivery: route });
    await f.select(f.b);
    await opened.promise;
    lane.resolve();
    // Hold the extension's last foreground check until the competing writer has tried to proceed.
    await Promise.race([sending, Bun.sleep(200)]);
    const early = [...writes];
    release.resolve();
    await sending;
    expect(early).toEqual([]);
    expect(writes).toEqual([]);
    expect(frames.find(frame => frame.type === "submit-result")).toMatchObject({ ok: false, code: "pending_target_changed" });
  },
);

unix("retains the first Pi message when the roster has not yet named the launched process", async () => {
  const f = await fixture();
  const writes: string[] = [];
  const { delivery, owner, serialize } = writer(writes, async () => ({
    ...await f.snapshot(), panes: [{ ...f.pane, agent: null, agent_session: null }],
  }));
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(enter ? "Enter" : "paste") }));
  const first = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  await serialize("p", () => {});
  expect(first).toMatchObject({ text: "FIRST", state: "held" });
  expect(writes).toEqual([]);
});

unix.each(["learning", "binding"])("holds a first message when Pi replaces the launched program during %s", async step => {
  const f = await fixture();
  f.lookup.mockResolvedValue(null);
  const writes: string[] = [];
  let snapshots = 0;
  const { delivery, owner, serialize } = writer(writes, async () => {
    snapshots++;
    return { ...await f.snapshot(), panes: [{ ...f.pane, agent: "gjc", agent_session: null }] };
  });
  spyOn(client, "paneProcessInfo").mockImplementation(async () => {
    // The roster still names the launch. Pi takes over on the first or second lookup after enqueue.
    const name = snapshots >= (step === "learning" ? 2 : 3) ? "pi" : "gjc";
    return { pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name, argv: [name] }] };
  });
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(enter ? "Enter" : "paste") }));
  delivery.pending.status("p", "idle");
  const first = await delivery.queueFirstMessage("p", "FIRST", "gjc", owner.data.connectionId, 41001);
  expect(first.state).toBe("queued");
  await serialize("p", () => {});
  expect(delivery.pending.list(FIRST_MESSAGE_OWNER, "p")[0]).toMatchObject({
    id: first.id, state: "held", error: { code: "pending_target_changed" },
  });
  expect(writes).toEqual([]);
});

unix.each(["omp", "codex", "agy"])("a confirmed %s writer does not wait for the Pi extension", async agent => {
  const f = await fixture();
  const gate = Promise.withResolvers<null>();
  f.lookup.mockReturnValue(gate.promise);
  const writes: string[] = [];
  const { delivery, owner } = writer(writes, async () => ({
    ...await f.snapshot(), panes: [{ ...f.pane, agent, agent_session: null }],
  }));
  spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000,
    foreground_processes: [{ pid: 41002, name: agent, argv: [agent] }] });
  try {
    await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x" });
    expect(writes).toEqual(["unpinned composer"]);
    expect(f.lookup).toHaveBeenCalledTimes(1);
  } finally { gate.resolve(null); }
});

for (const route of ["immediate", "queue"] as const) {
  unix.each(["stable", "paste", "Enter"] as const)(route + " rechecks the foreground after Claude's last dialog read at %s", async step => {
    const f = await fixture();
    const discovery = Promise.withResolvers<null>();
    f.lookup.mockReturnValue(discovery.promise);
    const writes: string[] = [];
    let program = "claude", attached = "";
    const session = crypto.randomUUID();
    spyOn(claude, "claudeForegroundSession").mockResolvedValue(session);
    spyOn(client, "paneProcessInfo").mockImplementation(async () => ({
      pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: program === "claude" ? 41002 : 41001, name: program, argv: [program] }],
    }));
    const selected = await selectedClaudePane({ ...f.pane, agent: "claude", agent_status: "idle", agent_session: null });
    spyOn(client, "paneGet").mockResolvedValue(selected);
    spyOn(client, "paneScrollInfo").mockResolvedValue(null);
    const submit = createSubmitText({ options: { submitDelayMs: 0 }, attachments: new Map(), lastTyped: new Map(),
      terminalAttach: async () => true, SUBMIT_DEADLINE_MS: 45000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
      DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 1 });
    const { delivery, owner, block } = writer(writes, async () => ({ ...await f.snapshot(), panes: [selected] }), submit);
    const lane = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    block(lane.promise);
    spyOn(client, "paneRead").mockImplementation(async () => {
      if (attached === step) { reading.resolve(); await resume.promise; }
      return { text: "" } as Awaited<ReturnType<typeof client.paneRead>>;
    });
    cleanup.push(piHandoff(f.path, {
      async attach() { attached = writes.length ? "Enter" : "paste"; },
      write(enter) { writes.push((enter ? "Enter:" : "paste:") + program); attached = ""; },
    }));
    try {
      const sending = delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x", delivery: route });
      await f.select(f.b);
      lane.resolve();
      if (step !== "stable") {
        await reading.promise;
        program = "pi";
        resume.resolve();
      }
      await sending;
      expect(writes).toEqual(step === "stable" ? ["paste:claude", "Enter:claude"] : step === "paste" ? [] : ["paste:claude"]);
    } finally {
      discovery.resolve(null);
      resume.resolve();
      forgetAbsentClaudePanes([]);
    }
  });
}

unix.each(["prompt", "node", "pi", "fallback paste", "fallback Enter", "late evidence", "settled lookup", "resend", "stable prompt", "stable fallback", "agy refusal"] as const)(
  "checks the immediate writer at %s while Pi discovery is pending", async change => {
    const f = await fixture();
    const discovery = Promise.withResolvers<null>();
    let observed: (() => void) | undefined;
    f.lookup.mockImplementation(async (_id, _dir, options) => {
      observed = options?.onForegroundPi;
      return discovery.promise;
    });
    // Agy refuses fallback outright. Exercise the generic paste and Enter on a writer that uses them.
    const agent = ["prompt", "stable prompt", "agy refusal", "node", "pi"].includes(change) ? "agy" : "gjc";
    let name: string = agent;
    const pane = { ...f.pane, agent, agent_session: null, agent_status: "idle" as const };
    const writes: string[] = [];
    const submit = createSubmitText({ options: { submitDelayMs: 0 }, attachments: new Map(), lastTyped: new Map(),
      terminalAttach: async () => true, SUBMIT_DEADLINE_MS: 45000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
      DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 1 });
    const { delivery, owner, frames } = writer(writes, async () => ({ ...await f.snapshot(), panes: [pane] }), submit);
    spyOn(client, "paneProcessInfo").mockImplementation(async () => ({
      pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name, argv: [name] }],
    }));
    spyOn(client, "paneGet").mockImplementation(async () => {
      if (change === "node" || change === "pi") name = change;
      return pane;
    });
    spyOn(client, "agentPrompt").mockImplementation(async (_id, _text, _socket, guard, _hand, confirm) => {
      if (change === "prompt") name = "node";
      if ((confirm && !await confirm()) || (guard && !guard())) throw new client.HerdrError("cancelled", "writer changed");
      if (change === "prompt" || change === "stable prompt") writes.push("prompt");
      else throw new client.HerdrError("agent_not_ready", "no longer ready", true);
    });
    cleanup.push(piHandoff(f.path, {
      async attach() {
        if (change === "resend" || change === (writes.length ? "fallback Enter" : "fallback paste")) name = "node";
      },
      write: enter => {
        writes.push(enter ? "Enter" : "paste");
        if (!enter && change === "late evidence") observed!();
        if (!enter && change === "settled lookup") { name = "node"; discovery.resolve(null); }
      },
    }));
    try {
      await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x",
        ...(change === "resend" ? { resend_id: "saved-copy" } : {}) });
      const reply = frames.find(frame => frame.type === "submit-result");
      const partial = change === "fallback Enter" || change === "late evidence" || change === "settled lookup";
      const expected = change === "stable prompt" ? ["prompt"] : change === "stable fallback" ? ["paste", "Enter"] : partial ? ["paste"] : [];
      expect(writes).toEqual(expected);
      expect(reply).toMatchObject(change.startsWith("stable") ? { ok: true }
        : { ok: false, code: partial ? "submit_partial" : change === "agy refusal" ? "agent_not_ready" : "pending_target_changed" });
    } finally { discovery.resolve(null); }
  },
);

unix.each(["before", "after"] as const)("retries a held copy only if Pi appeared before any paste (switch %s paste)", async when => {
  const f = await fixture();
  const discovery = Promise.withResolvers<null>();
  let observed: (() => void) | undefined;
  f.lookup.mockImplementation(async (_id, _dir, options) => {
    observed = options?.onForegroundPi;
    return discovery.promise;
  });
  const pane = { ...f.pane, agent: "gjc", agent_session: null, agent_status: "idle" as const };
  const writes: string[] = [];
  const submit = createSubmitText({ options: { submitDelayMs: 0 }, attachments: new Map(), lastTyped: new Map(),
    terminalAttach: async () => true, SUBMIT_DEADLINE_MS: 45000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
    DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 1 });
  const { delivery, owner, frames } = writer(writes, async () => ({ ...await f.snapshot(), panes: [pane] }), submit);
  spyOn(client, "paneProcessInfo").mockResolvedValue({
    pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name: "gjc", argv: ["gjc"] }],
  });
  spyOn(client, "paneGet").mockResolvedValue(pane);
  spyOn(client, "agentPrompt").mockImplementation(async (_id, _text, _socket, guard, _hand, confirm) => {
    if ((confirm && !await confirm()) || (guard && !guard())) throw new client.HerdrError("cancelled", "writer changed");
    throw new client.HerdrError("agent_not_ready", "no longer ready", true);
  });
  let retry = false;
  cleanup.push(piHandoff(f.path, {
    async attach() { if (!retry && when === "before") observed!(); },
    write: enter => {
      writes.push(enter ? "Enter" : "paste");
      if (!retry && !enter && when === "after") observed!();
    },
  }));
  try {
    const msg = { type: "submit", pane_id: "p", text: "x", payload: "x" } as const;
    await delivery.pendingFrames.submit(owner, { ...msg, id: 1, delivery: "hold" });
    const item = delivery.pending.list(owner, "p")[0]!;
    expect(item.state).toBe("held");
    await delivery.pendingFrames.submit(owner, { ...msg, id: 2, resend_id: item.id });
    const pasted = when === "after";
    expect(writes).toEqual(pasted ? ["paste"] : []);
    expect(delivery.pending.list(owner, "p")[0]?.state).toBe(pasted ? "uncertain" : "held");
    expect(frames.find(frame => frame.type === "submit-result" && frame.id === 2)).toMatchObject({
      ok: false, code: pasted ? "submit_partial" : "pending_target_changed",
    });

    // A new generation bypasses the cached reply for the first attempt.
    retry = true;
    await delivery.pendingFrames.submit(owner, { ...msg, id: 3, resend_id: item.id, resend_generation: 1 });
    expect(frames.find(frame => frame.type === "submit-result" && frame.id === 3)).toMatchObject(
      pasted ? { ok: false, code: "pending_uncertain" } : { ok: true },
    );
    expect(writes).toEqual(pasted ? ["paste"] : ["paste", "Enter"]);
  } finally { discovery.resolve(null); }
});

unix.each(["first", "steer", "ready queue"] as const)("checks the %s writer at attach while Pi discovery is pending", async route => {
  const f = await fixture();
  const discovery = Promise.withResolvers<null>();
  f.lookup.mockReturnValue(discovery.promise);
  let name = "agy";
  const writes: string[] = [];
  f.pane.agent_status = "idle";
  const { delivery, owner, serialize } = writer(writes, async () => ({
    ...await f.snapshot(), panes: [{ ...f.pane, agent: "agy", agent_session: null }],
  }));
  spyOn(client, "paneProcessInfo").mockImplementation(async () => ({
    pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name, argv: [name] }],
  }));
  cleanup.push(piHandoff(f.path, { attach: async () => { name = "node"; }, write: enter => writes.push(enter ? "Enter" : "paste") }));
  try {
    if (route === "first") {
      await delivery.queueFirstMessage("p", "FIRST", "agy", owner.data.connectionId, 41001);
      delivery.pending.status("p", "idle");
      delivery.drainPending("p");
    } else {
      await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x", delivery: route === "steer" ? "hold" : "queue" });
      if (route === "steer") {
        const item = delivery.pending.list(owner, "p")[0]!;
        await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: item.id, action: "steer" });
      }
    }
    await serialize("p", () => {});
    await serialize("p", () => {});
    expect(name).toBe("node");
    expect(writes).toEqual([]);
  } finally { discovery.resolve(null); }
});

unix.each(["drain", "paste", "Enter", "stable"])("rechecks the non-Pi foreground while discovery is pending at %s", async change => {
  const f = await fixture();
  const discovery = Promise.withResolvers<null>();
  f.lookup.mockReturnValue(discovery.promise);
  // The same PID and birth remain in front. Only the executable changes.
  let name = "agy";
  spyOn(client, "paneProcessInfo").mockImplementation(async () => ({
    pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name, argv: [name] }],
  }));
  const writes: string[] = [];
  const { delivery, owner, serialize } = writer(writes, async () => ({
    ...await f.snapshot(), panes: [{ ...f.pane, agent: "agy", agent_session: null }],
  }));
  cleanup.push(piHandoff(f.path, {
    async attach() {
      if (change === (writes.length ? "Enter" : "paste")) name = "node";
    },
    write: enter => writes.push(enter ? "Enter" : "paste"),
  }));
  try {
    await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x", delivery: "queue" });
    expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
    if (change === "drain") name = "node";
    await f.select(f.b);
    f.pane.agent_status = "idle";
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    expect(writes).toEqual(change === "stable" ? ["paste", "Enter"] : change === "Enter" ? ["paste"] : []);
    expect(delivery.pending.list(owner, "p")[0]?.state).toBe(change === "stable" ? undefined : change === "Enter" ? "uncertain" : "held");
  } finally { discovery.resolve(null); }
});

unix("holds a replacement writer when Pi appears after enqueue and branch discovery is still pending", async () => {
  const f = await fixture();
  const writes: string[] = [];
  const pending = Promise.withResolvers<null>();
  const foreground = Promise.withResolvers<() => void>();
  f.lookup.mockImplementation(async (_id, _dir, options) => {
    if (options?.onForegroundPi) foreground.resolve(options.onForegroundPi);
    return pending.promise;
  });
  spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000,
    foreground_processes: [{ pid: 41002, name: "agy", argv: ["agy"] }] });
  const { delivery, owner, serialize } = writer(writes, async () => ({
    ...await f.snapshot(), panes: [{ ...f.pane, agent: "agy", agent_session: null }],
  }));
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(enter ? "Enter" : "paste") }));
  try {
    await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x", delivery: "queue" });
    expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
    (await foreground.promise)();
    f.pane.agent_status = "idle";
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    expect(writes).toEqual([]);
    expect(delivery.pending.list(owner, "p")[0]?.state).toBe("held");
  } finally { pending.resolve(null); }
});

unix("an admission that proves Pi after enqueue still vetoes the replacement writer", async () => {
  const f = await fixture();
  const writes: string[] = [];
  const pending = Promise.withResolvers<void>();
  // Delay the foreground observation itself, so the row exists before any Pi evidence arrives.
  const lookup = f.lookup.getMockImplementation()!;
  f.lookup.mockImplementationOnce(async (...args) => {
    await pending.promise;
    return lookup(...args);
  });
  spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000,
    foreground_processes: [{ pid: 41002, name: "gjc", argv: ["gjc"] }] });
  const { delivery, owner, serialize } = writer(writes, async () => ({
    ...await f.snapshot(), panes: [{ ...f.pane, agent: "gjc", agent_session: null }],
  }));
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(enter ? "Enter" : "paste") }));
  await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "x", payload: "x", delivery: "queue" });
  expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
  pending.resolve();
  await f.lookup.mock.results[0]?.value;
  f.pane.agent_status = "idle";
  delivery.pending.status("p", "idle");
  delivery.drainPending("p");
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  expect(delivery.pending.list(owner, "p")[0]).toMatchObject({ state: "held", error: { code: "pending_target_changed" } });
});

unix.each(["paste", "Enter", "ABA", "active receipt", "abandoned receipt", "early switch", "during paste",
  "admission", "admission ABA", "cold", "connected paste", "connected Enter", "connected Enter ABA",
  "capture retry", "append after capture", "append at final check", "append before Enter", "sibling last",
  "immediate admission", "immediate connected paste", "immediate connected Enter", "immediate stable", "immediate cold"])(
  "queued Pi %s", async (mode) => {
    const f = await fixture();
    const immediate = mode.startsWith("immediate");
    if (mode.endsWith("cold")) await f.select();
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, block } = writer(writes, f.snapshot);
    let switched = false;
    const navigate = async () => {
      switched = true;
      await f.select(f.b);
      if (mode.endsWith("ABA")) await f.select(f.a);
    };
    let advanced = false;
    const advance = message("C", "A", "assistant");
    if (mode === "capture retry" || mode === "append after capture") {
      const capture = receipts.capturePiDeliveryAnchorRetrying;
      spyOn(receipts, "capturePiDeliveryAnchorRetrying").mockImplementation(async path => {
        if (advanced) return capture(path);
        if (mode === "append after capture") {
          const anchor = await capture(path);
          appendFileSync(path, line(advance));
          f.add(advance);
          advanced = true;
          return anchor;
        }
        appendFileSync(path, line(advance).slice(0, -1));
        const run = capture(path);
        queueMicrotask(() => { appendFileSync(path, "\n"); f.add(advance); advanced = true; });
        return run;
      });
    }
    spyOn(client, "paneRead").mockImplementation(async () => {
      if (f.checked && (mode === "append at final check" && !writes.length || mode === "append before Enter" && writes.length === 1)) {
        f.after = async () => {
          if (!advanced) { appendFileSync(f.path, line(advance)); f.add(advance); advanced = true; }
        };
      }
      if (!switched && f.checked && (mode === "paste" && !writes.length || (mode === "Enter" || mode === "ABA") && writes.length === 1)) {
        await navigate();
      }
      f.checked = false;
      return { text: "" } as Awaited<ReturnType<typeof client.paneRead>>;
    });
    const append = mode.startsWith("append") || mode === "capture retry";
    const track = append || mode.endsWith("receipt") || mode === "sibling last";
    cleanup.push(piHandoff(f.path, {
      async attach() {
        if (mode.includes("connected paste") && !writes.length || mode.includes("connected Enter") && writes.length === 1) await navigate();
      },
      write(enter) {
        writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`);
        if (!enter && mode === "during paste") void f.select(f.b);
        if (!enter || !track) return;
        const entry = message("FOLLOWUP", mode === "abandoned receipt" ? "B" : f.leaf() ?? null, "user");
        appendFileSync(f.path, line(entry));
        if (mode !== "abandoned receipt") f.add(entry);
        if (mode === "sibling last") appendFileSync(f.path, line(message("other", "B", "assistant")));
      },
    }));
    const submit = () => delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "FOLLOWUP",
      payload: "FOLLOWUP", delivery: immediate ? "immediate" : "queue" });
    if (mode.includes("admission") || mode.endsWith("cold")) {
      const gate = Promise.withResolvers<void>();
      block(gate.promise);
      const pending = submit();
      // Finish the actual submission lookup while the serialized writer is blocked.
      await f.lookupStarted;
      expect(f.lookup).toHaveBeenCalled();
      await f.lookup.mock.results[0]?.value;
      await navigate();
      gate.resolve();
      await pending;
    } else {
      await submit();
      if (!immediate) expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
    }
    if (mode === "early switch") await f.select(f.b);
    f.pane.agent_status = "idle";
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    if (track || mode === "immediate stable") {
      if (append) expect(advanced).toBe(true);
      expect(writes).toHaveLength(2);
      if (!append) expect(writes).toEqual(["paste:A", "Enter:A"]);
      await delivery.reconcilePiDeliveries("p");
      if (mode === "append after capture") {
        expect(writes).toEqual(["paste:A", "Enter:C"]);
        const errors = frames.flatMap(frame => frame.type === "pending-messages" ? frame.messages.map(row => row.error?.code) : []);
        expect(errors).not.toContain("pi_transcript_target_changed");
      }
      const outcomes = frames.flatMap(frame => frame.type === "pending-messages" ? (frame.removed ?? []).map(x => x.outcome) : []);
      expect(outcomes.includes("consumed")).toBe(track && mode !== "abandoned receipt");
    } else {
      if (mode !== "early switch" && mode !== "during paste") expect(switched).toBe(true);
      expect(writes).toEqual(mode.includes("Enter") || mode === "ABA" || mode === "during paste" ? ["paste:A"] : []);
    }
  },
);

// herdr-core never reports a Pi session (hc), so the extension alone counts there. A report herdr gave at submit is evidence too:
// lost at attach, during the last lookup before a write (late), or seen at submit only in the snapshot, it holds the write; one
// missing from a receipt lookup after the paste (and back before the next check) withholds Enter.
const losses = ["stable", "hc", "appears", "paste", "Enter", "paste late", "Enter late", "snapshot only", "receipt", "receipt anchor"] as const;
unix.each((((["queue", "immediate"] as const).flatMap(route => losses.map(lost => [route, lost] as const)))))(
  "Pi %s holds when herdr drops its session report (%s)", async (route, lost) => {
    const f = await fixture();
    const report = f.pane.agent_session ?? null;
    // no report at submit (hc, or herdr's Pi integration not yet heard from); one that appears later names the same file
    if (lost === "hc" || lost === "appears") f.pane.agent_session = null;
    // the submission's own agent.get named no session; the snapshot the message is pinned from, answered after it asked, does
    if (lost === "snapshot only") {
      f.reportless = call => call === 1;
      f.besideRound();
    }
    const writes: string[] = [];
    const { delivery, owner, frames, serialize } = writer(writes, f.snapshot);
    const step = (): "paste" | "Enter" => writes.length ? "Enter" : "paste";
    let attaches = 0, afters = 0, late = false;
    f.after = async () => { if (late && ++afters === 3) f.pane.agent_session = null; };
    cleanup.push(piHandoff(f.path, {
      async attach() {
        attaches++;
        if (lost === "appears") f.pane.agent_session = report;
        if (lost === step() || (lost === "snapshot only" && step() === "paste")) f.pane.agent_session = null;
        if (lost === `${step()} late`) late = true;
      },
      write: enter => {
        writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`);
        if (enter || !lost.startsWith("receipt")) return;
        const after = f.lookups() + (lost === "receipt" ? 1 : 2);
        f.reportless = call => call === after;
      },
    }));
    if (route === "immediate") f.pane.agent_status = "idle";
    await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP", delivery: route });
    if (route === "queue") {
      expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
      f.pane.agent_status = "idle";
      delivery.pending.status("p", "idle");
      delivery.drainPending("p");
    }
    await serialize("p", () => {});
    await serialize("p", () => {});
    const atPaste = lost === "paste" || lost === "paste late" || lost === "snapshot only";
    const atEnter = lost === "Enter" || lost === "Enter late" || lost.startsWith("receipt");
    expect(writes).toEqual(atPaste ? [] : atEnter ? ["paste:A"] : ["paste:A", "Enter:A"]);
    // a receipt lookup that missed the report refuses Enter before its attach
    expect(attaches).toBe(atPaste || lost.startsWith("receipt") ? 1 : 2);
    if (route === "immediate" && atPaste) {
      expect(frames.find(frame => frame.type === "submit-result")).toMatchObject({ ok: false, code: "pending_target_changed" });
    }
    if (route === "queue" && atPaste) {
      expect(delivery.pending.list(owner, "p")[0]).toMatchObject({ state: "held", error: { code: "pending_target_changed" } });
    }
    if (route === "queue" && atEnter) expect(delivery.pending.list(owner, "p")[0]?.state).toBe("uncertain");
  },
);

// A saved copy sent again from a new page of the same browser keeps the pin the held message was taken under.
unix.each(["same", "report lost", "branch B"] as const)("Pi resends a held copy only to its pinned session (%s)", async change => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, clients, page } = writer(writes, f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0];
  expect(held?.state).toBe("held");
  clients.delete(owner);
  delivery.closeConnection(owner);
  if (change === "report lost") f.pane.agent_session = null;
  if (change === "branch B") await f.select(f.b);
  const next = page(resume);
  delivery.attached(next, "p");
  await delivery.pendingFrames.submit(next, { ...frame, id: 2, delivery: "immediate", resend_id: held!.id, resend_generation: 0 });
  await serialize("p", () => {});
  expect(writes).toEqual(change === "same" ? ["paste:A", "Enter:A"] : []);
  expect(frames.find(reply => reply.type === "submit-result" && reply.id === 2))
    .toMatchObject(change === "same" ? { ok: true } : { ok: false, code: "pending_target_changed" });
});

/** One message through the real lane and hc handoff; `attach` runs at each write's attach with the step it is for. */
async function deliver(f: Awaited<ReturnType<typeof fixture>>, route: "queue" | "immediate",
  attach: (step: "paste" | "Enter") => void | Promise<void> = () => {}, snapshot = f.snapshot, queued = true, agentOnly = false) {
  const writes: string[] = [];
  const { delivery, owner, frames, serialize } = writer(writes, snapshot);
  cleanup.push(piHandoff(f.path, {
    attach: async () => { await attach(writes.length ? "Enter" : "paste"); },
    write: enter => { writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`); f.wrote(writes.at(-1)!); },
  }));
  if (route === "immediate") f.pane.agent_status = "idle";
  await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP", delivery: route,
    ...(agentOnly ? { agent_only: true } : {}) });
  if (route === "queue") {
    if (queued) expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
    f.pane.agent_status = "idle";
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
  }
  await serialize("p", () => {});
  await serialize("p", () => {});
  return { writes, delivery, owner, frames, serialize };
}
const routes2 = ["queue", "immediate"] as const;

// herdr reports the path as Pi wrote it; the lookup resolves the file it authorizes. Both name one session.
unix.each(routes2)("Pi %s sends to a session whose store is reached through a symlink", async route => {
  const f = await fixture(false, true);
  const { writes } = await deliver(f, route);
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// A file put in the transcript's place while the last lookup read herdr's record is not the file the message was pinned to.
unix.each(routes2.flatMap(route => (["paste", "Enter"] as const).flatMap(step => [1, 2, 3, 4].map(k => [route, step, k] as const))))(
  "Pi %s %s holds when the transcript is replaced at herdr record reread %d after attach", async (route, step, k) => {
    const f = await fixture();
    let armed = false, rereads = 0, written = 0, atReplace: number | null = null;
    f.wrote = () => { written++; };
    f.reportRead = async phase => {
      if (!armed || phase !== "again" || ++rereads !== k) return;
      const copy = `${f.path}.copy`;
      copyFileSync(f.path, copy);
      renameSync(copy, f.path);
      atReplace = written;
    };
    const { writes } = await deliver(f, route, at => { if (at === step) armed = true; });
    // nothing is written once another file stands at the pinned path
    if (atReplace === null) expect(writes).toEqual(["paste:A", "Enter:A"]);
    else expect(writes.length).toBe(atReplace);
  },
);

// After the last lookup's reread of herdr's record, no write goes on: another Pi in front, a report required at submit that
// one read of that lookup missed, or a transcript emptied in place.
unix.each(routes2.flatMap(route => (["paste", "Enter"] as const).flatMap(step => (["another Pi in front", "required report gap", "transcript emptied"] as const)
  .flatMap(change => [1, 2, 3, 4].map(k => [route, step, change, k] as const)))))(
  "Pi %s %s writes nothing after %s at lookup %d after attach", async (route, step, change, k) => {
    const f = await fixture();
    let armed = false, rereads = 0, written = 0, atChange: number | null = null;
    f.wrote = () => { written++; };
    const agentAt = f.agentAt;
    let gap = -1;
    f.agentAt = call => call === gap ? { ...f.pane, agent_session: null } : agentAt(call);
    f.reportRead = async phase => {
      if (!armed || phase !== "start" || ++rereads !== k) return;
      atChange = written;
      // herdr's first read of this lookup misses the report; its reread before the branch proof sees it again
      if (change === "required report gap") gap = f.lookups();
    };
    const reread = f.lastRead;
    f.lastRead = () => {
      if (atChange !== null && change === "another Pi in front" && f.front[0]?.pid !== 41002) {
        f.front = [{ pid: 41002, name: "pi", argv: ["pi"] }];
        spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000, foreground_processes: [...f.front] });
      }
      if (atChange !== null && change === "transcript emptied") truncateSync(f.path, 0);
      return reread();
    };
    const { writes } = await deliver(f, route, at => { if (at === step) armed = true; });
    if (atChange === null) expect(writes).toEqual(["paste:A", "Enter:A"]);
    else expect(writes.length).toBe(atChange);
  },
);

// A report herdr gives only at the submission lookup's last read is evidence the message keeps: losing it later holds.
unix.each(routes2.flatMap(route => ([false, true] as const).map(linked => [route, linked] as const)))(
  "Pi %s keeps a report first seen at the submission's last read (store through a symlink: %p)", async (route, linked) => {
    const f = await fixture(false, linked);
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    f.lastRead = () => ({ ...f.pane, agent_session: f.lookups() === 1 ? report : null });
    const { writes } = await deliver(f, route, undefined, f.snapshot, false);
    expect(writes).toEqual([]);
  },
);

// The last round reads herdr's record together with the Pi in front: a report lost or changed at a foreground read before
// that round is not missed by a record read that finished earlier. A change during the round itself is the window left
// (herdr cannot compare and write in one call), so no read inside it is asserted here.
unix.each(routes2.flatMap(route => (["paste", "Enter"] as const).flatMap(step => (["lost", "changed"] as const)
  .flatMap(change => [1, 2, 3, 4, 5].map(k => [route, step, change, k] as const)))))(
  "Pi %s %s writes nothing after its report is %s at foreground read %d after attach", async (route, step, change, k) => {
    const f = await fixture();
    let armed = false, reads = 0, written = 0, atChange: number | null = null;
    f.wrote = () => { written++; };
    f.after = async () => {
      if (!armed || ++reads !== k) return;
      atChange = written;
      f.pane.agent_session = change === "lost" ? null : { ...f.pane.agent_session!, value: `${f.path}.other` };
    };
    const { writes } = await deliver(f, route, at => { if (at === step) armed = true; });
    if (atChange === null) expect(writes).toEqual(["paste:A", "Enter:A"]);
    else expect(writes.length).toBe(atChange);
  },
);

/** A message held without herdr's report, then sent by Send now or as a saved copy from a new page of the same browser. */
async function heldSend(f: Awaited<ReturnType<typeof fixture>>, how: "send now" | "resend", before: () => void = () => {},
  attach: (step: "paste" | "Enter") => void = () => {}, attempts = 1, between: () => void = () => {}, agentOnly = false) {
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, clients, page } = writer(writes, f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piHandoff(f.path, {
    attach: async () => { attach(writes.length ? "Enter" : "paste"); },
    write: enter => { writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`); f.wrote(writes.at(-1)!); },
  }));
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP", ...(agentOnly ? { agent_only: true as const } : {}) } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0];
  expect(held?.state).toBe("held");
  // a retry is a new Send now, or a saved copy's next generation (a generation's first reply is replayed)
  let next: typeof owner | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) between();
    if (how === "send now") {
      if (attempt === 0) before();
      await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2 + attempt, pane_id: "p", pending_id: held!.id, action: "steer",
        ...(attempt > 0 ? { resend_generation: attempt } : {}) });
    } else {
      if (next === undefined) {
        clients.delete(owner);
        delivery.closeConnection(owner);
        next = page(resume);
        delivery.attached(next, "p");
        before();
      }
      await delivery.pendingFrames.submit(next, { ...frame, id: 2 + attempt, delivery: "immediate", resend_id: held!.id, resend_generation: attempt });
    }
    await serialize("p", () => {});
  }
  return { writes, frames };
}
const sendRoutes = ["queue", "immediate", "send now", "resend"] as const;

// herdr's report, once any read of this message's delivery saw it, must be there at every later read: none at submit,
// seen at the paste's checks, gone after the paste, and the Enter is withheld.
unix.each(sendRoutes.flatMap(route => ([false, true] as const).map(linked => [route, linked] as const)))(
  "Pi %s withholds Enter once a report first seen during delivery is gone (store through a symlink: %p)", async (route, linked) => {
    const f = await fixture(false, linked);
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    const attach = (step: "paste" | "Enter") => { if (step === "paste") f.pane.agent_session = report; };
    f.wrote = write => { if (write.startsWith("paste")) f.pane.agent_session = null; };
    const { writes } = route === "queue" || route === "immediate" ? await deliver(f, route, attach) : await heldSend(f, route, undefined, attach);
    expect(writes).toEqual(["paste:A"]);
  },
);

// A read that came before the report's first sighting is not judged by it: the send's own lookup missed it at its first
// read, the pane read after it names it, and the message goes.
unix.each(sendRoutes.flatMap(route => ([false, true] as const).map(linked => [route, linked] as const)))(
  "Pi %s delivers when a report appears after its lookup's first read (store through a symlink: %p)", async (route, linked) => {
    const f = await fixture(false, linked);
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let first = 0;
    const agentAt = f.agentAt;
    f.agentAt = call => call === first ? { ...f.pane, agent_session: null } : agentAt(call);
    const appear = () => { first = f.lookups() + 1; f.pane.agent_session = report; };
    const { writes } = route === "queue" || route === "immediate"
      ? (appear(), await deliver(f, route))
      : await heldSend(f, route, appear);
    expect(writes).toEqual(["paste:A", "Enter:A"]);
  },
);

// --- herdr's report as evidence: every read timed, judged by one rule (EVIDENCE-DESIGN.md T2-T9) ---

// T2: the admission snapshot alone saw the report; a later lookup misses it at both reads.
unix.each(routes2.flatMap(route => ([2, 3] as const).flatMap(k => ([false, true] as const).map(linked => [route, k, linked] as const))))(
  "Pi %s holds when only the admission snapshot saw the report and lookup %d misses it (store through a symlink: %p)", async (route, k, linked) => {
    const f = await fixture(false, linked);
    f.reportless = call => call === 1 || call === k;
    f.besideRound();
    const { writes, delivery, owner, frames } = await deliver(f, route, undefined, f.snapshot, false);
    expect(writes).toEqual([]);
    if (route === "immediate") expect(frames.find(frame => frame.type === "submit-result")).toMatchObject({ ok: false, code: "pending_target_changed" });
    else expect(delivery.pending.list(owner, "p")[0]).toMatchObject({ state: "held", error: { code: "pending_target_changed" } });
  },
);

// T2, ordered: the submission lookup's round asks after the admission snapshot answered with the report, and misses it.
unix.each(routes2)("Pi %s refuses at admission when the submission lookup's round misses a report the snapshot answered first", async route => {
  const f = await fixture();
  f.reportless = call => call === 1;
  const { writes, delivery, owner, frames } = await deliver(f, route, undefined, f.snapshot, false);
  expect(writes).toEqual([]);
  expect(frames.find(frame => frame.type === "submit-result")).toMatchObject({ ok: false, code: "pending_target_changed" });
  expect(delivery.pending.list(owner, "p")).toEqual([]);
});

// T3: a held copy whose only sighting was its snapshot; every read of the later send misses it.
unix.each(["send now", "resend"] as const)("Pi %s refuses a held copy whose only sighting was its snapshot", async how => {
  const f = await fixture();
  // the hold's own lookup and the send's: a later lookup that misses it too is no loss at all
  f.reportless = call => call <= 2;
  f.besideRound();
  const { writes } = await heldSend(f, how);
  expect(writes).toEqual([]);
});

// T4: a lookup first saw the report; the pane read right after the paste misses it; it is back by the receipt lookup.
unix.each(sendRoutes.flatMap(route => ([false, true] as const).map(linked => [route, linked] as const)))(
  "Pi %s withholds Enter when the snapshot before Enter misses a report a lookup first saw (store through a symlink: %p)", async (route, linked) => {
    const f = await fixture(false, linked);
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let armed = false, pasted = false, restored = false;
    f.agentAt = () => ({ ...f.pane, agent_session: armed ? report : null });
    f.lastRead = () => ({ ...f.pane, agent_session: armed ? report : null });
    const attach = (step: "paste" | "Enter") => { if (step === "paste") { armed = true; f.pane.agent_session = report; } };
    f.wrote = write => { if (write.startsWith("paste")) { pasted = true; f.pane.agent_session = null; } };
    f.reportRead = async phase => { if (phase === "start" && pasted && !restored) { restored = true; f.pane.agent_session = report; } };
    if (route === "queue" || route === "immediate") {
      const { writes, delivery, owner } = await deliver(f, route, attach);
      expect(writes).toEqual(["paste:A"]);
      if (route === "queue") expect(delivery.pending.list(owner, "p")[0]?.state).toBe("uncertain");
    } else expect((await heldSend(f, route, undefined, attach)).writes).toEqual(["paste:A"]);
  },
);

// T5: agent-only sends read the pane again in front of each write; that read counts as one of herdr's report.
unix.each(routes2.flatMap(route => (["names another file", "shows a report no lookup sees, then none"] as const)
  .flatMap(change => [1, 2, 3].map(k => [route, change, k] as const))))(
  "Pi agent-only %s writes nothing after the foreground snapshot %s (snapshot %d after the paste's attach)", async (route, change, k) => {
    const f = await fixture();
    const report = f.pane.agent_session!;
    if (change !== "names another file") f.pane.agent_session = null;
    let armed = false, shots = 0, written = 0, atChange: number | null = null;
    f.wrote = () => { written++; };
    const snapshot = async () => {
      const shot = await f.snapshot();
      if (!armed || ++shots !== k) return shot;
      atChange = written;
      const shown = change === "names another file" ? { ...report, value: `${f.path}.other` } : report;
      return { ...shot, panes: [{ ...f.pane, agent_session: shown }] } as SessionSnapshot;
    };
    const { writes } = await deliver(f, route, step => { if (step === "paste") armed = true; }, snapshot, true, true);
    if (atChange === null) expect(writes).toEqual(["paste:A", "Enter:A"]);
    else expect(writes.length).toBe(atChange);
  },
);

// T6: a refused saved-copy generation saw the report; the next generation still requires it, and delivers once it is back.
unix.each(["still gone", "back"] as const)("Pi resend keeps what a refused generation saw (%s)", async after => {
  const f = await fixture();
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const agentAt = f.agentAt, lastRead = f.lastRead;
  let gen0 = 0;
  const { writes, replies } = await resendHeld(f, () => {
    gen0 = f.lookups() + 1;
    f.agentAt = call => call === gen0 ? { ...f.pane, agent_session: report } : agentAt(call);
    f.lastRead = () => f.lookups() === gen0 ? { ...f.pane, agent_session: report } : lastRead();
  }, f.snapshot, 2, () => { if (after === "back") f.pane.agent_session = report; });
  if (after === "still gone") {
    expect(writes).toEqual([]);
    expect(replies.map(reply => reply.code)).toEqual(["pending_target_changed", "pending_target_changed"]);
  } else expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// T7: a pinned message's lookup saw the report and lost it at its round, so it confirmed nothing; what it saw stays.
unix.each((["send now", "resend"] as const).flatMap(how => (["still gone", "back"] as const).map(after => [how, after] as const)))(
  "Pi %s keeps a failed lookup's sighting (%s)", async (how, after) => {
    const f = await fixture();
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let first = 0;
    const agentAt = f.agentAt;
    f.agentAt = call => call === first ? { ...f.pane, agent_session: report } : agentAt(call);
    const { writes } = await heldSend(f, how, () => { first = f.lookups() + 1; }, undefined, 2,
      () => { if (after === "back") f.pane.agent_session = report; });
    expect(writes).toEqual(after === "still gone" ? [] : ["paste:A", "Enter:A"]);
  },
);

// T8: a first message's creation snapshot and its submission lookup, ordered in time, are judged against each other.
unix.each(["lookup saw, snapshot missed", "snapshot saw, round missed", "stable"] as const)(
  "First Pi message holds when its creation snapshot and submission lookup disagree in time (%s)", async change => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const looked = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
    f.looked = call => { if (call === 1) looked.resolve(); };
    let shots = 0;
    const snapshot = async () => {
      const first = ++shots === 1;
      const shot = await f.snapshot();
      if (first) queueMicrotask(() => answered.resolve());
      return first && change === "lookup saw, snapshot missed" ? { ...shot, panes: [{ ...f.pane, agent_session: null }] } as SessionSnapshot : shot;
    };
    if (change === "snapshot saw, round missed") {
      // lookup 1 reads no report at all, and asks for its round only once the creation snapshot (which names it) has answered
      f.agentAt = call => call === 1 ? { ...f.pane, agent_session: null } : { ...f.pane };
      f.lastRead = () => f.lookups() === 1 ? { ...f.pane, agent_session: null } : { ...f.pane };
      let waited = false;
      f.after = async () => { if (!waited && f.lookups() === 1) { waited = true; await answered.promise; } };
    }
    const { delivery, owner, serialize, block } = writer(writes, snapshot);
    cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
    // the creation snapshot is asked for only once the submission lookup has answered
    if (change === "lookup saw, snapshot missed") block(looked.promise);
    await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    if (change === "stable") expect(writes).toEqual(["paste:A", "Enter:A"]);
    else {
      expect(writes).toEqual([]);
      expect(delivery.pending.list(FIRST_MESSAGE_OWNER, "p")[0]).toMatchObject({ state: "held", error: { code: "pending_target_changed" } });
    }
  },
);

// T9: a write check tells each herdr record as it arrives and when its round asked, also when the round then fails, and
// names the file as Pi wrote it (on a store reached through a symlink, not the resolved path).
unix.each(["holds", "fails"] as const)("a Pi write check tells its records and its round, and names the file as written (round %s)", async round => {
  const f = await fixture(false, true);
  if (round === "fails") f.lastRead = () => ({ ...f.pane, agent_session: { ...f.pane.agent_session!, value: `${f.path}.other` } });
  const told: unknown[] = [];
  let rounds = 0;
  const found = await pi.piTranscriptPath("p", undefined, { confirmExtensionSession: true, requireBranch: true,
    onAgent: agent => { told.push(agent); }, onRound: () => { rounds++; } } as Parameters<typeof pi.piTranscriptPath>[2]);
  expect([told.length, rounds]).toEqual([2, 1]);
  if (round === "fails") expect(found).toBeNull();
  else {
    expect(found).toMatchObject({ named: f.path });
    expect(found && "path" in found ? found.path : null).not.toBe(f.path);
  }
});

// --- round 8 plumbing: when reads are stamped, whether they reach the pin, and old reads never judged again ---

const refusals = (frames: ServerMessage[]) => frames.filter((frame): frame is Extract<ServerMessage, { type: "submit-result" | "pending-result" }> =>
  frame.type === "submit-result" || frame.type === "pending-result").map(frame => frame.ok ? "ok" : frame.code);

// P1: herdr answers the delivery snapshot with the report, which is lost while that snapshot's status projection still runs
// (omo discovery); the submission lookup's round, asked after herdr's answer, misses it. The snapshot counts from herdr's answer.
unix.each(routes2)("Pi %s holds when the report is lost after herdr answered the snapshot, before its projection resolved", async route => {
  const f = await fixture();
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const agentAt = f.agentAt, done = Promise.withResolvers<void>();
  f.agentAt = call => { const record = agentAt(call); if (call === 1) f.pane.agent_session = report; return record; };
  f.looked = call => { if (call === 1) { f.pane.agent_session = report; done.resolve(); } };
  let shots = 0;
  const projected = () => ++shots > 1 ? f.snapshot() : readOmoSnapshot(f.snapshot,
    { refresh: async () => { f.pane.agent_session = null; await done.promise; }, apply: (shot: SessionSnapshot) => shot } as never);
  const { writes, frames } = await deliver(f, route, undefined, projected, false);
  expect(writes).toEqual([]);
  expect(refusals(frames)).toEqual(["pending_target_changed"]);
});

// P1 control: a report that appears while herdr answers the snapshot, after the lookup's reads that missed it, is no loss.
unix.each(routes2)("Pi %s delivers when the report appears by herdr's answer to the snapshot, after a lookup missed it", async route => {
  const f = await fixture();
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const done = Promise.withResolvers<void>();
  f.looked = call => { if (call === 1) { f.pane.agent_session = report; done.resolve(); } };
  let shots = 0;
  const projected = () => ++shots > 1 ? f.snapshot()
    : readOmoSnapshot(async () => { await done.promise; return f.snapshot(); }, { refresh: async () => {}, apply: (shot: SessionSnapshot) => shot } as never);
  const { writes } = await deliver(f, route, undefined, projected, false);
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// P2: a generation refused before its pin was checked still leaves what its reads saw on the held message's pin.
unix.each((["send now", "resend"] as const).flatMap(how => (["process birth unreadable", "agent not ready", "label missing", "agent blocked"] as const)
  .map(why => [how, why] as const)))("Pi %s keeps the report an early-refused generation saw (%s)", async (how, why) => {
  const f = await fixture();
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  let first = 0, refusing = false;
  const looked = Promise.withResolvers<void>();
  f.looked = call => { if (call === first) looked.resolve(); };
  const snapshot = f.snapshot;
  f.snapshot = async () => {
    if (!refusing) return snapshot();
    await looked.promise;
    if (why === "process birth unreadable") spyOn(birth, "processStartedAtAsync").mockResolvedValue(null);
    if (why === "agent not ready") spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name: "node", argv: ["node"] }] });
    const pane = { ...f.pane, agent_session: why === "label missing" || why === "agent blocked" ? null : report,
      ...(why === "agent blocked" ? { agent_status: "blocked" as const } : {}) };
    return { ...await snapshot(), panes: [pane] } as SessionSnapshot;
  };
  const agentAt = f.agentAt;
  f.agentAt = call => call !== first ? agentAt(call) : { ...f.pane, agent_session: report, ...(why === "label missing" ? { agent: null } : {}) };
  f.lastRead = () => ({ ...f.pane, agent_session: f.lookups() === first && why !== "agent blocked" ? report : null });
  const { writes } = await heldSend(f, how, () => { refusing = true; first = f.lookups() + 1; }, undefined, 2, () => {
    refusing = false;
    spyOn(birth, "processStartedAtAsync").mockResolvedValue(1000);
    spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000, foreground_processes: [...f.front] });
  }, true);
  expect(writes).toEqual([]);
});

// P3: every launch snapshot of a first message is judged, the one that binds it too, also while the process birth is unreadable.
unix.each(([2, 3, 4, 5] as const).flatMap(k => (["names another file", "misses the report", "misses it, birth unreadable"] as const).map(change => [k, change] as const)))(
  "First Pi message writes nothing after launch snapshot %d %s", async (k, change) => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    let shots = 0, atChange: number | null = null;
    const snapshot = async () => {
      const shot = await f.snapshot();
      if (++shots === k) {
        atChange = writes.length;
        shot.panes[0]!.agent_session = change === "names another file" ? { ...f.pane.agent_session!, value: `${f.path}.other` } : null;
        if (change === "misses it, birth unreadable") spyOn(birth, "processStartedAtAsync").mockResolvedValue(null);
      } else if (shots === k + 1) spyOn(birth, "processStartedAtAsync").mockResolvedValue(1000);
      return shot;
    };
    const { delivery, owner, serialize } = writer(writes, snapshot);
    cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
    await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    expect(writes.length).toBe(atChange ?? 2);
  },
);

// P5: a launch snapshot that holds the first message teaches it nothing: a Send now once Pi's own file is back delivers.
unix("First Pi message keeps no session from a launch snapshot naming another file, and sends once Pi's file is back", async () => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const writes: string[] = [];
  let shots = 0;
  const snapshot = async () => {
    const shot = await f.snapshot();
    if (++shots === 2) shot.panes[0]!.agent_session = { ...report, value: `${f.path}.other` };
    return shot;
  };
  const { delivery, owner, serialize } = writer(writes, snapshot);
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
  const first = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  delivery.pending.status("p", "idle");
  delivery.drainPending("p");
  await serialize("p", () => {});
  await serialize("p", () => {});
  const held = delivery.pending.get(FIRST_MESSAGE_OWNER, "p", first.id)!;
  expect([held.message.state, held.identity.session ?? null]).toEqual(["held", null]);
  f.pane.agent_session = report;
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: first.id, action: "steer" });
  await serialize("p", () => {});
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// P4: a read is judged once. A message held by a miss after its admission snapshot saw the report sends once the report is back.
unix.each(["lookups miss", "lookups and snapshots miss"] as const)("Pi queue Send now delivers once the report is back after the drain's %s", async miss => {
  const f = await fixture();
  // the admission (lookup 1, its snapshot) sees the report; the drain's reads do not
  f.reportless = call => call >= 2;
  let recovered = false;
  // the drain runs once the pane is idle; the admission read the pane while it worked
  const snapshot = async () => {
    const shot = await f.snapshot();
    const missing = !recovered && miss !== "lookups miss" && f.pane.agent_status === "idle";
    return missing ? { ...shot, panes: [{ ...f.pane, agent_session: null }] } as SessionSnapshot : shot;
  };
  const { writes, delivery, owner, frames, serialize } = await deliver(f, "queue", undefined, snapshot);
  const held = delivery.pending.list(owner, "p")[0]!;
  expect([writes, held.state]).toEqual([[], "held"]);
  recovered = true;
  f.reportless = () => false;
  for (const generation of [0, 1, 2]) {
    if (writes.length) break;
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2 + generation, pane_id: "p", pending_id: held.id, action: "steer", resend_generation: generation });
    await serialize("p", () => {});
  }
  expect([writes, refusals(frames).at(-1)]).toEqual([["paste:A", "Enter:A"], "ok"]);
});

// P4: held while reported; the first send's lookups miss it; the next, with the report back, delivers (a resend from a new
// page, whose admission snapshot is fresh, is the control).
unix.each(["send now", "resend"] as const)("Pi %s delivers a message held while reported once the report is back after a send's lookups missed it", async how => {
  const f = await fixture();
  let first = 0;
  f.reportless = call => call === first;
  const { writes } = await heldSend(f, how, () => { first = f.lookups() + 1; }, undefined, 3, () => { first = 0; });
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// --- round 9: every read reaches the shared pin as it is answered; a loss any send finds holds every send under way ---

const sendHows = ["send now", "resend"] as const;

// Q1: an early-refused generation's lookup, still running, already saw the report: that sighting counts for the next
// generation at once, and the loss the next one reads holds it.
unix.each(sendHows.flatMap(how => (["first", "round"] as const).flatMap(read => (["after the retry", "during the retry, A back", "A restored"] as const)
  .map(timing => [how, read, timing] as const))))("Pi %s: a refused generation's lookup that saw the report at its %s read counts at once (%s)", async (how, read, timing) => {
  const f = await fixture();
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  let first = 0, gen = -1, waited = false, shots = 0, fronts = 0, toldA = false, atStall = false;
  const stalled = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
  const ready = () => { if (toldA && atStall) stalled.resolve(); };
  const agentAt = f.agentAt, lastRead = f.lastRead;
  f.agentAt = call => call === first ? { ...f.pane, agent_session: read === "first" ? report : null } : agentAt(call);
  f.lastRead = call => call === first ? { ...f.pane, agent_session: read === "round" ? report : null } : lastRead(call);
  f.told = (call, agent) => { if (call === first && agent.agent_session) { toldA = true; ready(); } };
  f.after = async call => {
    if (call !== first || ++fronts !== (read === "first" ? 1 : 2)) return;
    atStall = true;
    ready();
    await release.promise;
  };
  f.looked = call => { if (call === first) finished.resolve(); };
  const snapshot = f.snapshot;
  f.snapshot = async () => {
    if (gen === 0 && !waited) {
      waited = true;
      await stalled.promise;
      spyOn(birth, "processStartedAtAsync").mockResolvedValue(null);
    }
    if (gen === 1 && ++shots === 2 && timing === "during the retry, A back") {
      f.pane.agent_session = report;
      release.resolve();
      await finished.promise;
    }
    return snapshot();
  };
  const { writes } = await heldSend(f, how, () => { gen = 0; first = f.lookups() + 1; }, undefined, 2, () => {
    gen = 1;
    if (timing === "A restored") f.pane.agent_session = report;
    spyOn(birth, "processStartedAtAsync").mockResolvedValue(1000);
  });
  release.resolve();
  await finished.promise;
  expect(writes).toEqual(timing === "A restored" ? ["paste:A", "Enter:A"] : []);
});

// Q2: what a send of the held message waiting for the pane's lane reads counts for the send under way. #6961 r10 H1: also
// once the sender's record expired, when only the held receipt (and the copy kept by the message's ID) know the pin.
unix.each(sendHows.flatMap(how => (["second sees A", "second sees A, then loses it", "all silent", "appears and stays"] as const)
  .flatMap(mode => (how === "resend" ? [false, true] : [false]).map(expired => [how, mode, expired] as const))))(
  "Pi %s: a concurrent send's lookup counts for the send under way (%s, sender record expired: %p)", async (how, mode, expired) => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let restored = false, armed = false, appeared = false;
    const atSnapshot = Promise.withResolvers<void>(), secondDone = Promise.withResolvers<void>();
    const shows = (present: boolean) => ({ ...f.pane, agent_session: present ? report : null });
    // the second send's lookup (3) sees the report; once it appeared to stay, every later read sees it too
    f.agentAt = call => {
      if (call === 3 && mode === "appears and stays") appeared = true;
      return shows(call === 3 ? mode !== "all silent" : restored || appeared);
    };
    f.lastRead = call => shows(call === 3 ? mode === "second sees A" || mode === "appears and stays" : restored || appeared);
    f.looked = call => { if (call === 3) secondDone.resolve(); };
    const snapshot = async () => {
      if (armed) {
        armed = false;
        atSnapshot.resolve();
        await secondDone.promise;
        restored = mode === "appears and stays";
        f.pane.agent_session = restored ? report : null;
      }
      return f.snapshot();
    };
    const writes: string[] = [];
    const { delivery, owner, serialize, clients, page } = writer(writes, snapshot);
    const resume = crypto.randomUUID();
    owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
    cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
    const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
    await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
    const held = delivery.pending.list(owner, "p")[0]!;
    expect(held.state).toBe("held");
    let next = owner;
    if (how === "resend") {
      clients.delete(owner);
      delivery.closeConnection(owner);
      if (expired) expireRecords(delivery);
      next = page(resume);
      delivery.attached(next, "p");
    }
    const send = (generation: number) => how === "resend"
      ? delivery.pendingFrames.submit(next, { ...frame, id: 2 + generation, delivery: "immediate", resend_id: held.id, resend_generation: generation })
      : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2 + generation, pane_id: "p", pending_id: held.id, action: "steer", resend_generation: generation });
    // the first send's first pane read waits for the second send's lookup (lookup 3; the hold's is 1, the first send's 2)
    armed = true;
    const firstSend = send(0);
    await atSnapshot.promise;
    await Promise.all([firstSend, send(1)]);
    await serialize("p", () => {});
    expect(writes).toEqual(mode === "all silent" || mode === "appears and stays" ? ["paste:A", "Enter:A"] : []);
  },
);

// Q3: a snapshot's report is kept before anything after it can refuse the send (its foreground read failing).
unix.each(sendHows.flatMap(how => (["pane_not_found", "connect_failed", "no report", "report back"] as const).map(issue => [how, issue] as const)))(
  "Pi %s keeps a snapshot's report when the send then fails reading the foreground (%s)", async (how, issue) => {
    const f = await fixture();
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let gen = -1, first = 0, once = false;
    const done = Promise.withResolvers<void>();
    f.looked = call => { if (call === first) done.resolve(); };
    const snapshot = f.snapshot;
    f.snapshot = async () => {
      if (gen !== 0 || once) return snapshot();
      once = true;
      await done.promise;
      const shot = await snapshot();
      if (issue !== "no report") shot.panes[0]!.agent_session = { ...report };
      const code = issue === "connect_failed" ? issue : "pane_not_found";
      spyOn(client, "paneProcessInfo").mockImplementationOnce(async () => { throw new client.HerdrError(code, "transient read error"); });
      return shot;
    };
    const { writes } = await heldSend(f, how, () => { gen = 0; first = f.lookups() + 1; }, undefined, 2, () => {
      gen = 1;
      if (issue === "report back") f.pane.agent_session = report;
    });
    expect(writes).toEqual(issue === "no report" || issue === "report back" ? ["paste:A", "Enter:A"] : []);
  },
);

// Q3: a launch snapshot that names Pi's file while the shell is back in front is kept before the launch counts as ended.
unix.each(([2, 3] as const).flatMap(k => (["shell back", "shell back without A", "shell back, A on Send now"] as const).map(shift => [k, shift] as const)))(
  "First Pi message keeps launch snapshot %d's report before it counts the launch ended (%s)", async (k, shift) => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let shots = 0;
    const snapshot = async () => {
      const shot = await f.snapshot();
      const change = ++shots === k;
      spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000,
        foreground_processes: change ? [{ pid: 41000, name: "bash", argv: ["bash"] }] : [...f.front] });
      if (change && shift !== "shell back without A") shot.panes[0]!.agent_session = { ...report };
      return shot;
    };
    const writes: string[] = [];
    const { delivery, owner, serialize } = writer(writes, snapshot);
    cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
    const first = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    expect([writes, delivery.pending.get(FIRST_MESSAGE_OWNER, "p", first.id)?.message.state]).toEqual([[], "held"]);
    if (shift === "shell back, A on Send now") f.pane.agent_session = report;
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: first.id, action: "steer" });
    await serialize("p", () => {});
    expect(writes).toEqual(shift === "shell back" ? [] : ["paste:A", "Enter:A"]);
  },
);

// Q4: an unreadable process birth leaves process continuity open, never another terminal or agent.
unix.each(([2, 3] as const).flatMap(k => (["another terminal", "another agent", "nothing else"] as const).map(shift => [k, shift] as const)))(
  "First Pi message holds when launch snapshot %d, its birth unreadable, shows %s", async (k, shift) => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.pane.agent_session = null;
    let shots = 0;
    const snapshot = async () => {
      const shot = await f.snapshot();
      const pane = shot.panes[0]!;
      const change = ++shots === k;
      spyOn(birth, "processStartedAtAsync").mockResolvedValue(change ? null : 1000);
      spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000,
        foreground_processes: change && shift === "another agent" ? [{ pid: 41001, name: "gjc", argv: ["gjc"] }] : [...f.front] });
      if (change && shift === "another terminal") pane.terminal_id = "q";
      if (change && shift === "another agent") pane.agent = "gjc";
      return shot;
    };
    const writes: string[] = [];
    const { delivery, owner, serialize } = writer(writes, snapshot);
    cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
    const first = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    if (shift === "nothing else") expect(writes).toEqual(["paste:A", "Enter:A"]);
    else expect([writes, delivery.pending.get(FIRST_MESSAGE_OWNER, "p", first.id)?.message.state]).toEqual([[], "held"]);
  },
);

// --- final: a loss on the shared pin holds the sends under way, never one arriving after it ---

// Another send of the held message reads the report lost while a write is under way (as its attach opens); a send arriving
// after that loss, with the report there, delivers. (The synchronous gate itself: target-guard.test.ts.)
async function lossDuringWrite(how: (typeof sendHows)[number]) {
  const step = "paste";
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, serialize, clients, page } = writer(writes, f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  let lossCall = 0, armed = false, other: Promise<unknown> | undefined;
  const told = Promise.withResolvers<void>(), lossDone = Promise.withResolvers<void>();
  const agentAt = f.agentAt, lastRead = f.lastRead;
  f.agentAt = call => call === lossCall ? { ...f.pane, agent_session: null } : agentAt(call);
  f.lastRead = call => call === lossCall ? { ...f.pane, agent_session: null } : lastRead(call);
  f.told = call => { if (call === lossCall) told.resolve(); };
  f.looked = call => { if (call === lossCall) lossDone.resolve(); };
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0]!;
  expect(held.state).toBe("held");
  let next = owner;
  if (how === "resend") {
    clients.delete(owner);
    delivery.closeConnection(owner);
    next = page(resume);
    delivery.attached(next, "p");
  }
  const send = (generation: number) => how === "resend"
    ? delivery.pendingFrames.submit(next, { ...frame, id: 2 + generation, delivery: "immediate", resend_id: held.id, resend_generation: generation })
    : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2 + generation, pane_id: "p", pending_id: held.id, action: "steer", resend_generation: generation });
  cleanup.push(piHandoff(f.path, {
    opening: async () => {
      if (!armed || (writes.length ? "Enter" : "paste") !== step) return;
      armed = false;
      // the other send's lookup, registered with the held pin as it arrives, reads no report
      lossCall = f.lookups() + 1;
      other = send(1);
      await told.promise;
    },
    attach: async () => {},
    write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`),
  }));
  armed = true;
  await send(0);
  await other;
  await serialize("p", () => {});
  const held2 = writes.length;
  // the loss is over (the other send's lookup, both its reads, finished) before the next send arrives
  await lossDone.promise;
  await send(2);
  await serialize("p", () => {});
  return { held: held2, writes };
}
unix.each(sendHows)("Pi %s: a send arriving after another send recorded a loss delivers", async how => {
  const { held, writes } = await lossDuringWrite(how);
  expect([held, writes]).toEqual([0, ["paste:A", "Enter:A"]]);
});

// herdr's report of the extension's own file may appear during a lookup; one naming another file holds.
unix.each(routes2.flatMap(route => (["same file", "another file"] as const).map(named => [route, named] as const)))(
  "Pi %s takes herdr's report appearing during the last lookup only for the same file (%s)", async (route, named) => {
    const f = await fixture();
    const report = { ...f.pane.agent_session!, ...(named === "another file" ? { value: `${f.path}.other` } : {}) };
    f.pane.agent_session = null;
    let armed = false;
    f.reportRead = async phase => { if (armed && phase === "again") { armed = false; f.pane.agent_session = report; } };
    const { writes } = await deliver(f, route, at => { if (at === "paste") armed = true; });
    expect(writes).toEqual(named === "same file" ? ["paste:A", "Enter:A"] : []);
  },
);

// The branch proof is the last await before a write: a switch to B during any later read of herdr's report never lands on B.
unix.each(routes2.flatMap(route => (["paste", "Enter"] as const).flatMap(step => [1, 2, 3, 4, 5, 6].map(k => [route, step, k] as const))))(
  "Pi %s %s: a branch switch at herdr report read %d after attach writes nothing to B", async (route, step, k) => {
    const f = await fixture();
    let armed = false, reads = 0;
    f.reportRead = async () => { if (armed && ++reads === k) { armed = false; await f.select(f.b); } };
    const { writes } = await deliver(f, route, at => { if (at === step) armed = true; });
    expect(writes.filter(write => write.endsWith(":B"))).toEqual([]);
    expect(writes.slice(0, step === "paste" ? 0 : 1)).toEqual(step === "paste" ? [] : ["paste:A"]);
  },
);

// One rule for herdr's report, whichever capture saw it: its last read must name the pinned file, in the pinned terminal.
unix.each(routes2.flatMap(route => (["other session", "other terminal", "snapshot only, lookup omits", "snapshot names another file"] as const)
  .map(change => [route, change] as const)))("Pi %s holds when herdr's report disagrees with the pin (%s)", async (route, change) => {
  const f = await fixture();
  const other = { ...f.pane.agent_session!, value: `${f.path}.other` };
  // the snapshot the message is pinned from saw the report beside the submission's own agent.get, which omits it
  if (change === "snapshot only, lookup omits") {
    f.reportless = call => call === 1;
    f.besideRound();
  }
  // agent.get never names a report while the snapshot names another file than the extension's: held from the start
  if (change === "snapshot names another file") {
    f.pane.agent_session = other;
    f.reportless = () => true;
  }
  const { writes } = await deliver(f, route, step => {
    if (step !== "Enter") return;
    if (change === "other session") f.lastRead = () => ({ ...f.pane, agent_session: other });
    if (change === "other terminal") f.lastRead = () => ({ ...f.pane, terminal_id: "q" });
    if (change === "snapshot only, lookup omits") f.reportless = () => true;
  }, f.snapshot, change !== "snapshot names another file");
  expect(writes).toEqual(change === "snapshot names another file" ? [] : ["paste:A"]);
});

// A snapshot that never names the report agent.get named is a read of herdr's report that lost it: held from the start.
unix.each(routes2)("Pi %s refuses at admission when the snapshot misses a report agent.get named before it", async route => {
  const f = await fixture();
  const snapshot = async () => ({ ...await f.snapshot(), panes: [{ ...f.pane, agent_session: null }] }) as SessionSnapshot;
  const { writes, delivery, owner, frames } = await deliver(f, route, undefined, snapshot, false);
  expect(writes).toEqual([]);
  expect(frames.find(frame => frame.type === "submit-result")).toMatchObject({ ok: false, code: "pending_target_changed" });
  expect(delivery.pending.list(owner, "p")).toEqual([]);
});

// A receipt lookup after the paste that cannot confirm the pinned target, whatever the reason, withholds Enter.
unix.each(routes2.flatMap(route => (["other session", "other agent", "agent.get failed", "no report, no branch"] as const)
  .map(change => [route, change] as const)))("Pi %s withholds Enter when a receipt lookup fails (%s)", async (route, change) => {
  const f = await fixture();
  let receipt = 0;
  const agentAt = f.agentAt;
  f.agentAt = call => {
    if (call !== receipt) return agentAt(call);
    if (change === "other session") return { ...f.pane, agent_session: { ...f.pane.agent_session!, value: `${f.path}.other` } };
    if (change === "other agent") return { ...f.pane, agent: "bash" };
    if (change === "agent.get failed") return null;
    f.missing();
    return { ...f.pane, agent_session: null };
  };
  f.looked = call => { if (call === receipt) f.missing(false); };
  // the first lookup after the paste is the receipt's
  f.wrote = write => { if (write.startsWith("paste")) receipt = f.lookups() + 1; };
  const { writes, delivery, owner } = await deliver(f, route);
  expect(receipt).toBeGreaterThan(0);
  expect(writes).toEqual(["paste:A"]);
  if (route === "queue") expect(delivery.pending.list(owner, "p")[0]?.state).toBe("uncertain");
});

/** A held message's saved copy, sent again from a new page of the same browser after `change`. */
async function resendHeld(f: Awaited<ReturnType<typeof fixture>>, change: () => void | Promise<void>, snapshot = f.snapshot, attempts = 1,
  between: () => void = () => {}) {
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, clients, page } = writer(writes, snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) }));
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0];
  expect(held?.state).toBe("held");
  clients.delete(owner);
  delivery.closeConnection(owner);
  await change();
  const next = page(resume);
  delivery.attached(next, "p");
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) between();
    await delivery.pendingFrames.submit(next, { ...frame, id: 2 + attempt, delivery: "immediate", resend_id: held!.id, resend_generation: attempt });
    await serialize("p", () => {});
  }
  const replies = frames.filter((reply): reply is Extract<ServerMessage, { type: "submit-result" }> => reply.type === "submit-result" && reply.id >= 2);
  return { writes, replies };
}

unix("Pi resend keeps report evidence captured at the resend, not only the held pin", async () => {
  const f = await fixture();
  f.pane.agent_session = null;
  const report = { agent: "pi", source: "herdr:pi", kind: "path", value: f.path };
  // only the resend's own agent.get sees the report; the snapshot never does, and the report is gone by the paste
  const snapshot = async () => ({ ...await f.snapshot(), panes: [{ ...f.pane, agent_session: null }] }) as SessionSnapshot;
  let resending = false;
  f.agentAt = () => ({ ...f.pane, agent_session: resending ? report : null });
  f.lastRead = () => ({ ...f.pane, agent_session: resending ? report : null });
  f.looked = () => { if (resending) resending = false; };
  const { writes, replies } = await resendHeld(f, () => { resending = true; }, snapshot);
  expect(writes).toEqual([]);
  expect(replies[0]).toMatchObject({ ok: false, code: "pending_target_changed" });
});

unix("Pi resend refuses a held copy once a shell replaced Pi in the pane (no herdr report)", async () => {
  const f = await fixture();
  f.pane.agent_session = null;
  const { writes, replies } = await resendHeld(f, () => {
    f.pane.agent = null;
    spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000,
      foreground_processes: [{ pid: 41000, name: "bash", argv: ["bash"] }] });
  });
  expect(writes).toEqual([]);
  expect(replies[0]).toMatchObject({ ok: false, code: "pending_target_changed" });
});

unix("Pi resend that failed a report read before writing stays retryable", async () => {
  const f = await fixture();
  let failing = false;
  const { writes, replies } = await resendHeld(f, () => {
    failing = true;
    const lastRead = f.lastRead;
    f.lastRead = () => {
      if (!failing) return lastRead();
      failing = false;
      throw new client.HerdrError("timeout", "herdr did not answer");
    };
  }, f.snapshot, 2);
  expect(replies.map(reply => [reply.ok, reply.code])).toEqual([[false, expect.any(String)], [true, undefined]]);
  expect(replies[0]?.code).not.toBe("pending_uncertain");
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// --- one evidence owner per pane, one Pi copy per message ID (#6961, #6960) ---

/** The PC's clock moved on by `ms` (performance.now, which its records and receipts age by). */
function age(ms: number) {
  const now = performance.now();
  spyOn(performance, "now").mockImplementation(() => now + ms);
}
/** A closed sender's records expire (a minute after its connection closed); its held receipts stay ten minutes. */
function expireRecords(delivery: { pending: { expire(): unknown } }) {
  age(65_000);
  delivery.pending.expire();
}
const piWrites = (f: Awaited<ReturnType<typeof fixture>>, writes: string[]) =>
  piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.leaf()}`) });
const replyTo = (frames: ServerMessage[], id: number) => frames.find(frame => (frame.type === "submit-result" || frame.type === "pending-result") && frame.id === id);

// #6961 1: a queue message whose page left the pane while its frame waited is still pinned as any admission is: the
// terminal its lookup confirmed is the one its snapshot shows, or nothing is kept to send later.
unix.each(sendHows)("Pi queue message admitted after its lease was lost never goes to another terminal (%s)", async how => {
  const f = await fixture();
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, block, clients, page } = writer(writes, f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piWrites(f, writes));
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
  const sending = delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "queue" });
  await f.lookupStarted;
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  // the page leaves the pane while its frame waits for the lane; herdr shows another terminal from then on
  delivery.holdPending(owner, "p");
  f.pane.terminal_id = "q";
  lane.resolve();
  await sending;
  const held = delivery.pending.list(owner, "p")[0];
  if (held && how === "send now") {
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: held.id, action: "steer" });
  } else if (held) {
    clients.delete(owner);
    delivery.closeConnection(owner);
    const next = page(resume);
    delivery.attached(next, "p");
    await delivery.pendingFrames.submit(next, { ...frame, id: 2, delivery: "immediate", resend_id: held.id, resend_generation: 0 });
  }
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  expect(replyTo(frames, 1)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// #6961 2: a first message listed before herdr's roster named Pi has no pin, but its admission's lookup confirmed branch A:
// a Send now goes to A only.
unix.each(["switched to B", "still on A"] as const)("First Pi message keeps the branch its admission confirmed while herdr named no agent (%s)", async change => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  let named = false;
  const snapshot = async () => {
    const shot = await f.snapshot();
    return named ? shot : { ...shot, panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot;
  };
  const { delivery, owner, serialize } = writer(writes, snapshot);
  cleanup.push(piWrites(f, writes));
  const first = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  expect(delivery.pending.get(FIRST_MESSAGE_OWNER, "p", first.id)?.message.state).toBe("held");
  if (change === "switched to B") await f.select(f.b);
  named = true;
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: first.id, action: "steer" });
  await serialize("p", () => {});
  expect(writes).toEqual(change === "switched to B" ? [] : ["paste:A", "Enter:A"]);
});

// #6961 3: a page with another resume ID cannot claim the held receipt, and the sender's record expired: the copy kept by
// the message's ID still binds the resend to Pi, so a shell that replaced Pi gets nothing.
unix("Pi resend from a page of another resume ID, after the sender's record expired, refuses once a shell replaced Pi", async () => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, clients, page } = writer(writes, f.snapshot);
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: crypto.randomUUID() });
  cleanup.push(piWrites(f, writes));
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0]!;
  clients.delete(owner);
  delivery.closeConnection(owner);
  expireRecords(delivery);
  f.pane.agent = null;
  f.pane.agent_session = null;
  spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41000, name: "bash", argv: ["bash"] }] });
  const next = page(crypto.randomUUID());
  delivery.attached(next, "p");
  await delivery.pendingFrames.submit(next, { ...frame, id: 2, delivery: "immediate", resend_id: held.id, resend_generation: 0 });
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// #6960: a held copy keeps Send now in the browser after its held receipt (ten minutes) and its record are gone; its pin
// does too.
unix.each(["unchanged", "branch B", "report removed"] as const)("Pi resend of a held copy keeps its pin after its held receipt expired (%s)", async change => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, clients, page } = writer(writes, f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piWrites(f, writes));
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0]!;
  clients.delete(owner);
  delivery.closeConnection(owner);
  age(11 * 60_000);
  delivery.pending.expire();
  if (change === "branch B") await f.select(f.b);
  if (change === "report removed") f.pane.agent_session = null;
  const next = page(resume);
  delivery.attached(next, "p");
  await delivery.pendingFrames.submit(next, { ...frame, id: 2, delivery: "immediate", resend_id: held.id, resend_generation: 0 });
  await serialize("p", () => {});
  expect(writes).toEqual(change === "unchanged" ? ["paste:A", "Enter:A"] : []);
  if (change !== "unchanged") expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// #6960: a PC that knows nothing of a saved copy (its delivery service made anew, as after a restart) never sends it to a Pi.
unix("Pi resend of a held copy this PC never knew is refused while Pi is in front", async () => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP", id: 1, delivery: "immediate",
    resend_id: crypto.randomUUID(), resend_generation: 0 });
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  expect(replyTo(frames, 1)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// #6961 4: a read that timed out before anything was typed is answered as not typed: the page keeps Send now, and the next
// generation is sent.
unix.each(["snapshot", "screen"] as const)("Pi resend whose %s read timed out before anything was typed stays retryable", async step => {
  const f = await fixture();
  let failing = false;
  const timedOut = () => { failing = false; throw new client.HerdrError("timeout", "herdr did not answer"); };
  const snapshot = async () => {
    if (step === "snapshot" && failing) timedOut();
    return f.snapshot();
  };
  const { writes, replies } = await resendHeld(f, () => {
    failing = true;
    if (step === "screen") spyOn(client, "paneRead").mockImplementation(async () => {
      if (failing) timedOut();
      return { text: "" } as Awaited<ReturnType<typeof client.paneRead>>;
    });
  }, snapshot, 2);
  expect(replies.map(reply => reply.ok)).toEqual([false, true]);
  expect(submitNotTyped(replies[0]!.code ?? "")).toBe(true);
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// #6961 r10 H2: herdr answered a snapshot naming the report, but a newer answer reached the send first (pane_not_found). The
// report counted when herdr answered it: the next generation without it holds, and goes once it is back.
unix.each(sendHows.flatMap(how => (["still gone", "back"] as const).map(after => [how, after] as const)))(
  "Pi %s keeps a report herdr answered though a newer empty snapshot reached the send first (%s)", async (how, after) => {
    const f = await fixture();
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let gen = -1, once = false;
    const snapshot = f.snapshot;
    f.snapshot = async () => {
      if (gen !== 0 || once) return snapshot();
      once = true;
      await answered(async () => ({ ...await snapshot(), panes: [{ ...f.pane, agent_session: { ...report } }] }) as unknown as SessionSnapshot);
      return { ...await snapshot(), panes: [] } as unknown as SessionSnapshot;
    };
    const { writes } = await heldSend(f, how, () => { gen = 0; }, undefined, 2, () => {
      gen = 1;
      if (after === "back") f.pane.agent_session = report;
    });
    expect(writes).toEqual(after === "back" ? ["paste:A", "Enter:A"] : []);
  },
);

// #6961 r10 H4: a successor page's Send now arrives before the queued row it continues has moved over to it. What its
// lookup read counts all the same: after an early refusal, the next generation without the report holds.
unix("Pi Send now of a queued row that moves to the successor page during the lane wait keeps its lookup's report", async () => {
  const f = await fixture();
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, block, clients, page } = writer(writes, f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP", id: 1, delivery: "queue" });
  const row = delivery.pending.list(owner, "p")[0]!;
  expect(row.state).toBe("queued");
  clients.delete(owner);
  delivery.closeConnection(owner);
  const next = page(resume);
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  // the successor's Send now arrives first, and only its lookup sees the report; the row moves over while it waits for the lane
  f.pane.agent_session = report;
  const steer = (id: number, generation: number) => delivery.pendingFrames["pending-action"](next, { type: "pending-action", id, pane_id: "p",
    pending_id: row.id, action: "steer", resend_generation: generation });
  const first = steer(2, 0);
  const lookup = f.lookups();
  await f.lookup.mock.results[lookup - 1]?.value;
  f.pane.agent_session = null;
  delivery.attached(next, "p");
  expect(delivery.pending.list(next, "p").map(message => message.id)).toEqual([row.id]);
  // refused early: the process birth cannot be read as the lane opens
  spyOn(birth, "processStartedAtAsync").mockResolvedValue(null);
  lane.resolve();
  await first;
  await serialize("p", () => {});
  expect(replyTo(frames, 2)).toMatchObject({ ok: false });
  spyOn(birth, "processStartedAtAsync").mockResolvedValue(1000);
  await steer(3, 1);
  await serialize("p", () => {});
  expect(writes).toEqual([]);
});

// #6961 r10 MEDIUM: a loss counts from herdr's answer, however late the status projection after it ends: a send that
// arrived after that answer, with the report back, is not held by it.
unix.each(sendHows)("Pi %s: a send arriving after herdr answered a loss is not held by it, however late that snapshot's projection ends", async how => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  let armed = false;
  const stalled = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const snapshot = async (): Promise<SessionSnapshot> => {
    if (!armed) return answered(f.snapshot);
    armed = false;
    // herdr answers without the report; the projection after it ends only once the next send has arrived
    const shot = await answered(async () => ({ ...await f.snapshot(), panes: [{ ...f.pane, agent_session: null }] }) as unknown as SessionSnapshot);
    stalled.resolve();
    await release.promise;
    return shot;
  };
  const writes: string[] = [];
  const { delivery, owner, serialize, clients, page } = writer(writes, snapshot, undefined, true);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piWrites(f, writes));
  const frame = { type: "submit", pane_id: "p", text: "FOLLOWUP", payload: "FOLLOWUP" } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0]!;
  let next = owner;
  if (how === "resend") {
    clients.delete(owner);
    delivery.closeConnection(owner);
    next = page(resume);
    delivery.attached(next, "p");
  }
  const send = (generation: number) => how === "resend"
    ? delivery.pendingFrames.submit(next, { ...frame, id: 2 + generation, delivery: "immediate", resend_id: held.id, resend_generation: generation })
    : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2 + generation, pane_id: "p", pending_id: held.id, action: "steer", resend_generation: generation });
  armed = true;
  const first = send(0);
  await stalled.promise;
  const second = send(1);
  release.resolve();
  await Promise.all([first, second]);
  await serialize("p", () => {});
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// --- review r1 of #6972: admission proof on the message, discarded evidence fails closed, pane log lifecycle ---

/** A first message listed before herdr named Pi, whose admission lookup confirmed branch A. */
async function heldFirst() {
  const f = await fixture();
  f.pane.agent_status = "idle";
  let named = false;
  const writes: string[] = [];
  const snapshot = async () => {
    const shot = await f.snapshot();
    return named ? shot : { ...shot, panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot;
  };
  const w = writer(writes, snapshot);
  cleanup.push(piWrites(f, writes));
  const first = await w.delivery.queueFirstMessage("p", "FIRST", "pi", w.owner.data.connectionId, 41001);
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  expect(first.state).toBe("held");
  const steer = (generation: number) => w.delivery.pendingFrames["pending-action"](w.owner, { type: "pending-action", id: 20 + generation, pane_id: "p",
    pending_id: first.id, action: "steer", resend_generation: generation });
  return { ...w, f, first, steer, writes, name: () => { named = true; } };
}

// #6961 2 (review 1): the first message's admission proof is the message's own: later attempts, other messages, an empty
// snapshot or a saved copy never let a Send now take another branch.
unix.each(["seven earlier refusals", "seven other holds", "one empty snapshot", "saved copy", "branch A stable"] as const)(
  "First Pi message keeps its admission's branch whatever came since (%s)", async mode => {
    const { f, owner, first, delivery, steer, serialize, page, writes, frames, name } = await heldFirst();
    if (mode === "one empty snapshot") await answered(async () => ({ panes: [] }) as unknown as SessionSnapshot);
    if (mode === "seven earlier refusals") for (let attempt = 0; attempt < 7; attempt++) {
      await steer(attempt);
      expect(replyTo(frames, 20 + attempt)).toMatchObject({ ok: false });
    }
    name();
    const frame = { type: "submit", pane_id: "p", text: "FIRST", payload: "FIRST" } as const;
    if (mode === "seven other holds") for (let index = 0; index < 7; index++) {
      await delivery.pendingFrames.submit(owner, { ...frame, text: "other", payload: "other", id: index + 2, delivery: "hold" });
    }
    if (mode !== "branch A stable") await f.select(f.b);
    if (mode === "saved copy") {
      const next = page(crypto.randomUUID());
      await delivery.pendingFrames.submit(next, { ...frame, id: 33, delivery: "immediate", resend_id: first.id, resend_generation: 0 });
    } else await steer(10);
    await serialize("p", () => {});
    expect(writes).toEqual(mode === "branch A stable" ? ["paste:A", "Enter:A"] : []);
  },
);

// Review 2 and 3: evidence the pane's log no longer keeps (an empty snapshot showed the pane gone, or the kept reads
// overflowed, also behind a read asked long before) is unknown to a pin made later: a report in it holds the send.
unix.each(["empty snapshot", "overflow", "overflow behind an old read", "no loss"] as const)(
  "Pi immediate send holds when the log dropped its admission's report before the pin was made (%s)", async mode => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const old = Promise.withResolvers<SessionSnapshot>();
    const oldRead = mode === "overflow behind an old read" ? answered(() => old.promise) : null;
    const { owner, delivery, serialize, block } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const submit = delivery.pendingFrames.submit(owner, { type: "submit", pane_id: "p", text: "FIRST", payload: "FIRST", id: 1, delivery: "immediate" });
    await f.lookupStarted;
    expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (mode === "empty snapshot") await answered(async () => ({ panes: [] }) as unknown as SessionSnapshot);
    if (mode !== "no loss") f.pane.agent_session = null;
    if (mode.startsWith("overflow")) {
      if (oldRead) { old.resolve(await f.snapshot()); await oldRead; }
      for (let read = 0; read < 255; read++) await answered(f.snapshot);
    }
    lane.resolve();
    await submit;
    await serialize("p", () => {});
    expect(writes).toEqual(mode === "no loss" ? ["paste:A", "Enter:A"] : []);
  },
);

// Review 4: a held message pinned by a retryable send of it keeps that pin: the next generation goes to that branch only.
unix.each(["resend, timed out", "resend, agent blocked", "send now, timed out", "resend, branch A kept"] as const)(
  "Pi held message keeps the branch a refused send of it confirmed (%s)", async mode => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, serialize, page, clients, frames } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const resume = crypto.randomUUID();
    owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
    const frame = { type: "submit", pane_id: "p", text: "FIRST", payload: "FIRST" } as const;
    await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
    const held = delivery.pending.list(owner, "p")[0]!;
    expect(held.state).toBe("held");
    f.missing(false);
    let next = owner;
    if (mode.startsWith("resend")) {
      clients.delete(owner);
      delivery.closeConnection(owner);
      next = page(resume);
      delivery.attached(next, "p");
    }
    // the first send is refused only once it pinned the branch it confirmed (a saved copy's send pins before its first screen read)
    let refuse = true;
    spyOn(client, "paneRead").mockImplementation(async () => {
      if (refuse && (mode.startsWith("resend") || delivery.pending.piMessage(held.id)?.piSession)) {
        refuse = false;
        throw new client.HerdrError(mode.includes("blocked") ? "agent_blocked" : "timeout", "no screen");
      }
      return { text: "" } as Awaited<ReturnType<typeof client.paneRead>>;
    });
    const send = async (generation: number) => {
      if (mode.startsWith("resend")) await delivery.pendingFrames.submit(next, { ...frame, id: 2 + generation, delivery: "immediate", resend_id: held.id, resend_generation: generation });
      else await delivery.pendingFrames["pending-action"](next, { type: "pending-action", id: 2 + generation, pane_id: "p", pending_id: held.id, action: "steer", resend_generation: generation });
      await serialize("p", () => {});
    };
    await send(0);
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    if (!mode.endsWith("kept")) await f.select(f.b);
    await send(1);
    expect(writes).toEqual(mode.endsWith("kept") ? ["paste:A", "Enter:A"] : []);
  },
);

// Review 5: a first message whose admission lookup confirmed terminal A, admitted on a snapshot of terminal B, never goes to B.
unix.each(["roster named Pi", "roster named nothing"] as const)("First Pi message admitted on another terminal than its lookup confirmed never goes there (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  let named = mode === "roster named Pi";
  const writes: string[] = [];
  const { delivery, owner, serialize, block } = writer(writes, async () => named ? f.snapshot()
    : { ...await f.snapshot(), panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot);
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push(`${enter ? "Enter" : "paste"}:${f.pane.terminal_id}`) }));
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const queued = delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  await f.lookupStarted;
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  f.pane.terminal_id = "q";
  lane.resolve();
  const first = await queued;
  expect(first.state).toBe("held");
  named = true;
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: first.id, action: "steer" });
  await serialize("p", () => {});
  expect(writes).toEqual([]);
});

// Review 6: a pane ID herdr gives again starts anew: a first message there takes its own branch, not the ended pane's.
unix.each(["shown gone first", "reused at once"] as const)("First Pi message in a reused pane ID goes to its own branch (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  let named = true;
  const writes: string[] = [];
  const { delivery, owner, serialize } = writer(writes, async () => named ? f.snapshot()
    : { ...await f.snapshot(), panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot);
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { type: "submit", pane_id: "p", text: "FIRST", payload: "FIRST", id: 1, delivery: "hold" });
  delivery.holdPendingPane("p", { code: "pane_not_found", message: "gone" });
  delivery.pending.forget("p");
  if (mode === "shown gone first") await answered(async () => ({ panes: [] }) as unknown as SessionSnapshot);
  await f.select(f.b);
  f.pane.terminal_id = "q";
  named = false;
  const first = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "B" } });
  named = true;
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: first.id, action: "steer" });
  await serialize("p", () => {});
  expect(writes).toEqual(["paste:B", "Enter:B"]);
});

// Review 7: a passive snapshot, and another message's receipt check after its Enter, are reads of herdr's report too.
unix.each(["passive snapshot", "receipt check", "none"] as const)("Pi Send now holds when the only sighting was a %s and the report is gone", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const writes: string[] = [];
  const { delivery, owner, serialize } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const frame = { type: "submit", pane_id: "p", text: "FIRST", payload: "FIRST" } as const;
  await delivery.pendingFrames.submit(owner, { ...frame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0]!;
  if (mode === "passive snapshot") {
    f.pane.agent_session = report;
    const sessions = new SessionManager(() => null);
    const shot = await sessions.snapshots({ stopped: false, passive: (s: SessionSnapshot) => s, display: (s: SessionSnapshot) => s } as never).passiveSnapshot();
    expect(shot.panes[0]?.agent_session).toEqual(report);
    f.pane.agent_session = null;
  }
  if (mode === "receipt check") {
    await delivery.pendingFrames.submit(owner, { ...frame, id: 2, text: "SECOND", payload: "SECOND", delivery: "immediate" });
    await serialize("p", () => {});
    expect(writes).toEqual(["paste:A", "Enter:A"]);
    writes.length = 0;
    // only the receipt check's own reads of herdr's record name the report
    f.agentAt = () => ({ ...f.pane, agent_session: report });
    f.lastRead = () => ({ ...f.pane, agent_session: report });
    await delivery.reconcilePiDeliveries("p");
    f.agentAt = () => ({ ...f.pane });
    f.lastRead = () => ({ ...f.pane });
  }
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 3, pane_id: "p", pending_id: held.id, action: "steer" });
  await serialize("p", () => {});
  expect(writes).toEqual(mode === "none" ? ["paste:A", "Enter:A"] : []);
});

// Review 8: herdr moving the pane carries what either ID's reads showed, and a first message's admission, to the new ID.
unix.each(["sighting under the old ID", "sighting under the new ID", "first message, branch A", "first message, branch B"] as const)(
  "Pi Send now after the pane moved keeps the evidence of both IDs (%s)", async mode => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    let named = !mode.startsWith("first");
    const writes: string[] = [];
    const { delivery, owner, serialize } = writer(writes, async () => named ? f.snapshot()
      : { ...await f.snapshot(), panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot);
    cleanup.push(piWrites(f, writes));
    let id: string;
    if (!named) {
      id = (await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001)).id;
      expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
      named = true;
    } else {
      await delivery.pendingFrames.submit(owner, { type: "submit", pane_id: "p", text: "FIRST", payload: "FIRST", id: 1, delivery: "hold" });
      id = delivery.pending.list(owner, "p")[0]!.id;
    }
    const sighting = async () => { f.pane.agent_session = report; await answered(f.snapshot); f.pane.agent_session = null; };
    if (mode === "sighting under the old ID") await sighting();
    f.pane.pane_id = "q";
    if (mode === "sighting under the new ID") await sighting();
    delivery.movePendingPane("p", "q");
    owner.data.attached.set("q", { keepSize: false });
    if (mode === "first message, branch B") await f.select(f.b);
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 3, pane_id: "q", pending_id: id, action: "steer" });
    await serialize("q", () => {});
    expect(writes).toEqual(mode === "first message, branch A" ? ["paste:A", "Enter:A"] : []);
  },
);

// --- review r2 of #6972 (Codex replays): admissions by message order, held receipts keep pins, moves and evictions ---

const firstFrame = { type: "submit", pane_id: "p", text: "FIRST", payload: "FIRST" } as const;
const goneAll = () => answered(async () => ({ panes: [] }) as unknown as SessionSnapshot);

// H1: an old first message's launch read that ends after its pane ID was reused takes nothing of the new message's proof.
unix.each(["old read pending", "old read finished"] as const)("First Pi message on a reused pane ID keeps its own admission (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  f.pane.terminal_id = "old";
  let named = false, calls = 0;
  const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const snapshot = async () => {
    const shot = await f.snapshot();
    const answer = named ? shot : { ...shot, panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot;
    if (++calls === 2) { reading.resolve(); await release.promise; }
    return answer;
  };
  const writes: string[] = [];
  const { delivery, owner, serialize } = writer(writes, snapshot);
  cleanup.push(piWrites(f, writes));
  const old = await delivery.queueFirstMessage("p", "OLD", "pi", owner.data.connectionId, 41001);
  expect(old.state).toBe("held");
  await reading.promise;
  await f.lookup.mock.results[0]?.value;
  if (mode === "old read finished") { release.resolve(); await serialize("p", () => {}); }
  delivery.holdPendingPane("p", { code: "pane_not_found", message: "gone" });
  delivery.pending.forget("p");
  await goneAll();
  f.pane.terminal_id = "new";
  await f.select(f.a);
  const next = delivery.queueFirstMessage("p", "NEW", "pi", owner.data.connectionId, 41001);
  await Promise.resolve();
  expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
  release.resolve();
  const second = await next;
  expect(second.state).toBe("held");
  await serialize("p", () => {});
  named = true;
  await f.select(f.b);
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 3, pane_id: "p", pending_id: second.id, action: "steer" });
  await serialize("p", () => {});
  expect(writes).toEqual([]);
});

// H1: two first-message requests for one pane, the second refused (one first message per pane): the first keeps its own branch.
unix("First Pi message keeps its own admission when a second request for the pane overlaps it", async () => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  let named = false;
  const writes: string[] = [];
  const { delivery, owner, serialize, block } = writer(writes, async () => named ? f.snapshot()
    : { panes: [{ ...f.pane, agent: null, agent_session: null }] } as unknown as SessionSnapshot);
  cleanup.push(piWrites(f, writes));
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const call = (text: string) => delivery.queueFirstMessage("p", text, "pi", owner.data.connectionId, 41001);
  const first = call("FIRST");
  await f.lookupStarted;
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  await f.select(f.b);
  const second = call("NEXT");
  await Promise.resolve();
  expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "B" } });
  lane.resolve();
  const [listed, refused] = await Promise.all([first, second.catch((error: { code?: string }) => error)]);
  await serialize("p", () => {});
  expect((refused as { code?: string }).code).toBe("pending_limit");
  named = true;
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 30, pane_id: "p", pending_id: (listed as { id: string }).id, action: "steer" });
  await serialize("p", () => {});
  expect(writes).toEqual([]);
});

// H2: the held receipt a resend claimed keeps the pin that resend made, also once 1024 other Pi messages pushed the
// message's own copy out.
unix.each(["timeout then evict", "no churn"] as const)("Pi held receipt keeps the pin a refused resend made (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  f.missing(true);
  const writes: string[] = [];
  const { delivery, owner, serialize, page, clients, frames } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
  const held = delivery.pending.list(owner, "p")[0]!;
  expect(held.state).toBe("held");
  f.missing(false);
  clients.delete(owner);
  delivery.closeConnection(owner);
  expireRecords(delivery);
  const next = page(resume);
  delivery.attached(next, "p");
  const noise = page(crypto.randomUUID());
  noise.data.attached.set("q", { keepSize: false });
  spyOn(client, "paneRead").mockRejectedValueOnce(new client.HerdrError("timeout", "no screen"));
  const retry = async (generation: number) => {
    await delivery.pendingFrames.submit(next, { ...firstFrame, id: generation + 2, resend_generation: generation, delivery: "immediate", resend_id: held.id });
    await serialize("p", () => {});
  };
  await retry(0);
  expect(replyTo(frames, 2)).toMatchObject({ ok: false });
  expect(writes).toEqual([]);
  expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (mode === "timeout then evict") for (let index = 0; index < 1024; index++) {
    const row = delivery.pending.enqueue(noise, "q", 100 + index, "other", null, { agent: "pi", terminalId: "other", session: null }, true);
    expect(delivery.pending.discard(row)).toBe(true);
  }
  await f.select(f.b);
  await retry(1);
  expect(writes).toEqual([]);
});

// H3: a resend's pin made while herdr moves the pane follows the pane under its new ID: a loss read there holds the next one.
unix.each(["loss during retry", "stable"] as const)("Pi resend pinned while the pane moves follows its new ID (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  f.missing(true);
  const writes: string[] = [];
  const { delivery, owner, serialize, frames, clients, page } = writer(writes, f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
  const id = delivery.pending.list(owner, "p")[0]!.id;
  clients.delete(owner);
  delivery.closeConnection(owner);
  const next = page(resume);
  delivery.attached(next, "p");
  f.missing(false);
  const lock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>(), snapshotSeen = Promise.withResolvers<void>();
  let reads = 0;
  spyOn(client, "paneProcessInfo").mockImplementation(async () => {
    if (++reads === 2) snapshotSeen.resolve();
    return { pane_id: "p", shell_pid: 41000, foreground_processes: [...f.front] };
  });
  f.after = async call => { if (call === 2) { reached.resolve(); await lock.promise; } };
  const send = (generation: number) => delivery.pendingFrames.submit(next, { ...firstFrame, pane_id: generation ? "q" : "p", id: 2 + generation,
    delivery: "immediate", resend_id: id, resend_generation: generation });
  const attempt = send(0);
  await reached.promise;
  await snapshotSeen.promise;
  await Promise.resolve();
  f.pane.pane_id = "q";
  delivery.movePendingPane("p", "q");
  next.data.attached.delete("p");
  next.data.attached.set("q", { keepSize: false, receiptResumeId: resume });
  lock.resolve();
  await attempt;
  await serialize("p", () => {});
  expect(replyTo(frames, 2)).toMatchObject({ ok: false });
  expect(writes).toEqual([]);
  expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (mode === "loss during retry") {
    const lane = Promise.withResolvers<void>(), ask = f.lookups() + 1;
    const blocked = serialize("q", () => lane.promise);
    f.pane.agent_session = report;
    const retry = send(1);
    await Promise.resolve();
    expect(await f.lookup.mock.results[ask - 1]?.value).toMatchObject({ selection: { leaf: "A" } });
    f.pane.agent_session = null;
    lane.resolve();
    await blocked;
    await retry;
  } else {
    f.pane.agent_session = report;
    await answered(f.snapshot);
    await send(1);
  }
  await serialize("q", () => {});
  expect(writes).toEqual(mode === "stable" ? ["paste:A", "Enter:A"] : []);
});

// H4: a pane's log dropped past the ended panes kept still counts for a send that pins it later.
unix.each([63, 64, 80])("Pi immediate send holds when its pane's log ended with %d other panes before the pin", async others => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, serialize, block } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const submitted = delivery.pendingFrames.submit(owner, { ...firstFrame, id: 90, delivery: "immediate" });
  await f.lookupStarted;
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  f.pane.agent_session = null;
  const neighbours = Array.from({ length: others }, (_, index) => ({ pane_id: "neighbour-" + index, agent_session: null }));
  await answered(async () => ({ panes: [{ ...f.pane }, ...neighbours] }) as unknown as SessionSnapshot);
  await goneAll();
  lane.resolve();
  await submitted;
  await serialize("p", () => {});
  expect(writes).toEqual([]);
});

// M2: an answer herdr gives for a pane ID's previous terminal, asked before a send of the new one arrived, is not judged for it.
unix.each(["before pin", "after pin", "after pin, same report"] as const)("Pi send on a reused pane ID ignores a stale passive answer (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, serialize } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const old = Promise.withResolvers<SessionSnapshot>();
  spyOn(client, "sessionSnapshot").mockImplementationOnce(() => old.promise);
  const sessions = new SessionManager(() => null);
  const prior = sessions.snapshots({ stopped: false, passive: (s: SessionSnapshot) => s, display: (s: SessionSnapshot) => s } as never).passiveSnapshot();
  const oldReport = mode === "after pin, same report" ? f.pane.agent_session : { ...f.pane.agent_session!, value: f.path + ".old" };
  const oldShot = { panes: [{ ...f.pane, terminal_id: "old", agent_session: oldReport }] } as unknown as SessionSnapshot;
  await goneAll();
  f.pane.terminal_id = "new";
  const answer = async () => { old.resolve(oldShot); expect((await prior).panes[0]?.terminal_id).toBe("old"); };
  let called = 0;
  if (mode === "before pin") await answer();
  else spyOn(client, "paneRead").mockImplementationOnce(async () => { called++; await answer(); return { text: "" } as Awaited<ReturnType<typeof client.paneRead>>; });
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "immediate" });
  await serialize("p", () => {});
  expect(called).toBe(mode === "before pin" ? 0 : 1);
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// --- review r3 of #6972 (Codex replays): proofs on the request, one shared held identity, moves that always end ---

// HIGH 1 / variant H1 / MEDIUM 1: a first message's admission proof belongs to its request until the message is listed:
// nothing that happens to the pane meanwhile (an empty or passive empty snapshot, a move, other requests) takes it.
unix.each(["none", "empty", "passive empty", "move", "stale failed", "stale failed, then empty", "four more for the pane", "three more for the pane",
  "256 other panes", "255 other panes"] as const)("First Pi message admitted on another terminal keeps its request's proof until listed (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  f.pane.terminal_id = "original";
  const writes: string[] = [];
  let fail = false;
  const { delivery, owner, serialize, block } = writer(writes, async () => {
    if (fail) throw new client.HerdrError("timeout", "snapshot timed out");
    return f.snapshot();
  });
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push((enter ? "Enter:" : "paste:") + f.pane.terminal_id + ":" + f.leaf()) }));
  const first = () => delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  if (mode.startsWith("stale failed")) {
    fail = true;
    f.missing(true);
    expect(await first().catch((error: { code?: string }) => error)).toMatchObject({ code: "timeout" });
    await f.lookup.mock.results[0]?.value;
    fail = false;
    f.missing(false);
    if (mode.endsWith("then empty")) await goneAll();
  }
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const index = f.lookups(), result = first();
  await Promise.resolve();
  expect(await f.lookup.mock.results[index]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (mode === "empty") await goneAll();
  if (mode === "passive empty") {
    spyOn(client, "sessionSnapshot").mockResolvedValueOnce({ panes: [] } as unknown as SessionSnapshot);
    const shot = await new SessionManager(() => null).snapshots({ stopped: false, passive: (s: SessionSnapshot) => s, display: (s: SessionSnapshot) => s } as never).passiveSnapshot();
    expect(shot.panes).toEqual([]);
  }
  if (mode === "move") delivery.movePendingPane("p", "q");
  f.pane.terminal_id = "replacement";
  await f.select(f.b);
  const others: Array<Promise<unknown>> = [];
  if (mode.endsWith("for the pane") || mode.endsWith("other panes")) {
    const many = mode.endsWith("other panes"), count = mode.startsWith("four") ? 4 : mode.startsWith("three") ? 3 : mode.startsWith("256") ? 256 : 255;
    for (let request = 0; request < count; request++) {
      if (many) f.lookup.mockResolvedValueOnce(null);
      others.push(delivery.queueFirstMessage(many ? "other-" + request : "p", "NEXT", "pi", owner.data.connectionId, 41001).catch((error: { code?: string }) => error.code));
    }
    await Promise.resolve();
    if (!many) expect(await f.lookup.mock.results[index + 1]?.value).toMatchObject({ selection: { leaf: "B" } });
  }
  lane.resolve();
  const row = await result.catch((error: { code?: string }) => { if (error.code !== "pending_target_changed") throw error; return null; });
  await Promise.all(others);
  if (row) {
    await serialize("p", () => {});
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", action: "steer", pending_id: row.id });
    await serialize("p", () => {});
  }
  expect(writes).toEqual([]);
});

// MEDIUM 1: a request that died takes its proof along: the next first message in the pane ID, on a new terminal, goes to its own branch.
unix.each(["timeout", "timeout, then empty", "no earlier request", "timeout, roster named", "timeout, pane not closed"] as const)(
  "First Pi message after a failed request in its pane ID goes to its own branch (%s)", async mode => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.pane.terminal_id = "old";
    let named = mode === "timeout, roster named", fail = true;
    const writes: string[] = [];
    const { delivery, owner, serialize } = writer(writes, async () => {
      if (fail) throw new client.HerdrError("timeout", "no snapshot yet");
      return named ? f.snapshot() : { panes: [{ ...f.pane, agent: null, agent_session: null }] } as unknown as SessionSnapshot;
    });
    cleanup.push(piWrites(f, writes));
    const first = () => delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    if (mode !== "no earlier request") {
      expect(await first().catch((error: { code?: string }) => error)).toMatchObject({ code: "timeout" });
      expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
      if (mode !== "timeout, pane not closed") {
        delivery.holdPendingPane("p", { code: "pane_not_found", message: "gone" });
        delivery.pending.forget("p");
      }
      if (mode === "timeout, then empty") await goneAll();
    }
    fail = false;
    f.pane.terminal_id = "new";
    await f.select(f.b);
    const lookups = f.lookups(), row = await first();
    expect(await f.lookup.mock.results[lookups]?.value).toMatchObject({ selection: { leaf: "B" } });
    await serialize("p", () => {});
    named = true;
    if (!writes.length) await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", action: "steer", pending_id: row.id });
    await serialize("p", () => {});
    expect(writes).toEqual(["paste:B", "Enter:B"]);
  },
);

// HIGH 2: herdr moving a pane away and back while a send waits for its lane ends; the send is answered.
unix.each(["round trip", "before send", "no move"] as const)("Pi immediate send is answered when the pane moved away and back meanwhile (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, serialize, block, frames } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const round = () => {
    f.pane.pane_id = "q";
    delivery.movePendingPane("p", "q");
    f.pane.pane_id = "p";
    delivery.movePendingPane("q", "p");
  };
  if (mode === "before send") round();
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const attempt = delivery.pendingFrames.submit(owner, { ...firstFrame, id: 91, delivery: "immediate" });
  await f.lookupStarted;
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (mode === "round trip") round();
  lane.resolve();
  await attempt;
  await serialize("p", () => {});
  expect(replyTo(frames, 91)).toBeDefined();
});

// Variant H3: a pane's moves the log no longer knows (many others since, or another move out of the same ID) hold a send
// pinned across them rather than letting it follow the wrong ID.
unix.each(["63 other moves", "64 other moves", "128 other moves", "an earlier move out of the new ID", "chronological", "the old ID moved again"] as const)(
  "Pi resend pinned while the pane moves holds after its report is lost (%s)", async variant => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, serialize, frames, clients, page } = writer(writes, f.snapshot);
    const resume = crypto.randomUUID();
    owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
    cleanup.push(piWrites(f, writes));
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const id = delivery.pending.list(owner, "p")[0]!.id;
    clients.delete(owner);
    delivery.closeConnection(owner);
    const next = page(resume);
    delivery.attached(next, "p");
    f.missing(false);
    const lock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>(), snapshotSeen = Promise.withResolvers<void>();
    let reads = 0;
    spyOn(client, "paneProcessInfo").mockImplementation(async () => {
      if (++reads === 2) snapshotSeen.resolve();
      return { pane_id: "p", shell_pid: 41000, foreground_processes: [...f.front] };
    });
    f.after = async call => { if (call === 2) { reached.resolve(); await lock.promise; } };
    const send = (generation: number) => delivery.pendingFrames.submit(next, { ...firstFrame, pane_id: generation ? "q" : "p", id: 2 + generation,
      delivery: "immediate", resend_id: id, resend_generation: generation });
    const attempt = send(0);
    await reached.promise;
    await snapshotSeen.promise;
    await Promise.resolve();
    if (variant === "an earlier move out of the new ID") delivery.movePendingPane("q", "other");
    f.pane.pane_id = "q";
    delivery.movePendingPane("p", "q");
    next.data.attached.delete("p");
    next.data.attached.set("q", { keepSize: false, receiptResumeId: resume });
    if (variant === "the old ID moved again") delivery.movePendingPane("p", "other");
    const others = Number.parseInt(variant, 10);
    for (let move = 0; move < (Number.isNaN(others) ? 0 : others); move++) delivery.movePendingPane("other-" + move, "dest-" + move);
    lock.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    const lane = Promise.withResolvers<void>(), ask = f.lookups() + 1;
    const blocked = serialize("q", () => lane.promise);
    f.pane.agent_session = report;
    const retry = send(1);
    await Promise.resolve();
    expect(await f.lookup.mock.results[ask - 1]?.value).toMatchObject({ selection: { leaf: "A" } });
    f.pane.agent_session = null;
    lane.resolve();
    await blocked;
    await retry;
    await serialize("q", () => {});
    expect(writes).toEqual([]);
  },
);

// Variant H2: a resend from another browser pins the held message itself: the original browser's live receipt carries that
// pin also once the message's own copy was pushed out.
unix.each(["same browser", "another browser", "another browser, no eviction", "another browser, branch kept"] as const)(
  "Pi held receipt shares the pin any resend of its message made (%s)", async variant => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, serialize, page, clients, frames } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const resume = crypto.randomUUID();
    owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const held = delivery.pending.list(owner, "p")[0]!;
    f.missing(false);
    clients.delete(owner);
    delivery.closeConnection(owner);
    expireRecords(delivery);
    const next = page(resume);
    delivery.attached(next, "p");
    const otherPage = page(crypto.randomUUID());
    delivery.attached(otherPage, "p");
    const noise = page(crypto.randomUUID());
    noise.data.attached.set("q", { keepSize: false });
    spyOn(client, "paneRead").mockRejectedValueOnce(new client.HerdrError("timeout", "no screen"));
    const retry = async (generation: number) => {
      await delivery.pendingFrames.submit(generation === 0 && variant.startsWith("another") ? otherPage : next,
        { ...firstFrame, id: generation + 2, resend_generation: generation, delivery: "immediate", resend_id: held.id });
      await serialize("p", () => {});
    };
    await retry(0);
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (!variant.endsWith("no eviction")) for (let index = 0; index < 1024; index++) {
      const row = delivery.pending.enqueue(noise, "q", 100 + index, "other", null, { agent: "pi", terminalId: "other", session: null }, true);
      expect(delivery.pending.discard(row)).toBe(true);
    }
    delivery.attached(next, "p");
    if (!variant.endsWith("branch kept")) await f.select(f.b);
    await retry(1);
    expect(writes).toEqual(variant.endsWith("branch kept") ? ["paste:A", "Enter:A"] : []);
  },
);

// --- review r4 of #6972 (Codex replays): one proof per request, first-message exception only for it, moves by terminal ---

/** Two create requests through AgentController.open, their launches held until released. */
async function openings(delivery: ReturnType<typeof writer>["delivery"], requester: string, agentStarted = true) {
  const { AgentController } = await import("./agent-controller.ts");
  const sessions = new SessionManager(() => "same-daemon");
  sessions.create = (async () => ({ pane_id: "p" })) as never;
  const controller = new AgentController({} as never, sessions);
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()], finished = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let calls = 0;
  controller.launch = (async () => {
    const index = calls++;
    started[index]!.resolve();
    await finished[index]!.promise;
    return { agent_started: agentStarted };
  }) as never;
  const open = (text: string) => controller.open({} as never, { kind: "pi" } as never, { text, requester, ask: delivery.askFirstMessage, queue: delivery.queueFirstMessage } as never) as
    Promise<{ first_message: { id: string; error?: { code: string } } }>;
  return { open, started, finished };
}

// HIGH 1 / MEDIUM 2: overlapping create requests for one pane ID: each first message keeps the proof of its own lookup.
unix.each(["closed", "listed", "single", "closed, branch kept"] as const)("First Pi message of overlapping create requests keeps its own request's proof (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  f.pane.terminal_id = "old";
  const writes: string[] = [];
  const stable = mode.endsWith("kept");
  let named = !stable && mode !== "listed";
  const { delivery, owner, serialize, block } = writer(writes, () => named ? f.snapshot()
    : Promise.resolve({ panes: [{ ...f.pane, agent: null, agent_session: null }] } as unknown as SessionSnapshot));
  const { open, started, finished } = await openings(delivery, owner.data.connectionId);
  const previous = open("PREVIOUS");
  await started[0]!.promise;
  if (mode === "listed") delivery.movePendingPane("p", "q");
  else {
    delivery.holdPendingPane("p", { code: "pane_not_found", message: "closed" });
    delivery.pending.forget("p");
    await goneAll();
  }
  const overlap = mode !== "single";
  const next = overlap ? open("FIRST") : null;
  if (next) await started[1]!.promise;
  f.missing(!stable);
  finished[0]!.resolve();
  const earlier = await previous;
  if (mode === "listed") {
    await serialize("p", () => {});
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 1, pane_id: "p", action: "discard", pending_id: earlier.first_message.id });
  } else expect(earlier.first_message.error?.code).toBe("pane_not_found");
  const pendingOpen = next ?? open("FIRST");
  await started[1]!.promise;
  f.missing(false);
  f.pane.terminal_id = "original";
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const index = f.lookup.mock.calls.length;
  finished[1]!.resolve();
  for (let turn = 0; turn < 30 && !f.lookup.mock.results[index]; turn++) await Promise.resolve();
  expect(await f.lookup.mock.results[index]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (!stable) {
    f.pane.terminal_id = "new";
    await f.select(f.b);
  }
  named = !stable;
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push((enter ? "Enter:" : "paste:") + f.pane.terminal_id + ":" + f.leaf()) }));
  lane.resolve();
  const receipt = (await pendingOpen).first_message;
  if (!receipt.error || stable) {
    await serialize("p", () => {});
    named = true;
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", action: "steer", pending_id: receipt.id });
    await serialize("p", () => {});
  }
  expect(writes).toEqual(stable ? ["paste:original:A", "Enter:original:A"] : []);
});

// HIGH 3: an ordinary agent-only queue or hold frame refuses a changed target even while a create request for the pane is
// still launching: the first-message exception is the first message's alone.
unix.each(["hold", "queue", "hold, nothing launching", "hold, unchanged"] as const)("Pi agent-only %s frame refuses a changed target while a launch is under way", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  f.pane.terminal_id = "original";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize, block } = writer(writes, () => f.snapshot());
  // the launch under way leaves no first message of its own (the agent did not start), as in the review's replay
  const { open, started, finished } = await openings(delivery, owner.data.connectionId, false);
  const other = mode.includes("nothing launching") ? null : open("IN FLIGHT");
  if (other) await started[0]!.promise;
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const attempt = delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, agent_only: true, delivery: mode.startsWith("queue") ? "queue" : "hold" });
  await f.lookupStarted;
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  cleanup.push(piHandoff(f.path, { attach: async () => {}, write: enter => writes.push((enter ? "Enter:" : "paste:") + f.pane.terminal_id + ":" + f.leaf()) }));
  if (!mode.endsWith("unchanged")) {
    f.pane.terminal_id = "replacement";
    await f.select(f.b);
  }
  lane.resolve();
  await attempt;
  await serialize("p", () => {});
  finished[0]!.resolve();
  await other;
  const row = delivery.pending.list(owner, "p")[0];
  if (row) {
    await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", action: "steer", pending_id: row.id });
    await serialize("p", () => {});
  }
  if (mode.endsWith("unchanged")) expect(writes).toEqual(["paste:original:A", "Enter:original:A"]);
  else {
    expect(writes).toEqual([]);
    expect(replyTo(frames, 1)).toMatchObject({ ok: false, code: "pending_target_changed" });
  }
});

// MEDIUM 4, then review r13: a send under way while herdr moves any pane is held (Known limits); sending again delivers.
unix.each(["once", "twice", "thrice", "earlier", "65 others", "held message, thrice"] as const)("Pi send under way across other panes' moves is held once, then delivers (%s)", async mode => {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, serialize, block } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const moves = () => {
    if (mode === "65 others") { for (let move = 0; move < 65; move++) delivery.movePendingPane("x-" + move, "y-" + move); return; }
    delivery.movePendingPane("q", "r");
    if (mode === "once") return;
    delivery.movePendingPane("r", "q");
    if (mode === "twice") return;
    delivery.movePendingPane("q", "r");
  };
  if (mode === "earlier") moves();
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const attempt = delivery.pendingFrames.submit(owner, { ...firstFrame, id: 91, delivery: mode.startsWith("held") ? "hold" : "immediate" });
  await f.lookupStarted;
  expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (mode !== "earlier") moves();
  lane.resolve();
  await attempt;
  await serialize("p", () => {});
  if (mode !== "earlier") expect(writes).toEqual([]);
  const row = delivery.pending.list(owner, "p")[0];
  if (row) await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 92, pane_id: "p", action: "steer", pending_id: row.id });
  else if (mode !== "earlier") await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 92, delivery: "immediate" });
  await serialize("p", () => {});
  expect(writes).toEqual(["paste:A", "Enter:A"]);
});

// --- review r5 of #6972 (Codex replays): a pin that crossed a move is judged on every read of the pane's new ID ---

// A held message whose saved copy's first resend was refused while herdr moved the pane p -> q: the next one goes only if
// what herdr reads at q, from the move on (also a read asked before it, answered after), still shows the pinned report.
unix.each(["move", "empty before", "empty after", "empty after, stable", "empty then roster", "roster then move", "two moves", "stale destination twice",
  "stale destination twice, roster", "new occupant before move", "stale snapshot after move", "stale snapshot before move",
  "stale snapshot after move, roster", "late get after move", "late get before move", "late get after move, roster", "late get after move, stable",
  "stale snapshot after move, changed path", "empty after, changed path", "move, changed path", "stale snapshot after move, branch B",
  "empty after, branch B", "move, branch B", "move, late empty", "move, stable", "empty after, late roster", "empty after, reportless", "move, reportless"] as const)(
  "Pi resend after its pane moved is judged on the new ID's reads (%s)", async variant => {
    const stable = variant.endsWith("stable") || variant.endsWith("reportless");
    const oldRead = Promise.withResolvers<void>();
    const oldRecord = { pane_id: "q", terminal_id: "old", agent: "claude", agent_session: null, agent_status: "idle", tab_id: "t", workspace_id: "w", focused: true, revision: 1 } as unknown as HerdrPane;
    let oldLookup: Promise<unknown> | undefined;
    if (variant.startsWith("late get")) {
      const get = spyOn(client, "agentGet").mockImplementationOnce(async id => { expect(id).toBe("q"); await oldRead.promise; return oldRecord as never; });
      oldLookup = piTargets.piTarget("q");
      expect(get).toHaveBeenCalledTimes(1);
      get.mockRestore();
    }
    const f = await fixture();
    f.pane.agent_status = "idle";
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, serialize, frames, clients, page } = writer(writes, f.snapshot);
    const resume = crypto.randomUUID();
    owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
    cleanup.push(piWrites(f, writes));
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const id = delivery.pending.list(owner, "p")[0]!.id;
    clients.delete(owner);
    delivery.closeConnection(owner);
    const next = page(resume);
    delivery.attached(next, "p");
    f.missing(false);
    const lock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>(), snapshotSeen = Promise.withResolvers<void>();
    let reads = 0;
    spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
      if (++reads === 2) snapshotSeen.resolve();
      return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
    });
    f.after = async call => { if (call === 2) { reached.resolve(); await lock.promise; } };
    const change = (from: string, to: string) => {
      f.pane.pane_id = to;
      delivery.movePendingPane(from, to);
      next.data.attached.delete(from);
      next.data.attached.set(to, { keepSize: false, receiptResumeId: resume });
    };
    const send = (generation: number) => delivery.pendingFrames.submit(next, { ...firstFrame, pane_id: generation ? "q" : "p", id: 2 + generation,
      delivery: "immediate", resend_id: id, resend_generation: generation });
    const oldP = { ...f.pane };
    if (variant.startsWith("stale snapshot") || variant === "move, late empty") oldLookup = answered(async () => {
      await oldRead.promise;
      return { panes: variant === "move, late empty" ? [] : [oldP, oldRecord] } as unknown as SessionSnapshot;
    });
    const attempt = send(0);
    await reached.promise;
    await snapshotSeen.promise;
    await Promise.resolve();
    if (variant === "empty before") await goneAll();
    const shot = (pane: string, terminal: string) => answered(async () => ({ panes: [{ ...f.pane, pane_id: pane, terminal_id: terminal, agent_session: null }] }) as unknown as SessionSnapshot);
    if (variant === "roster then move") await shot("q", "p");
    if (variant === "new occupant before move") await shot("p", "different");
    if (variant.startsWith("stale destination")) await answered(async () => ({ panes: [{ ...f.pane }, { ...oldRecord, pane_id: "intermediate" }] }) as unknown as SessionSnapshot);
    const beforeMove = variant.endsWith("before move");
    if (oldLookup && beforeMove) { oldRead.resolve(); await oldLookup; }
    if (variant.startsWith("stale destination") || variant === "two moves") { change("p", "intermediate"); change("intermediate", "q"); } else change("p", "q");
    if (variant.startsWith("empty after") || variant === "empty then roster") await goneAll();
    if (oldLookup && !beforeMove) { oldRead.resolve(); await oldLookup; }
    if (variant.endsWith(", roster") || variant === "empty then roster") await answered(f.snapshot);
    lock.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (variant.endsWith("late roster")) await answered(f.snapshot);
    const lane = Promise.withResolvers<void>(), ask = f.lookups() + 1;
    const blocked = serialize("q", () => lane.promise);
    f.pane.agent_session = variant.endsWith("reportless") ? null : report;
    const retry = send(1);
    await Promise.resolve();
    expect(await f.lookup.mock.results[ask - 1]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (!stable) f.pane.agent_session = null;
    if (variant.endsWith("changed path")) {
      f.pane.agent_session = { ...report, value: f.path + ".other" };
      f.reportless = call => call > ask;
    }
    if (variant.endsWith("branch B")) await f.select(f.b);
    lane.resolve();
    await blocked;
    await retry;
    await serialize("q", () => {});
    expect(writes).toEqual(stable ? ["paste:A", "Enter:A"] : []);
  },
);

// --- review r6 of #6972 (Codex replays): moves kept while a send that arrived before them may pin; reused IDs ---

type MovedHarness = { f: Awaited<ReturnType<typeof fixture>>; delivery: ReturnType<typeof writer>["delivery"]; report: NonNullable<HerdrPane["agent_session"]> };
/** A held message whose saved copy's first resend is refused while herdr moves its pane p -> q; \`between\` runs after the move. */
async function movedResend(between: (h: MovedHarness) => Promise<void>, options: { snapshot?: (f: MovedHarness["f"]) => () => Promise<SessionSnapshot>;
  reportless?: boolean; beforeMove?: (h: MovedHarness) => Promise<void> } = {}) {
  const f = await fixture();
  f.pane.agent_status = "idle";
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  f.missing(true);
  const writes: string[] = [];
  const { delivery, owner, serialize, frames, clients, page } = writer(writes, options.snapshot?.(f) ?? f.snapshot);
  const resume = crypto.randomUUID();
  owner.data.attached.set("p", { keepSize: false, receiptResumeId: resume });
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
  const id = delivery.pending.list(owner, "p")[0]!.id;
  clients.delete(owner);
  delivery.closeConnection(owner);
  const next = page(resume);
  delivery.attached(next, "p");
  f.missing(false);
  const lock = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>(), snapshotSeen = Promise.withResolvers<void>();
  let reads = 0;
  spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
    if (++reads === 2) snapshotSeen.resolve();
    return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
  });
  f.after = async call => { if (call === 2) { reached.resolve(); await lock.promise; } };
  const send = (generation: number) => delivery.pendingFrames.submit(next, { ...firstFrame, pane_id: generation ? "q" : "p", id: 2 + generation,
    delivery: "immediate", resend_id: id, resend_generation: generation });
  const attempt = send(0);
  await reached.promise;
  await snapshotSeen.promise;
  await Promise.resolve();
  const harness = { f, delivery, report };
  await options.beforeMove?.(harness);
  f.pane.pane_id = "q";
  delivery.movePendingPane("p", "q");
  next.data.attached.delete("p");
  next.data.attached.set("q", { keepSize: false, receiptResumeId: resume });
  await between(harness);
  lock.resolve();
  await attempt;
  await serialize("p", () => {});
  expect(replyTo(frames, 2)).toMatchObject({ ok: false });
  expect(writes).toEqual([]);
  expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
  const lane = Promise.withResolvers<void>(), ask = f.lookups() + 1;
  const blocked = serialize("q", () => lane.promise);
  f.pane.agent_session = options.reportless ? null : report;
  const retry = send(1);
  await Promise.resolve();
  expect(await f.lookup.mock.results[ask - 1]?.value).toMatchObject({ selection: { leaf: "A" } });
  return {
    writes,
    /** what herdr shows once the retry confirmed A (\`change\`), then the retry's outcome */
    finish: async (variant: string, stable: boolean, change: () => Promise<unknown> | void = () => {}) => {
      await change();
      if (!stable) f.pane.agent_session = null;
      if (variant.endsWith("changed path")) {
        f.pane.agent_session = { ...report, value: f.path + ".other" };
        f.reportless = call => call > ask;
      }
      if (variant.endsWith("branch B")) await f.select(f.b);
      lane.resolve();
      await blocked;
      await retry;
      await serialize("q", () => {});
    },
  };
}
const otherMoves = (delivery: MovedHarness["delivery"], count: number) => { for (let move = 0; move < count; move++) delivery.movePendingPane("x" + move, "y" + move); };

// herdr gives the old ID p to a new pane, which moves away again, with many other moves after; or a snapshot asked before
// the move answers after it with p's new occupant: the moved pin still follows its own pane to q, and only q's reads count
unix.each(["reuse 62", "reuse 62, changed path", "reuse 62, stable", "reuse 62, branch B", "reuse 63", "reuse 63, changed path", "reuse 63, stable",
  "reuse 63, branch B", "reuse 64", "reuse 64, changed path", "reuse 64, stable", "reuse 64, branch B", "late reused, stable", "late reused before, stable",
  "late reused, reportless", "late reused before, reportless", "unrelated after move, stable", "not reused, stable", "not reused"] as const)(
  "Pi resend after its pane moved follows it past a reused ID and other moves (%s)", async variant => {
    const stable = variant.endsWith("stable") || variant.endsWith("reportless");
    const late = Promise.withResolvers<void>();
    let lateAnswer: Promise<unknown> = Promise.resolve();
    const occupant = ({ f, report }: MovedHarness) => ({ ...f.pane, pane_id: "p", terminal_id: "new", agent_session: { ...report, value: f.path + ".different" } });
    const h = await movedResend(async harness => {
      const { f, delivery } = harness;
      if (variant.startsWith("reuse")) {
        await answered(async () => ({ panes: [{ ...f.pane }, occupant(harness)] }) as unknown as SessionSnapshot);
        delivery.movePendingPane("p", "r");
        otherMoves(delivery, Number.parseInt(variant.slice(6), 10));
      }
      if (variant.startsWith("not reused") || variant.startsWith("unrelated")) otherMoves(delivery, 64);
      if (variant.startsWith("late reused before")) { late.resolve(); await lateAnswer; }
    }, {
      reportless: variant.endsWith("reportless"),
      beforeMove: async harness => {
        if (variant.startsWith("late reused")) lateAnswer = answered(async () => {
          await late.promise;
          return { panes: [{ ...harness.f.pane }, occupant(harness)] } as unknown as SessionSnapshot;
        });
      },
    });
    await h.finish(variant, stable, async () => { late.resolve(); await lateAnswer; });
    // a late answer from before the move, about whatever is in the old ID now, counts for the message's pin from its first send
    // on and holds a retry that arrived before it answered (Known limits)
    expect(h.writes).toEqual(stable && !variant.startsWith("late reused,") ? ["paste:A", "Enter:A"] : []);
  },
);

// herdr shows p's new occupant, which moves to r, and a third pane moving back and forth many times; or a snapshot asked
// before the move answers after it with the new occupant naming another file
unix.each(["62, lost", "63, lost", "64, lost", "63, changed path", "63, unchanged", "63, branch B", "late", "early", "late, silent", "late, no reuse"] as const)(
  "Pi resend after its pane moved and its old ID was reused (%s)", async mode => {
    const others: HerdrPane[] = [];
    const count = Number.parseInt(mode, 10), lateMode = Number.isNaN(count);
    const delay = Promise.withResolvers<void>();
    let late: Promise<unknown> = Promise.resolve();
    let replacement: HerdrPane | undefined;
    const roster = (f: MovedHarness["f"]) => async () => {
      const shot = await f.snapshot();
      return { ...shot, panes: [...shot.panes, ...others.map(other => ({ ...other }))] } as SessionSnapshot;
    };
    const h = await movedResend(async harness => {
      const { f, delivery, report } = harness;
      replacement = { ...f.pane, pane_id: "p", terminal_id: "new", focused: false, agent_session: null };
      if (!mode.endsWith("no reuse")) others.push(replacement);
      if (lateMode) {
        replacement.agent_session = { ...report, value: f.path + ".other" };
        if (mode === "early") { delay.resolve(); await late; }
        return;
      }
      const third = { ...replacement, pane_id: "x", terminal_id: "third" };
      others.push(third);
      await answered(roster(f));
      delivery.movePendingPane("p", "r");
      replacement.pane_id = "r";
      await answered(roster(f));
      for (let move = 0; move < count; move++) {
        const to = move % 2 ? "x" : "y";
        delivery.movePendingPane(third.pane_id, to);
        third.pane_id = to;
        await answered(roster(f));
      }
    }, {
      snapshot: roster,
      reportless: mode.endsWith("silent"),
      beforeMove: async ({ f }) => {
        if (lateMode) late = answered(async () => { await delay.promise; return roster(f)(); });
      },
    });
    await h.finish(mode.endsWith("changed path") ? "changed path" : mode.endsWith("branch B") ? "branch B" : "", !mode.endsWith("lost") && !mode.endsWith("changed path") && !mode.endsWith("branch B"),
      async () => { delay.resolve(); await late; });
    // as above: the late answer naming the old ID's new occupant holds the retry under way (Known limits)
    expect(h.writes).toEqual(mode === "early" || mode.endsWith("no reuse") || mode.endsWith("unchanged") ? ["paste:A", "Enter:A"] : []);
  },
);

// many moves of other panes, before the message or while its send waits, never hold it once its own pane's reads are back
unix.each(["0, empty", "64, empty", "65, empty", "65, empty, saved", "65, stable", "65, overflow", "64, overflow", "65, after", "65, after, stable"] as const)(
  "Pi held message is not held by other panes' old moves (%s)", async mode => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, serialize, block, page } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const count = Number.parseInt(mode, 10), after = mode.includes("after");
    if (!after) otherMoves(delivery, count);
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    f.missing(false);
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const other = page(crypto.randomUUID());
    const steer = (generation: number) => mode.endsWith("saved")
      ? delivery.pendingFrames.submit(other, { ...firstFrame, id: 2 + generation, delivery: "immediate", resend_id: row.id, resend_generation: generation })
      : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2 + generation, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: generation });
    const attempt = steer(0);
    await Promise.resolve();
    expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (after) otherMoves(delivery, count);
    if (mode.includes("empty") || mode.endsWith("after")) await goneAll();
    if (mode.endsWith("overflow")) for (let read = 0; read < 257; read++) await answered(f.snapshot);
    lane.resolve();
    await attempt;
    await serialize("p", () => {});
    for (let generation = 1; generation < 4 && !writes.length; generation++) {
      await steer(generation);
      await serialize("p", () => {});
    }
    expect(writes).toEqual(["paste:A", "Enter:A"]);
  },
);

// the old ID's new occupant moves to r and a third pane moves back and forth, each move shown by herdr's roster
unix.each(["62", "63", "64", "63, changed path", "63, stable", "63, branch B", "63, reportless"] as const)(
  "Pi resend after its pane moved, with its old ID reused and a third pane moving, follows its own pane (%s)", async variant => {
    const stable = variant.endsWith("stable") || variant.endsWith("reportless");
    const h = await movedResend(async ({ f, delivery }) => {
      const occupant = { ...f.pane, pane_id: "p", terminal_id: "new", agent_session: null };
      await answered(async () => ({ panes: [{ ...f.pane }, occupant] }) as unknown as SessionSnapshot);
      delivery.movePendingPane("p", "r");
      occupant.pane_id = "r";
      const third = { ...f.pane, pane_id: "x", terminal_id: "third", agent_session: null };
      for (let move = 0; move < Number.parseInt(variant, 10); move++) {
        const to = move % 2 ? "x" : "y";
        delivery.movePendingPane(third.pane_id, to);
        third.pane_id = to;
        await answered(async () => ({ panes: [{ ...f.pane }, { ...occupant }, { ...third }] }) as unknown as SessionSnapshot);
      }
      const single = f.snapshot;
      f.snapshot = async () => ({ ...await single(), panes: [{ ...f.pane }, { ...occupant }, { ...third }] }) as SessionSnapshot;
    }, { snapshot: f => () => f.snapshot(), reportless: variant.endsWith("reportless") });
    await h.finish(variant, stable);
    expect(h.writes).toEqual(stable ? ["paste:A", "Enter:A"] : []);
  },
);

// --- review r7 of #6972 (Codex replay own.ts): a late answer is told by the terminal it describes ---

// A send's lookup asks herdr for pane p; herdr moves the pane p -> q before answering. That answer may be the moved pane's or
// a new occupant's of p, so it counts for both: a retry at q without the report, or with another, is held.
unix.each(["steer", "saved", "steer, roster", "saved, roster", "steer, early", "steer, silent", "steer, restored", "steer, branch B", "steer, conflict",
  "saved, conflict", "steer, new occupant", "saved, new occupant"] as const)("Pi Send now after an answer for the pane's old ID came late (%s)", async mode => {
  const resolve = pi.piTranscriptPath;
  const f = await fixture();
  f.pane.agent_status = "idle";
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const writes: string[] = [];
  const { delivery, owner, serialize, block, frames, page } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
  const row = delivery.pending.list(owner, "p")[0]!;
  expect(row.state).toBe("held");
  const saved = mode.startsWith("saved"), who = saved ? page(crypto.randomUUID()) : owner;
  const send = (pane_id: string, id: number) => saved
    ? delivery.pendingFrames.submit(who, { ...firstFrame, pane_id, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 })
    : delivery.pendingFrames["pending-action"](who, { type: "pending-action", id, pane_id, action: "steer", pending_id: row.id });
  const conflict = mode.endsWith("conflict") || mode.endsWith("new occupant");
  const old: HerdrPane = { ...f.pane, agent_session: mode.endsWith("silent") ? null : conflict ? { ...report, value: f.path + ".other" } : report };
  if (mode.endsWith("new occupant")) old.terminal_id = "other";
  const lane = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  block(lane.promise);
  f.lookup.mockImplementationOnce((id, dir, opts) => resolve(id, dir, opts));
  const get = spyOn(client, "agentGet").mockImplementationOnce(async pane_id => {
    expect(pane_id).toBe("p");
    asked.resolve();
    await release.promise;
    return old as never;
  });
  spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
    if (pane_id === "p") throw new client.HerdrError("pane_not_found", "gone");
    return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
  });
  const first = send("p", 2);
  await asked.promise;
  const answer = async () => {
    release.resolve();
    expect(await f.lookup.mock.results[1]?.value).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  };
  if (mode.endsWith("early")) await answer();
  f.pane.pane_id = "q";
  if (mode.endsWith("roster")) await answered(f.snapshot);
  delivery.movePendingPane("p", "q");
  for (const client_ of new Set([who, owner])) {
    const info = client_.data.attached.get("p");
    client_.data.attached.delete("p");
    if (info) client_.data.attached.set("q", info);
  }
  if (!conflict && !mode.endsWith("early")) await answer();
  lane.resolve();
  await first;
  await serialize("p", () => {});
  expect(replyTo(frames, 2)).toMatchObject({ ok: false });
  expect(writes).toEqual([]);
  if (mode.endsWith("restored") || conflict) f.pane.agent_session = report;
  if (mode.endsWith("branch B")) await f.select(f.b);
  const retryLane = Promise.withResolvers<void>();
  block(retryLane.promise);
  const retry = send("q", 3);
  await Promise.resolve();
  expect(await f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: mode.endsWith("branch B") ? "B" : "A" } });
  if (conflict) await answer();
  retryLane.resolve();
  await retry;
  await serialize("q", () => {});
  // a late answer of the old ID counts for both IDs (Known limits), also one naming a new occupant's terminal
  expect(writes).toEqual(/silent|restored/.test(mode) ? ["paste:A", "Enter:A"] : []);
});

// --- review r8 of #6972 (Codex replays own8.ts and the confirmation variants): a late answer that cannot be told for
// certain counts for both the old and the new pane ID ---

const r8Situations = ["reuse", "blank", "null", "new", "roster before", "other move", "reused twice", "reused before", "reused before, reverse"] as const;
unix.each(r8Situations.flatMap(situation => (["steer", "saved"] as const).flatMap(action =>
  ["report", "conflict", "silent", "restored", "branch B", ...(situation === "blank" || situation === "null" ? ["new occupant"] : [])]
    .map(problem => [situation, action, problem] as const))))(
  "Pi Send now after a late answer for the pane's old ID that cannot be told for certain (%s, %s, %s)", async (situation, action, problem) => {
    const resolve = pi.piTranscriptPath;
    const f = await fixture();
    f.pane.agent_status = "idle";
    const confirmation = situation.startsWith("reused before");
    if (confirmation) f.pane.terminal_id = "T1";
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    // the confirmation variants: herdr's roster shows the pane at q and a replacement (another terminal) at p
    const replacement = { ...f.pane, pane_id: "p", terminal_id: "T2", agent_session: null, agent: "claude" };
    const roster = async () => {
      const shot = await f.snapshot();
      const panes = [...shot.panes];
      if (confirmation && f.pane.pane_id === "q") panes.push({ ...replacement });
      if (situation.endsWith("reverse")) panes.reverse();
      return { ...shot, panes, agents: panes.map(pane => ({ ...pane })) } as SessionSnapshot;
    };
    const writes: string[] = [];
    const { delivery, owner, serialize, block, frames, page } = writer(writes, roster);
    cleanup.push(piWrites(f, writes));
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    const who = action === "saved" ? page(crypto.randomUUID()) : owner;
    const send = (pane_id: string, id: number) => action === "saved"
      ? delivery.pendingFrames.submit(who, { ...firstFrame, pane_id, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 })
      : delivery.pendingFrames["pending-action"](who, { type: "pending-action", id, pane_id, action: "steer", pending_id: row.id });
    const conflict = problem === "conflict" || problem === "new occupant";
    const old = { ...f.pane, agent_session: problem === "silent" ? null : conflict ? { ...report, value: f.path + ".other" } : report } as Record<string, unknown>;
    if (problem === "new occupant") old.terminal_id = "other";
    if (situation === "blank") old.terminal_id = "";
    if (situation === "null") old.terminal_id = null;
    const previous = { ...f.pane };
    const inP = { ...previous, terminal_id: "other", agent_session: null }, atQ = { ...previous, pane_id: "q" }, atR = { ...previous, pane_id: "r", terminal_id: "other" };
    const show = (...shown: HerdrPane[]) => answered(async () => ({ panes: shown.map(pane => ({ ...pane })), agents: shown.map(pane => ({ ...pane })) }) as unknown as SessionSnapshot);
    if (situation === "reused twice" || situation === "other move") await show(previous, atR);
    const lane = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    block(lane.promise);
    f.lookup.mockImplementationOnce((id, dir, opts) => resolve(id, dir, opts));
    const get = spyOn(client, "agentGet").mockImplementationOnce(async pane_id => {
      expect(pane_id).toBe("p");
      asked.resolve();
      await release.promise;
      return old as never;
    });
    spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
      if (pane_id !== "p") return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
      if (confirmation) return { pane_id, shell_pid: 42000, foreground_processes: [{ pid: 42001, name: "claude", argv: ["claude"] }] };
      throw new client.HerdrError("pane_not_found", "gone");
    });
    const first = send("p", 2);
    await asked.promise;
    const answer = async () => {
      release.resolve();
      expect(await f.lookup.mock.results[1]?.value).toBeNull();
      expect(get).toHaveBeenCalledTimes(1);
    };
    f.pane.pane_id = "q";
    if (["reuse", "roster before", "other move", "reused twice"].includes(situation)) await show(atQ, inP);
    if (situation === "new") await show(inP);
    if (confirmation) await answered(roster);
    delivery.movePendingPane("p", "q");
    if (situation === "roster before") await show(atQ, inP);
    if (situation === "other move" || situation === "reused twice") delivery.movePendingPane("r", "p");
    if (situation === "reused twice") delivery.movePendingPane("p", "s");
    for (const client_ of new Set([who, owner])) {
      const info = client_.data.attached.get("p");
      client_.data.attached.delete("p");
      if (info) client_.data.attached.set("q", info);
    }
    if (!conflict) await answer();
    lane.resolve();
    await first;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    if (problem === "restored" || conflict) f.pane.agent_session = report;
    if (problem === "branch B") await f.select(f.b);
    const retryLane = Promise.withResolvers<void>();
    block(retryLane.promise);
    const retry = send("q", 3);
    await Promise.resolve();
    expect(await f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: problem === "branch B" ? "B" : "A" } });
    if (conflict) await answer();
    retryLane.resolve();
    await retry;
    await serialize("q", () => {});
    expect(writes).toEqual(problem === "silent" || problem === "restored" ? ["paste:A", "Enter:A"] : []);
  },
);

// --- review r9 of #6972: a destination's close, and a former occupant's name, never decide a mover's late answer ---

/** A held message at p whose Send now's lookup asks herdr for \`asked\`, held until \`answer\` releases it with \`old\`. */
async function lateLookup(action: "steer" | "saved", asked: string) {
  const resolve = pi.piTranscriptPath;
  const f = await fixture();
  f.pane.agent_status = "idle";
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  const writes: string[] = [];
  const { delivery, owner, serialize, block, frames, page } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
  const row = delivery.pending.list(owner, "p")[0]!;
  const who = action === "saved" ? page(crypto.randomUUID()) : owner;
  const send = (pane_id: string, id: number) => action === "saved"
    ? delivery.pendingFrames.submit(who, { ...firstFrame, pane_id, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 })
    : delivery.pendingFrames["pending-action"](who, { type: "pending-action", id, pane_id, action: "steer", pending_id: row.id });
  const asks = Promise.withResolvers<void>(), release = Promise.withResolvers<HerdrPane>();
  f.lookup.mockImplementationOnce((id, dir, opts) => resolve(id, dir, opts));
  spyOn(client, "agentGet").mockImplementationOnce(async pane_id => {
    expect(pane_id).toBe(asked);
    asks.resolve();
    return await release.promise as never;
  });
  spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
    if (pane_id === asked) throw new client.HerdrError("pane_not_found", "gone");
    return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
  });
  const moveTo = (from: string, to: string) => {
    f.pane.pane_id = to;
    delivery.movePendingPane(from, to);
    for (const client_ of new Set([who, owner])) {
      const info = client_.data.attached.get(from);
      client_.data.attached.delete(from);
      if (info) client_.data.attached.set(to, info);
    }
  };
  return { f, report, writes, frames, serialize, block, send, asks: asks.promise, release, moveTo, delivery };
}

/** Releases the late answer (\`late\`: before the retry, or during it) and expects the retry to type nothing. */
async function lateThenRetry(h: Awaited<ReturnType<typeof lateLookup>>, attempt: Promise<unknown>, from: string, at: string, problem: string) {
  const old = { ...h.f.pane, pane_id: from, terminal_id: "p", agent_session: problem.startsWith("late sighting") ? h.report : { ...h.report, value: h.f.path + ".other" } } as HerdrPane;
  if (problem.startsWith("late sighting")) h.release.resolve(old);
  await attempt;
  await h.serialize(from, () => {});
  expect(h.writes).toEqual([]);
  if (problem.startsWith("late conflict")) h.f.pane.agent_session = h.report;
  const lane = Promise.withResolvers<void>();
  h.block(lane.promise);
  const retry = h.send(at, 3);
  await Promise.resolve();
  expect(await h.f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (problem.startsWith("late conflict")) h.release.resolve(old);
  lane.resolve();
  await retry;
  await h.serialize(at, () => {});
  expect(h.writes).toEqual([]);
}

// herdr closes pane q while the Send now's lookup of p is out, then moves p to q (directly, or by way of x): the late answer
// is the mover's, and q's close says nothing about it
unix.each((["move p to q", "move p via x to q", "show a replacement at p first"] as const).flatMap(how => (["steer", "saved"] as const).flatMap(action =>
  (["late sighting then missing report", "late conflict during retry"] as const).map(problem => [how, action, problem] as const))))(
  "Pi Send now keeps a late answer of its pane moved into a pane ID herdr closed meanwhile (%s, %s, %s)", async (how, action, problem) => {
    const h = await lateLookup(action, "p");
    await answered(async () => ({ panes: [{ ...h.f.pane }, { ...h.f.pane, pane_id: "q", terminal_id: "tq", agent: "claude", agent_session: null }] }) as unknown as SessionSnapshot);
    const lane = Promise.withResolvers<void>();
    h.block(lane.promise);
    const attempt = h.send("p", 2);
    await h.asks;
    forgetReports("q");
    if (how === "show a replacement at p first") await answered(async () => ({ panes: [{ ...h.f.pane, terminal_id: "other", agent_session: null }] }) as unknown as SessionSnapshot);
    if (how === "move p via x to q") { h.moveTo("p", "x"); h.moveTo("x", "q"); } else h.moveTo("p", "q");
    lane.resolve();
    await lateThenRetry(h, attempt, "p", "q", problem);
  },
);

// a roster asked before the moves answers once q's former occupant (never read before) moved to x; then Pi moves p to q and,
// during its Send now's lookup of q, on to r: that roster's name for q is the former occupant's and decides nothing for Pi
unix.each((["p first", "q first"] as const).flatMap(order => (["steer", "saved"] as const).flatMap(action =>
  (["late sighting then missing report", "late conflict during retry"] as const).map(problem => [order, action, problem] as const))))(
  "Pi Send now keeps a late answer of its pane moved on while a roster naming the former occupant came late (%s, %s, %s)", async (order, action, problem) => {
    const h = await lateLookup(action, "q");
    const rosterAnswer = Promise.withResolvers<void>();
    const panes = () => {
      const shown = [{ ...h.f.pane, pane_id: "p", terminal_id: "p" }, { ...h.f.pane, pane_id: "q", terminal_id: "tq", agent: "claude", agent_session: null }];
      return order === "q first" ? shown.reverse() : shown;
    };
    const late = answered(async () => { await rosterAnswer.promise; return { panes: panes() } as unknown as SessionSnapshot; });
    h.delivery.movePendingPane("q", "x");
    rosterAnswer.resolve();
    await late;
    h.moveTo("p", "q");
    const lane = Promise.withResolvers<void>();
    h.block(lane.promise);
    const attempt = h.send("q", 2);
    await h.asks;
    h.moveTo("q", "r");
    lane.resolve();
    await lateThenRetry(h, attempt, "q", "r", problem);
  },
);

// --- review r10 of #6972 (Codex replays r10-repro.ts and r10.ts): a roster ahead of herdr's move notice never decides who moved ---

// herdr's roster shows Pi at q (and a replacement at p) before herdr tells the move p -> q; Pi then moves on to r while its
// Send now's lookup of q is out: that roster names nobody for certain, so Pi's late answer counts for every pin it may be about
unix.each((["steer", "saved"] as const).flatMap(action =>
  (["late conflict during retry", "late sighting then missing report"] as const).map(problem => [action, problem] as const)))(
  "Pi Send now keeps a late answer when a roster showed the move before herdr told it (%s, %s)", async (action, problem) => {
    const h = await lateLookup(action, "q");
    await answered(async () => ({ panes: [{ ...h.f.pane, pane_id: "q" },
      { ...h.f.pane, pane_id: "p", terminal_id: "replacement", agent: "claude", focused: false }] }) as unknown as SessionSnapshot);
    h.moveTo("p", "q");
    const lane = Promise.withResolvers<void>();
    h.block(lane.promise);
    const attempt = h.send("q", 2);
    await h.asks;
    h.moveTo("q", "r");
    lane.resolve();
    await lateThenRetry(h, attempt, "q", "r", problem);
    expect(replyTo(h.frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
  },
);

type MovedSetup = { p: Record<string, unknown>; q: Record<string, unknown>; atQ: Record<string, unknown>; nextP: Record<string, unknown>;
  show: (...shown: object[]) => Promise<unknown>; shot: (shown: object[]) => SessionSnapshot; move: (to: string) => void; close: (id: string) => void;
  delivery: ReturnType<typeof writer>["delivery"] };
const movedProblems = ["late sighting then missing report", "late conflict during retry", "always silent", "report restored", "branch B"] as const;
/**
 * Codex's round-10 and -11 replay: a held message at p, the panes herdr shows and moves (\`prepare\`), then a Send now whose
 * lookup of the pane's ID now is answered late while Pi moves on to r, and a retry there.
 */
async function replayMovedRetry(prepare: (setup: MovedSetup) => Promise<void>, action: "Send now" | "saved copy", problem: typeof movedProblems[number]) {
  for (const id of ["p", "q", "x", "r"]) forgetReports(id);
  const resolve = pi.piTranscriptPath;
  const f = await fixture();
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  f.pane.agent_status = "idle";
  const p: Record<string, unknown> = { ...f.pane }, q: Record<string, unknown> = { ...p, pane_id: "q", terminal_id: "tq", agent: "claude" };
  const atQ = { ...p, pane_id: "q" };
  const nextP: Record<string, unknown> = { ...q, pane_id: "p", terminal_id: "replacement" };
  const shot = (shown: object[]) => ({ panes: shown.map(pane => ({ ...pane })), agents: shown.map(pane => ({ ...pane })) }) as unknown as SessionSnapshot;
  const show = (...shown: object[]) => answered(async () => shot(shown));
  const writes: string[] = [];
  const { delivery, owner, serialize, block, frames, page } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
  const row = delivery.pending.list(owner, "p")[0]!;
  expect(row.state).toBe("held");
  const saved = action === "saved copy", who = saved ? page(crypto.randomUUID()) : owner;
  const send = (pane_id: string, id: number) => saved
    ? delivery.pendingFrames.submit(who, { ...firstFrame, pane_id, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 })
    : delivery.pendingFrames["pending-action"](who, { type: "pending-action", pane_id, id, action: "steer", pending_id: row.id });
  const move = (to: string) => {
    const from = f.pane.pane_id;
    f.pane.pane_id = to;
    delivery.movePendingPane(from, to);
    for (const client_ of new Set([owner, who])) {
      const attached = client_.data.attached.get(from);
      client_.data.attached.delete(from);
      if (attached) client_.data.attached.set(to, attached);
    }
  };
  const close = (id: string) => { delivery.pending.forget(id); forgetReports(id); };
  await prepare({ p, q, atQ, nextP, show, shot, move, close, delivery });
  const asked = f.pane.pane_id, conflict = problem === "late conflict during retry";
  const old = { ...f.pane, agent_session: problem === "always silent" ? null : conflict ? { ...report, value: f.path + ".other" } : report };
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<string>(), reply = Promise.withResolvers<void>();
  block(gate.promise);
  f.lookup.mockImplementationOnce((id, dir, opts) => resolve(id, dir, opts));
  const get = spyOn(client, "agentGet").mockImplementationOnce(async id => {
    started.resolve(id);
    await reply.promise;
    return old as never;
  });
  spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
    if (pane_id === asked) throw new client.HerdrError("pane_not_found", "gone");
    return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
  });
  const attempt = send(asked, 2);
  expect(await started.promise).toBe(asked);
  move("r");
  const answer = async () => {
    reply.resolve();
    expect(await f.lookup.mock.results[1]?.value).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  };
  if (!conflict) await answer();
  gate.resolve();
  await attempt;
  await serialize(asked, () => {});
  expect(replyTo(frames, 2)).toMatchObject({ ok: false });
  expect(writes).toEqual([]);
  if (conflict || problem === "report restored") f.pane.agent_session = report;
  if (problem === "branch B") await f.select(f.b);
  const lane = Promise.withResolvers<void>();
  block(lane.promise);
  const retry = send(f.pane.pane_id, 3);
  await Promise.resolve();
  expect(await f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: problem === "branch B" ? "B" : "A" } });
  if (conflict) await answer();
  lane.resolve();
  await retry;
  await serialize(f.pane.pane_id, () => {});
  const safe = problem === "always silent" || problem === "report restored";
  expect(writes).toEqual(safe ? ["paste:A", "Enter:A"] : []);
  if (!safe) expect(replyTo(frames, 3)).toMatchObject({ code: "pending_target_changed" });
}
const movedMatrix = <T extends string>(setups: readonly T[]) =>
  setups.flatMap(how => (["Send now", "saved copy"] as const).flatMap(action => movedProblems.map(problem => [how, action, problem] as const)));

const r10Setups = ["show Pi at q and replacement at p", "show replacement at p and Pi at q", "show replacement at p alone", "show only Pi at q",
  "show both, then refresh q after move", "show both, move p via x", "show both, close p after move", "show both, close old q before roster",
  "show both, second roster shows q alone", "show both, empty roster before move", "show both, old q moved to x first",
  "show both, omit replacement terminal", "show both, same terminal at p through move"] as const;
unix.each(movedMatrix(r10Setups))("Pi resend after a roster ahead of herdr's move notice, then a move during its lookup (%s, %s, %s)", (how, action, problem) =>
  replayMovedRetry(async ({ p, q, atQ, nextP, show, move, close, delivery }) => {
    if (how.includes("old q moved")) { await show(p, q); delivery.movePendingPane("q", "x"); }
    if (how.includes("close old q")) { await show(p, q); close("q"); }
    if (how.includes("omit replacement")) delete nextP.terminal_id;
    if (how.includes("same terminal")) await show(p);
    else if (how === "show only Pi at q") await show(atQ);
    else if (how === "show replacement at p alone") await show(nextP);
    else if (how.startsWith("show replacement at p and")) await show(nextP, atQ);
    else await show(atQ, nextP);
    if (how.includes("second roster")) await show(atQ);
    if (how.includes("empty roster")) await show();
    if (how.includes("via x")) move("x");
    move("q");
    if (how.includes("refresh q")) await show(atQ, nextP);
    if (how.includes("close p after")) close("p");
  }, action, problem));

// --- review r11 of #6972 (Codex replays r11-moves.ts, r11-repro.ts, r11-notices.ts): no terminal names carried across moves ---

const r11Setups = ["late p then old q", "late old q then p", "late old q alone", "late p then old q, via x", "late p then old q, show Pi before move",
  "late p then old q, show Pi after move", "late p then old q, show both new before move", "late p then old q, refresh after late roster",
  "late p then old q, old q already known", "late p then old q, old q closes", "late p then old q, old q moves out",
  "late p then old q, known old q moves out", "late p then old q, absent before move", "late p then old q, absent after reply",
  "late p then old q, absent then refresh", "late p then old q, same name", "late p then old q, unnamed destination",
  "late p then old q, unnamed source", "late replacement then Pi", "late Pi then replacement", "partial source only", "partial destination only",
  "many source names", "many destination names", "p replaced twice, Pi at q", "p replaced twice, q absent", "both names disagree, two hops",
  "both names disagree, round trip", "both names disagree, old p closed", "both names disagree, both omitted",
  "both names disagree, refresh after move", "both names disagree, q only after move"] as const;
unix.each(movedMatrix(r11Setups))("Pi resend after a late roster across a move, then a move during its lookup (%s, %s, %s)", (how, action, problem) =>
  replayMovedRetry(async ({ p, q, atQ, nextP, show, shot, move, close, delivery }) => {
    if (how.startsWith("late ")) {
      if (how.includes("old q already known") || how.includes("known old q moves out")) await show(p, q);
      if (how.endsWith("unnamed source")) delete p.terminal_id;
      if (how.endsWith("unnamed destination")) delete q.terminal_id;
      if (how.endsWith("same name")) q.terminal_id = p.terminal_id;
      const before = shot(how.startsWith("late old q alone") ? [q] : how.startsWith("late old q then p") ? [q, p]
        : how.startsWith("late replacement") ? [nextP, atQ] : how.startsWith("late Pi") ? [atQ, nextP] : [p, q]);
      const lane = Promise.withResolvers<void>();
      const pending = answered(async () => { await lane.promise; return before; });
      if (how.includes("old q closes")) close("q");
      if (how.includes("old q moves out")) delivery.movePendingPane("q", "x");
      if (how.includes("absent before")) await show();
      if (how.includes("show Pi before")) await show(atQ);
      if (how.includes("show both new")) await show(nextP, atQ);
      if (how.includes("via x")) move("x");
      move("q");
      if (how.includes("show Pi after")) await show(atQ);
      lane.resolve();
      await pending;
      if (how.includes("absent after") || how.includes("absent then")) await show();
      if (how.includes("refresh")) await show(atQ);
      return;
    }
    if (how.startsWith("partial")) {
      const id = how.includes("source") ? "p" : "q";
      const lane = Promise.withResolvers<void>();
      const pending = answered(async () => { await lane.promise; return shot([{ ...p, pane_id: id, terminal_id: "" }]); });
      if (id === "q") delivery.movePendingPane("q", "x");
      else { move("x"); move("p"); }
      lane.resolve();
      await pending;
    } else if (how.startsWith("many")) {
      for (let name = 0; name < 10; name++) await show({ ...q, pane_id: how.includes("source") ? "p" : "q", terminal_id: "other-" + name });
    } else if (how.includes("twice")) {
      await show({ ...nextP, terminal_id: "another" });
      if (how.includes("absent")) await show(nextP);
      else await show(nextP, atQ);
    } else {
      await show(p, q);
      await show(nextP, atQ);
    }
    if (how.includes("two hops")) move("x");
    move("q");
    if (how.includes("round trip")) { move("p"); move("q"); }
    if (how.includes("old p closed")) close("p");
    if (how.includes("both omitted")) await show();
    if (how.includes("refresh")) await show(atQ, nextP);
    if (how.includes("q only")) await show(atQ);
  }, action, problem));

/** A late Send now answer of q (Pi's terminal), before the retry or during it; then the retry at r types nothing. */
async function retryAtR(h: Awaited<ReturnType<typeof lateLookup>>, attempt: Promise<unknown>, problem: string) {
  const conflict = problem.startsWith("late conflict");
  const answer = async () => {
    h.release.resolve({ ...h.f.pane, pane_id: "q", terminal_id: "p", agent_session: conflict ? { ...h.report, value: h.f.path + ".other" } : h.report } as HerdrPane);
    expect(await h.f.lookup.mock.results[1]?.value).toBeNull();
  };
  if (!conflict) await answer();
  await attempt;
  await h.serialize("q", () => {});
  expect(replyTo(h.frames, 2)).toMatchObject({ ok: false });
  expect(h.writes).toEqual([]);
  if (conflict) h.f.pane.agent_session = h.report;
  const lane = Promise.withResolvers<void>();
  h.block(lane.promise);
  const retry = h.send("r", 3);
  await Promise.resolve();
  expect(await h.f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: "A" } });
  if (conflict) await answer();
  lane.resolve();
  await retry;
  await h.serialize("r", () => {});
  expect(h.writes).toEqual([]);
  expect(replyTo(h.frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
}

// a roster asked before everything answers after Pi moved on (showing Pi at r and a new terminal at q); Pi was seen at q
// before or after herdr told the move p -> q
unix.each((["before", "after"] as const).flatMap(order => (["steer", "saved"] as const).flatMap(action =>
  (["late conflict during retry", "late sighting then missing report"] as const).map(problem => [order, action, problem] as const))))(
  "Pi Send now keeps a late answer while overlapping rosters run ahead of herdr's notices (Pi seen at q %s the notice, %s, %s)", async (order, action, problem) => {
    for (const id of ["p", "q", "r"]) forgetReports(id);
    const h = await lateLookup(action, "q");
    const piAt = (pane_id: string) => ({ ...h.f.pane, pane_id });
    const slow = Promise.withResolvers<SessionSnapshot>();
    const outstanding = answered(() => slow.promise);
    const seePi = () => answered(async () => ({ panes: [piAt("q")] }) as unknown as SessionSnapshot);
    if (order === "before") await seePi();
    h.moveTo("p", "q");
    if (order === "after") await seePi();
    const lane = Promise.withResolvers<void>();
    h.block(lane.promise);
    const attempt = h.send("q", 2);
    await h.asks;
    slow.resolve({ panes: [piAt("r"), { ...piAt("q"), terminal_id: "other", agent: "claude", focused: false }] } as unknown as SessionSnapshot);
    await outstanding;
    h.moveTo("q", "r");
    lane.resolve();
    await retryAtR(h, attempt, problem);
  },
);

// rosters run ahead of every notice while Pi goes p -> q -> r -> q -> r and another terminal passes through q (or q closes)
unix.each((["fresh q before notice", "fresh q after notice", "old reply before notice", "fresh q before notice and refresh",
  "fresh q before notice with replacement at p", "fresh q before notice and q closes", "fresh q before notice and reverse order"] as const)
  .flatMap(when => (["steer", "saved"] as const).flatMap(action =>
    (["late conflict during retry", "late sighting then missing report"] as const).map(problem => [when, action, problem] as const))))(
  "Pi Send now keeps a late answer when rosters run ahead of all of herdr's notices (%s, %s, %s)", async (when, action, problem) => {
    for (const id of ["p", "q", "r", "x"]) forgetReports(id);
    const h = await lateLookup(action, "q");
    const piAt = (pane_id: string) => ({ ...h.f.pane, pane_id });
    const other = (pane_id: string) => ({ ...piAt(pane_id), terminal_id: "other", agent: "claude", focused: false });
    const closes = when.endsWith("q closes");
    const show = (shown: object[]) => answered(async () => ({ panes: shown }) as unknown as SessionSnapshot);
    const old = [piAt("r"), other("q")];
    if (when.endsWith("reverse order")) old.reverse();
    const delayed = Promise.withResolvers<void>();
    const roster = answered(async () => { await delayed.promise; return { panes: old } as unknown as SessionSnapshot; });
    const finish = async () => { delayed.resolve(); await roster; };
    const fresh: object[] = [piAt("q"), ...(closes ? [] : [other("x")])];
    if (when.endsWith("replacement at p")) fresh.push({ ...other("p"), terminal_id: "replacement" });
    if (when === "old reply before notice") await finish();
    if (when !== "fresh q after notice") await show(fresh);
    h.moveTo("p", "q");
    if (when === "fresh q after notice") await show(fresh);
    if (when !== "old reply before notice") await finish();
    if (when.endsWith("refresh")) await show(fresh);
    const lane = Promise.withResolvers<void>();
    h.block(lane.promise);
    const attempt = h.send("q", 2);
    await h.asks;
    h.moveTo("q", "r");
    if (closes) { h.delivery.pending.forget("q"); forgetReports("q"); }
    else { h.delivery.movePendingPane("x", "q"); h.delivery.movePendingPane("q", "x"); }
    h.moveTo("r", "q");
    h.moveTo("q", "r");
    lane.resolve();
    await retryAtR(h, attempt, problem);
  },
);

// --- review r12 of #6972 (Codex replays r12-repro.ts, r12-roster.ts): no close drops a late answer whose IDs a move touched ---

// a Send now's lookup of p is out; Pi moves to q, the attempt fails; a replacement at p (seen or not) closes; Pi returns to p
unix.each((["return after close", "return after seen replacement closes", "return without close", "close and stay away"] as const).flatMap(route =>
  (["steer", "saved"] as const).flatMap(action => (["conflict", "sighting", "silent", "matching"] as const).map(evidence => [route, action, evidence] as const))))(
  "Pi Send now keeps a late answer when its pane left, the ID it left closed and it came back (%s, %s, %s)", async (route, action, evidence) => {
    for (const id of ["p", "q"]) forgetReports(id);
    const h = await lateLookup(action, "p");
    const { f, report, writes, frames, block, serialize, delivery } = h;
    spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
      if (pane_id !== f.pane.pane_id) throw new client.HerdrError("pane_not_found", "gone");
      return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
    });
    const old = { ...f.pane, agent_session: evidence === "conflict" ? { ...report, value: f.path + ".other" } : evidence === "silent" ? null : report };
    const first = Promise.withResolvers<void>();
    block(first.promise);
    const attempt = h.send("p", 2);
    await h.asks;
    h.moveTo("p", "q");
    first.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    if (route.includes("seen")) await answered(async () => ({ panes: [{ ...f.pane }, { ...f.pane, pane_id: "p", terminal_id: "other", agent: "claude", focused: false }] }) as unknown as SessionSnapshot);
    if (route !== "return without close") { delivery.pending.forget("p"); forgetReports("p"); }
    if (route !== "close and stay away") h.moveTo("q", "p");
    const destination = f.pane.pane_id;
    const answer = async () => {
      h.release.resolve(old as HerdrPane);
      expect(await f.lookup.mock.results[1]?.value).toBeNull();
    };
    const duringRetry = evidence === "conflict" || evidence === "matching";
    if (duringRetry) f.pane.agent_session = report;
    else await answer();
    const retryLane = Promise.withResolvers<void>();
    block(retryLane.promise);
    const retry = h.send(destination, 3);
    await Promise.resolve();
    expect(await f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (duringRetry) await answer();
    retryLane.resolve();
    await retry;
    await serialize(destination, () => {});
    const safe = evidence === "silent" || evidence === "matching";
    expect(writes).toEqual(safe ? ["paste:A", "Enter:A"] : []);
    if (!safe) expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
  },
);

// --- review r13 of #6972 (Codex replays r13-notices.ts, r13-repro.ts): no pane move is followed; any move holds what is under way ---

// a Send now's lookup reads herdr twice: between its reads Pi moves p -> q, a replacement opens at p and moves to s, Pi comes
// back to p (each notice may lag the reads), then Pi moves to r; the second read's late answer is judged by the retry at r
unix.each((["both notices pending", "one notice pending", "no notices pending"] as const).flatMap(order =>
  (["steer", "saved"] as const).flatMap(action => (["conflict", "sighting", "silent", "matching"] as const).map(evidence => [order, action, evidence] as const))))(
  "Pi Send now keeps a lookup's late second read across pane moves it cannot place (%s, %s, %s)", async (order, action, evidence) => {
    for (const id of ["p", "q", "r", "s"]) forgetReports(id);
    const resolve = pi.piTranscriptPath;
    const f = await fixture();
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const { delivery, owner, serialize, block, frames, page } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    const who = action === "saved" ? page(crypto.randomUUID()) : owner;
    const send = (pane_id: string, id: number) => action === "saved"
      ? delivery.pendingFrames.submit(who, { ...firstFrame, pane_id, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 })
      : delivery.pendingFrames["pending-action"](who, { type: "pending-action", pane_id, id, action: "steer", pending_id: row.id });
    const notice = (from: string, to: string) => {
      delivery.movePendingPane(from, to);
      for (const client_ of new Set([owner, who])) {
        const info = client_.data.attached.get(from);
        client_.data.attached.delete(from);
        if (info) client_.data.attached.set(to, info);
      }
    };
    const between = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const replies: HerdrPane[] = [], seen: HerdrPane[] = [];
    const get = spyOn(client, "agentGet").mockImplementation(async () => {
      const captured = { ...f.pane };
      replies.push(captured);
      if (replies.length === 2) { asked.resolve(); await release.promise; }
      return captured as never;
    });
    let checks = 0;
    spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
      if (pane_id !== f.pane.pane_id) throw new client.HerdrError("pane_not_found", "gone");
      const captured = { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
      if (++checks === 2) { between.resolve(); await resume.promise; }
      return captured;
    });
    f.lookup.mockImplementationOnce((id, dir, opts) => resolve(id, dir, {
      ...opts, environOf: () => ["PI_CODING_AGENT_DIR=" + f.pane.cwd],
      onAgent(agent) { opts?.onAgent?.(agent); seen.push(agent as HerdrPane); },
    } as Parameters<typeof resolve>[2]));
    const first = Promise.withResolvers<void>();
    block(first.promise);
    const attempt = send("p", 2);
    await between.promise;
    expect(seen).toMatchObject([{ pane_id: "p", terminal_id: "p", agent_session: null }]);
    f.pane.pane_id = "q";
    notice("p", "q");
    first.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    const replacement = { ...f.pane, pane_id: "p", terminal_id: "other", agent: "claude", focused: false };
    await answered(async () => ({ panes: [{ ...f.pane }, { ...replacement }], agents: [{ ...f.pane }, { ...replacement }] }) as unknown as SessionSnapshot);
    replacement.pane_id = "s";
    f.pane.pane_id = "p";
    if (order !== "both notices pending") notice("p", "s");
    if (order === "no notices pending") notice("q", "p");
    f.pane.agent_session = evidence === "conflict" ? { ...report, value: f.path + ".other" } : evidence === "silent" ? null : report;
    resume.resolve();
    await asked.promise;
    expect(get.mock.calls.map(call => call[0])).toEqual(["p", "p"]);
    if (order === "both notices pending") notice("p", "s");
    if (order !== "no notices pending") notice("q", "p");
    f.pane.pane_id = "r";
    notice("p", "r");
    const during = evidence === "conflict" || evidence === "matching";
    f.pane.agent_session = during ? report : null;
    const answer = async () => {
      release.resolve();
      const result = await f.lookup.mock.results[1]?.value;
      if (evidence === "conflict") expect(result).toBeNull();
      expect(seen).toHaveLength(2);
    };
    if (!during) await answer();
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const retry = send("r", 3);
    await Promise.resolve();
    expect(await f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (during) await answer();
    lane.resolve();
    await retry;
    await serialize("r", () => {});
    const safe = evidence === "silent" || evidence === "matching";
    expect(writes).toEqual(safe ? ["paste:A", "Enter:A"] : []);
    if (!safe) expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
  },
);

// the same with the fixture's own lookup: a replacement moves out of p (or closes) while Pi leaves and comes back, around a
// lookup's second read
unix.each((["replacement moves", "replacement moves before read", "no replacement", "replacement closes", "stay at p", "all moves after read"] as const)
  .flatMap(route => (["steer", "saved"] as const).flatMap(action => (["conflict", "sighting", "silent", "matching"] as const).map(evidence => [route, action, evidence] as const))))(
  "Pi Send now keeps a lookup's second read when a replacement and Pi move around it (%s, %s, %s)", async (route, action, evidence) => {
    for (const id of ["p", "q", "r", "s"]) forgetReports(id);
    const f = await fixture();
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const { delivery, owner, serialize, block, frames, page } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    const who = action === "saved" ? page(crypto.randomUUID()) : owner;
    const send = (pane_id: string, id: number) => action === "saved"
      ? delivery.pendingFrames.submit(who, { ...firstFrame, pane_id, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 })
      : delivery.pendingFrames["pending-action"](who, { type: "pending-action", pane_id, id, action: "steer", pending_id: row.id });
    const move = (to: string) => {
      const from = f.pane.pane_id;
      f.pane.pane_id = to;
      delivery.movePendingPane(from, to);
      for (const client_ of new Set([owner, who])) {
        const info = client_.data.attached.get(from);
        client_.data.attached.delete(from);
        if (info) client_.data.attached.set(to, info);
      }
    };
    spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
      if (pane_id !== f.pane.pane_id) throw new client.HerdrError("pane_not_found", "gone");
      return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
    });
    const between = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let old: HerdrPane = { ...f.pane }, held = false;
    const reads: HerdrPane[] = [];
    f.told = (call, pane) => { if (call === 2) reads.push(pane); };
    f.after = async call => { if (call === 2) { between.resolve(); await resume.promise; } };
    f.reportRead = async phase => { if (phase === "again" && !held) { held = true; asked.resolve(); await release.promise; } };
    f.lastRead = call => call === 2 ? old : { ...f.pane };
    const first = Promise.withResolvers<void>();
    block(first.promise);
    const attempt = send("p", 2);
    await between.promise;
    expect(reads).toMatchObject([{ pane_id: "p", terminal_id: "p", agent_session: null }]);
    if (route !== "all moves after read") move("q");
    if (route === "replacement moves before read") delivery.movePendingPane("p", "s");
    resume.resolve();
    await asked.promise;
    if (route === "all moves after read") move("q");
    first.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    if (route === "replacement moves" || route === "stay at p" || route === "all moves after read") delivery.movePendingPane("p", "s");
    if (route === "replacement closes") { delivery.pending.forget("p"); forgetReports("p"); }
    move("p");
    old = { ...f.pane, agent_session: evidence === "conflict" ? { ...report, value: f.path + ".other" } : evidence === "silent" ? null : report };
    if (route !== "stay at p") move("r");
    const answer = async () => {
      release.resolve();
      await f.lookup.mock.results[1]?.value;
      expect(reads).toHaveLength(2);
    };
    const during = evidence === "conflict" || evidence === "matching";
    if (during) f.pane.agent_session = report;
    else await answer();
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const destination = f.pane.pane_id;
    const retry = send(destination, 3);
    await Promise.resolve();
    expect(await f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (during) await answer();
    lane.resolve();
    await retry;
    await serialize(destination, () => {});
    const safe = evidence === "silent" || evidence === "matching";
    expect(writes).toEqual(safe ? ["paste:A", "Enter:A"] : []);
    if (!safe) expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
  },
);

// --- review r14 of #6972 (Codex replays r14-repro.ts, r14-before-pin.ts): a send refused for a move keeps what it confirmed ---

// Send now of a held message with no pin confirms branch A; another pane moves while it waits for the pane, and Pi goes to B:
// that send is refused, and A stays the message's, so the next Send now goes to A only
unix.each((["unrelated move", "no move"] as const).flatMap(route => (["B", "A"] as const).map(branch => [route, branch] as const)))(
  "Pi Send now refused while another pane moved keeps the branch it confirmed for the retry (%s, retry on %s)", async (route, branch) => {
    const f = await fixture();
    f.pane.agent_status = "idle";
    await f.select();
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, block } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    await f.select(f.a);
    const send = (id: number) => delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: id - 2 });
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const first = send(2);
    await Promise.resolve();
    expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (route === "unrelated move") delivery.movePendingPane("q", "s");
    if (branch === "B") await f.select(f.b);
    else f.missing(true);
    lane.resolve();
    await first;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(writes).toEqual([]);
    f.missing(false);
    await send(3);
    await serialize("p", () => {});
    expect(writes).toEqual(branch === "B" ? [] : ["paste:A", "Enter:A"]);
    if (branch === "B") expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
  },
);

// the same before any pin, for Send now and a saved copy, refused for a move (another pane's, or the pane away and back) or
// with no move notice, then retried after Pi switched to B
unix.each((["other moves", "no notice", "away and back"] as const).flatMap(route => (["steer", "saved"] as const).flatMap(action =>
  (["switch", "missing", "screen", "changed terminal"] as const).map(reason => [route, action, reason] as const))))(
  "Pi send of an unpinned held message refused before its pin never goes to the branch it did not confirm (%s, %s, %s)", async (route, action, reason) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, block, page } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    expect(await f.lookup.mock.results[0]?.value).toBeNull();
    f.missing(false);
    const who = action === "saved" ? page(crypto.randomUUID()) : owner;
    const send = (generation: number) => action === "saved"
      ? delivery.pendingFrames.submit(who, { ...firstFrame, id: 2 + generation, delivery: "immediate", resend_id: row.id, resend_generation: generation })
      : delivery.pendingFrames["pending-action"](who, { type: "pending-action", id: 2 + generation, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: generation });
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const attempt = send(0);
    await Promise.resolve();
    expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (route === "other moves") delivery.movePendingPane("q", "s");
    if (route === "away and back") { delivery.movePendingPane("p", "q"); delivery.movePendingPane("q", "p"); }
    let failedRead = false;
    if (reason === "screen") {
      failedRead = true;
      spyOn(client, "paneRead").mockImplementation(async () => {
        if (failedRead) throw new client.HerdrError("timeout", "no screen");
        return { text: "" } as Awaited<ReturnType<typeof client.paneRead>>;
      });
    }
    if (reason === "switch") await f.select(f.b);
    if (reason === "missing") f.missing(true);
    if (reason === "changed terminal") f.pane.terminal_id = "other";
    lane.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    failedRead = false;
    f.missing(false);
    f.pane.terminal_id = "p";
    if (reason !== "switch") await f.select(f.b);
    await send(1);
    await serialize("p", () => {});
    expect(writes).toEqual([]);
    expect(replyTo(frames, 3)).toMatchObject({ ok: false });
  },
);

// --- review r15 of #6972 (Codex replays r15-repro.ts, r15-retry.ts, r15-late.ts): only the latest send's lookup admits ---

// a refused Send now's lookup (agent.get slow) answers B only after the next Send now confirmed A: A stays the message's
unix("Pi Send now's slow lookup answering after the next Send now confirmed A never replaces A", async () => {
  const resolve = pi.piTranscriptPath;
  const f = await fixture();
  f.pane.agent_status = "idle";
  f.missing(true);
  const writes: string[] = [];
  const { delivery, owner, frames, serialize } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
  const row = delivery.pending.list(owner, "p")[0]!;
  expect(row.state).toBe("held");
  expect(await f.lookup.mock.results[0]?.value).toBeNull();
  const send = (id: number) => delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: id - 2 });
  f.missing(false);
  f.pane.agent_status = "blocked";
  const agent = Promise.withResolvers<HerdrPane>();
  const record = { ...f.pane };
  spyOn(client, "agentGet").mockImplementationOnce(() => agent.promise as never);
  f.lookup.mockImplementationOnce((id, dir, opts) => resolve(id, dir, { ...opts, processes: f.front, processesAfter: async () => f.front,
    environOf: () => ["PI_CODING_AGENT_DIR=" + f.pane.cwd], agentAfter: async () => ({ ...f.pane }) } as Parameters<typeof resolve>[2]));
  await send(2);
  expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "agent_blocked" });
  f.pane.agent_status = "idle";
  const screen = Promise.withResolvers<{ text: string }>();
  spyOn(client, "paneRead").mockImplementationOnce(() => screen.promise as never);
  const next = send(3);
  await Promise.resolve();
  expect(await f.lookup.mock.results[2]?.value).toMatchObject({ selection: { leaf: "A" } });
  await f.select(f.b);
  agent.resolve(record);
  expect(await f.lookup.mock.results[1]?.value).toMatchObject({ selection: { leaf: "B" } });
  screen.resolve({ text: "" });
  await next;
  expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
  expect(writes).toEqual([]);
  await send(4);
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  expect(replyTo(frames, 4)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// an earlier send (or the first message's admission) whose lookup confirmed nothing leaves no proof; the next confirms A and
// is refused (another pane moved, or Pi gone missing); the retry on B is refused
unix.each((["blind steer", "blind saved", "first message", "no blind retry"] as const).flatMap(seed => (["move", "no move"] as const).flatMap(route =>
  (["steer", "saved"] as const).flatMap(retry => (["B", "A"] as const).map(branch => [seed, route, retry, branch] as const)))))(
  "Pi held message keeps the first branch a send of it confirmed after lookups that confirmed nothing (%s, %s, retry %s, %s)", async (seed, route, retry, branch) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, block, page } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const saved = page(crypto.randomUUID());
    const row = seed === "first message"
      ? await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001)
      : (await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" }), delivery.pending.list(owner, "p")[0]!);
    expect(row.state).toBe("held");
    expect(await f.lookup.mock.results[0]?.value).toBeNull();
    let generation = 0;
    const send = (id: number, how: string) => how === "saved"
      ? delivery.pendingFrames.submit(saved, { ...firstFrame, id, delivery: "immediate", resend_id: row.id, resend_generation: generation++ })
      : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: generation++ });
    if (seed.startsWith("blind")) {
      await send(2, seed.split(" ")[1]!);
      await serialize("p", () => {});
      expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "input_not_ready" });
      expect(await f.lookup.mock.results[1]?.value).toBeNull();
    }
    f.missing(false);
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const lookup = f.lookup.mock.results.length;
    const attempt = send(3, "steer");
    await Promise.resolve();
    expect(await f.lookup.mock.results[lookup]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (route === "move") delivery.movePendingPane("q", "s");
    if (branch === "B") await f.select(f.b);
    else f.missing(true);
    lane.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(writes).toEqual([]);
    f.missing(false);
    expect(f.leaf()).toBe(branch);
    await send(4, retry);
    await serialize("p", () => {});
    expect(writes).toEqual(branch === "B" ? [] : ["paste:A", "Enter:A"]);
    expect((replyTo(frames, 4) as { ok?: boolean } | undefined)?.ok).toBe(branch === "A");
  },
);

// a refused send's lookup (refused for Pi busy, a screen or snapshot read, or another terminal) answers only after the next
// send confirmed A: B (or nothing, or A) from it never replaces what the next send confirmed
unix.each((["blocked steer", "screen steer", "snapshot steer", "snapshot saved", "terminal steer", "terminal saved"] as const).flatMap(fault =>
  (["steer", "saved"] as const).flatMap(last => (["late B", "late A", "absent", "stable"] as const).map(timing => [fault, last, timing] as const))))(
  "Pi held message keeps what its latest send confirmed when a refused send's lookup answers late (%s, retry %s, %s)", async (fault, last, timing) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    let refuse = false;
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, block, page } = writer(writes, async () => {
      if (refuse && fault.startsWith("snapshot")) throw new client.HerdrError("pane_not_found", "unavailable");
      const shot = await f.snapshot();
      if (refuse && fault.startsWith("terminal")) shot.panes[0]!.terminal_id = "other";
      return shot;
    });
    cleanup.push(piWrites(f, writes));
    const saved = page(crypto.randomUUID());
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    expect(await f.lookup.mock.results[0]?.value).toBeNull();
    f.missing(false);
    const send = (id: number, how: string) => how === "saved"
      ? delivery.pendingFrames.submit(saved, { ...firstFrame, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 })
      : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: id - 2 });
    const delayed = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
    const oldAgent = { ...f.pane };
    f.agentAt = call => call === 2 ? oldAgent : { ...f.pane };
    f.reportRead = async phase => { if (phase === "start" && f.lookups() === 2) { asked.resolve(); await delayed.promise; } };
    refuse = true;
    if (fault.startsWith("blocked")) f.pane.agent_status = "blocked";
    if (fault.startsWith("screen")) spyOn(client, "paneRead").mockRejectedValueOnce(new client.HerdrError("timeout", "no screen"));
    const failed = send(2, fault.split(" ")[1]!);
    await asked.promise;
    await failed;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    refuse = false;
    f.pane.agent_status = "idle";
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const second = send(3, "steer");
    await Promise.resolve();
    const a = await f.lookup.mock.results[2]?.value as { selection?: unknown } | null;
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    if (timing === "late B") await f.select(f.b);
    if (timing === "absent") f.missing(true);
    delayed.resolve();
    const late = await f.lookup.mock.results[1]?.value as { selection?: unknown } | null;
    if (timing === "absent") expect(late).toBeNull();
    else if (timing === "late B") expect(late).toMatchObject({ selection: { leaf: "B" } });
    else expect(late?.selection).toEqual(a?.selection);
    f.missing(false);
    if (timing === "late A" || timing === "absent") await f.select(f.b);
    if (timing === "stable") f.missing(true);
    lane.resolve();
    await second;
    await serialize("p", () => {});
    expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(writes).toEqual([]);
    f.missing(false);
    await send(4, last);
    await serialize("p", () => {});
    expect(writes).toEqual(timing === "stable" ? ["paste:A", "Enter:A"] : []);
    expect((replyTo(frames, 4) as { ok?: boolean } | undefined)?.ok).toBe(timing === "stable");
  },
);

// --- review r16 of #6972 (Codex probes r16-repro.ts, r16-first.ts, r16-lane.ts): the queue's and a first message's sends
// follow the same rule as Send now ---

// a first message confirmed A at its admission while another pane moved; it is held when Pi shows B, and every send of it after
// (Send now or a saved copy) is refused
unix.each((["other move", "no move"] as const).flatMap(route => (["steer", "saved"] as const).flatMap(first =>
  (["steer", "saved"] as const).map(last => [route, first, last] as const))))(
  "First Pi message admitted across another pane's move keeps its admission's branch for every send after (%s, %s, %s)", async (route, first, last) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const snapshot = Promise.withResolvers<void>();
    const { delivery, owner, frames, page, serialize } = writer(writes, async () => { await snapshot.promise; return f.snapshot(); });
    cleanup.push(piWrites(f, writes));
    const queued = delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    await f.lookupStarted;
    expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (route === "other move") delivery.movePendingPane("q", "s");
    snapshot.resolve();
    const row = await queued;
    await f.select(f.b);
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    expect(delivery.pending.list(FIRST_MESSAGE_OWNER, "p")[0]).toMatchObject({ state: "held", error: { code: "pending_target_changed" } });
    expect(writes).toEqual([]);
    const saved = page(crypto.randomUUID());
    const send = (id: number, how: string) => how === "steer"
      ? delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: id - 2 })
      : delivery.pendingFrames.submit(saved, { ...firstFrame, id, delivery: "immediate", resend_id: row.id, resend_generation: id - 2 });
    await send(2, first);
    await serialize("p", () => {});
    expect(writes).toEqual([]);
    expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
    await send(3, last);
    await serialize("p", () => {});
    expect(writes).toEqual([]);
    expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
  },
);

// a first message admitted while its lane was busy (and another pane moved): a send of it goes only to the branch admitted
unix.each((["other move", "no move"] as const).flatMap(move => (["steer", "saved"] as const).flatMap(how =>
  (["lane busy", "lane free"] as const).flatMap(schedule => (["B", "A"] as const).map(branch => [move, how, schedule, branch] as const)))))(
  "First Pi message admitted behind a busy lane goes only to its admission's branch (%s, %s, %s, %s)", async (move, how, schedule, branch) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, page } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const busy = Promise.withResolvers<void>();
    const wait = serialize("p", () => busy.promise);
    const queued = delivery.queueFirstMessage("p", "FIRST", "pi", null, 41001);
    await f.lookupStarted;
    expect(await f.lookup.mock.results[0]?.value).toMatchObject({ selection: { leaf: "A" } });
    if (move === "other move") delivery.movePendingPane("q", "s");
    busy.resolve();
    await wait;
    const row = await queued;
    await serialize("p", () => {});
    expect(row.state).toBe("held");
    expect(writes).toEqual([]);
    if (branch === "B") await f.select(f.b);
    const gate = Promise.withResolvers<void>();
    if (schedule === "lane busy") void serialize("p", () => gate.promise);
    const index = f.lookup.mock.results.length;
    const sent = how === "steer"
      ? delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: 0 })
      : delivery.pendingFrames.submit(page(crypto.randomUUID()), { ...firstFrame, id: 2, delivery: "immediate", resend_id: row.id, resend_generation: 0 });
    await Promise.resolve();
    expect(await f.lookup.mock.results[index]?.value).toMatchObject({ selection: { leaf: branch } });
    gate.resolve();
    await sent;
    await serialize("p", () => {});
    expect(writes).toEqual(branch === "B" ? [] : ["paste:A", "Enter:A"]);
    expect((replyTo(frames, 2) as { ok?: boolean } | undefined)?.ok).toBe(branch === "A");
  },
);

// a refused send's lookup answers late while the next send waits behind a busy lane: only the next send's confirmation counts
unix.each((["no blind attempt", "blind steer"] as const).flatMap(seed => (["blocked steer", "screen steer", "snapshot steer", "snapshot saved",
  "terminal steer", "terminal saved"] as const).flatMap(fault => (["steer", "saved"] as const).flatMap(last =>
  (["late B", "late A", "absent", "stable"] as const).map(timing => [seed, fault, last, timing] as const)))))(
  "Pi held message keeps what its latest send confirmed behind a busy lane when a refused send's lookup answers late (%s, %s, retry %s, %s)",
  async (seed, fault, last, timing) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    let refuse = false;
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, page } = writer(writes, async () => {
      if (refuse && fault.startsWith("snapshot")) throw new client.HerdrError("pane_not_found", "unavailable");
      const shot = await f.snapshot();
      if (refuse && fault.startsWith("terminal")) shot.panes[0]!.terminal_id = "other";
      return shot;
    });
    cleanup.push(piWrites(f, writes));
    const saved = page(crypto.randomUUID());
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    const row = delivery.pending.list(owner, "p")[0]!;
    expect(row.state).toBe("held");
    expect(await f.lookup.mock.results[0]?.value).toBeNull();
    let generation = 0;
    const send = (id: number, how: string) => how === "saved"
      ? delivery.pendingFrames.submit(saved, { ...firstFrame, id, delivery: "immediate", resend_id: row.id, resend_generation: generation++ })
      : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: generation++ });
    if (seed === "blind steer") {
      await send(10, "steer");
      await serialize("p", () => {});
      expect(replyTo(frames, 10)).toMatchObject({ ok: false, code: "input_not_ready" });
      expect(await f.lookup.mock.results[1]?.value).toBeNull();
    }
    f.missing(false);
    // each send's lookup as its message's pin owner judged it, awaited before the lane opens
    const admissions = judgedLookups();
    const index = f.lookup.mock.results.length;
    const delayed = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
    const oldAgent = { ...f.pane };
    f.agentAt = call => call === index + 1 ? oldAgent : { ...f.pane };
    f.reportRead = async phase => { if (phase === "start" && f.lookups() === index + 1) { asked.resolve(); await delayed.promise; } };
    refuse = true;
    if (fault.startsWith("blocked")) f.pane.agent_status = "blocked";
    if (fault.startsWith("screen")) spyOn(client, "paneRead").mockRejectedValueOnce(new client.HerdrError("timeout", "no screen"));
    const failed = send(2, fault.split(" ")[1]!);
    await asked.promise;
    await failed;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    refuse = false;
    f.pane.agent_status = "idle";
    const lane = Promise.withResolvers<void>();
    const busy = serialize("p", () => lane.promise);
    const second = send(3, "steer");
    await Promise.resolve();
    const a = await f.lookup.mock.results[index + 1]?.value as { selection?: unknown } | null;
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    if (timing === "late B") await f.select(f.b);
    if (timing === "absent") f.missing(true);
    delayed.resolve();
    const late = await f.lookup.mock.results[index]?.value as { selection?: unknown } | null;
    if (timing === "absent") expect(late).toBeNull();
    else if (timing === "late B") expect(late).toMatchObject({ selection: { leaf: "B" } });
    else expect(late?.selection).toEqual(a?.selection);
    f.missing(false);
    if (timing === "late A" || timing === "absent") await f.select(f.b);
    if (timing === "stable") f.missing(true);
    await Promise.all(admissions);
    lane.resolve();
    await busy;
    await second;
    await serialize("p", () => {});
    expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(writes).toEqual([]);
    f.missing(false);
    await send(4, last);
    await serialize("p", () => {});
    expect(writes).toEqual(timing === "stable" ? ["paste:A", "Enter:A"] : []);
    expect((replyTo(frames, 4) as { ok?: boolean } | undefined)?.ok).toBe(timing === "stable");
  },
);

// --- review r17 of #6972 (Codex probes r17-repro.ts, r17-overlap.ts, r17-ordering.ts): one owner per message's pin, no attempts ---

/**
 * Each send's lookup of a Pi message, as the message's one pin owner judged it (pi-target.ts ownPiSend), in the order the sends
 * arrived: awaiting one is waiting for the owner itself, not for a turn.
 */
function judgedLookups(): Promise<unknown>[] {
  const judged: Promise<unknown>[] = [], seen = new WeakSet<object>(), own = piTargets.ownPiSend;
  spyOn(piTargets, "ownPiSend").mockImplementation((message, submitted) => {
    own(message, submitted);
    if (seen.has(submitted)) return;
    seen.add(submitted);
    judged.push(submitted.looked.then(() => undefined));
  });
  return judged;
}

// two pages Send now the same unpinned first message during a screen read: one lookup confirms A, the other B; neither, nor any
// send after, is typed
unix("Pi first message sent now by two pages at once, whose lookups differ, is never typed", async () => {
  for (const id of ["p", "q", "s"]) forgetReports(id);
  const f = await fixture();
  f.pane.agent_status = "idle";
  f.missing(true);
  const writes: string[] = [];
  const { delivery, owner, page, frames, serialize } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const other = page(crypto.randomUUID());
  const row = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  await serialize("p", () => {});
  expect(row.state).toBe("held");
  expect(await f.lookup.mock.results[0]?.value).toBeNull();
  f.missing(false);
  const steer = (who: Client, id: number, generation: number) => delivery.pendingFrames["pending-action"](who,
    { type: "pending-action", id, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: generation });
  const screen = Promise.withResolvers<{ text: string }>(), reading = Promise.withResolvers<void>();
  spyOn(client, "paneRead").mockImplementationOnce(() => { reading.resolve(); return screen.promise as never; });
  const firstRead = Promise.withResolvers<void>(), secondRead = Promise.withResolvers<void>();
  const index = f.lookup.mock.results.length;
  f.reportRead = async phase => {
    if (phase !== "start") return;
    if (f.lookups() === index + 1) await firstRead.promise;
    else if (f.lookups() === index + 2) await secondRead.promise;
  };
  const judged = judgedLookups();
  const first = steer(owner, 2, 0);
  await reading.promise;
  const duplicate = steer(other, 3, 0);
  firstRead.resolve();
  expect(await f.lookup.mock.results[index]?.value).toMatchObject({ selection: { leaf: "A" } });
  await judged[0];
  await f.select(f.b);
  secondRead.resolve();
  expect(await f.lookup.mock.results[index + 1]?.value).toMatchObject({ selection: { leaf: "B" } });
  await judged[1];
  screen.resolve({ text: "" });
  await Promise.all([first, duplicate]);
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  for (const id of [2, 3]) expect(replyTo(frames, id)).toMatchObject({ ok: false, code: "pending_target_changed" });
  await steer(owner, 4, 1);
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  expect(replyTo(frames, 4)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// a send of an unpinned held message (or first message) and a second request for it (a duplicate of the same generation, or one
// answered from the resend cache) overlap; their lookups confirm A then B (or both A): the next send goes only if all agree
unix.each((["ordinary", "first"] as const).flatMap(seed => (["duplicate", "cached"] as const).flatMap(replay => (["steer", "saved"] as const).flatMap(copy =>
  (["steer", "saved"] as const).flatMap(last => (["overlap", "A already known", "both A", "stable"] as const).map(timing => [seed, replay, copy, last, timing] as const))))))(
  "Pi held message whose overlapping requests' lookups differ is never typed (%s, %s %s, retry %s, %s)", async (seed, replay, copy, last, timing) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, page, frames, serialize } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const other = page(crypto.randomUUID());
    const row = seed === "first"
      ? await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001)
      : (await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" }), delivery.pending.list(owner, "p")[0]!);
    await serialize("p", () => {});
    expect(row.state).toBe("held");
    expect(await f.lookup.mock.results[0]?.value).toBeNull();
    const send = (id: number, route: string, generation: number) => route === "saved"
      ? delivery.pendingFrames.submit(other, { ...firstFrame, id, delivery: "immediate", resend_id: row.id, resend_generation: generation })
      : delivery.pendingFrames["pending-action"](id === 3 && seed === "first" ? other : owner,
        { type: "pending-action", id, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: generation });
    const generation = replay === "cached" ? 1 : 0;
    if (generation) {
      await send(10, "steer", 0);
      await serialize("p", () => {});
      expect(replyTo(frames, 10)).toMatchObject({ ok: false, code: "input_not_ready" });
    }
    f.missing(false);
    const lane = Promise.withResolvers<void>();
    const busy = serialize("p", () => lane.promise);
    const firstRead = Promise.withResolvers<void>(), secondRead = Promise.withResolvers<void>();
    const index = f.lookup.mock.results.length;
    f.reportRead = async phase => {
      if (phase !== "start") return;
      if (f.lookups() === index + 1) await firstRead.promise;
      else if (f.lookups() === index + 2) await secondRead.promise;
    };
    const judged = judgedLookups();
    const first = send(2, "steer", generation);
    let duplicate: Promise<unknown> | undefined;
    if (timing !== "A already known") duplicate = send(3, copy, 0);
    firstRead.resolve();
    const a = await f.lookup.mock.results[index]?.value as { selection?: unknown } | null;
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    await judged[0];
    if (timing === "overlap" || timing === "A already known") await f.select(f.b);
    if (timing === "A already known") duplicate = send(3, copy, 0);
    secondRead.resolve();
    const second = await f.lookup.mock.results[index + 1]?.value as { selection?: unknown } | null;
    if (timing === "overlap" || timing === "A already known") expect(second).toMatchObject({ selection: { leaf: "B" } });
    else expect(second?.selection).toEqual(a?.selection);
    await judged[1];
    if (timing === "both A") await f.select(f.b);
    if (timing === "stable") f.missing(true);
    lane.resolve();
    await busy;
    await Promise.all([first, duplicate]);
    await serialize("p", () => {});
    expect(writes).toEqual([]);
    expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(replyTo(frames, 3)).toMatchObject({ ok: false, code: generation ? "input_not_ready" : "pending_target_changed" });
    f.missing(false);
    await send(4, last, generation + 1);
    await serialize("p", () => {});
    expect(writes).toEqual(timing === "stable" ? ["paste:A", "Enter:A"] : []);
    expect((replyTo(frames, 4) as { ok?: boolean } | undefined)?.ok).toBe(timing === "stable");
  },
);

// a first message admitted before herdr named Pi keeps its admission lookup out; Send now confirms A meanwhile, then the
// admission lookup answers B (or nothing, or A): the next send goes only if every lookup agreed
unix.each((["busy", "free"] as const).flatMap(lane => (["steer", "saved"] as const).flatMap(last =>
  (["late B", "late A", "absent", "stable"] as const).map(proof => [lane, last, proof] as const))))(
  "First Pi message whose admission lookup answers after Send now confirmed A goes only if they agree (lane %s, retry %s, %s)", async (lane, last, proof) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    const launch = Promise.withResolvers<void>();
    f.reportRead = async phase => { if (phase === "start" && f.lookups() === 1) await launch.promise; };
    const writes: string[] = [];
    let named = false;
    const { delivery, owner, page, frames, serialize } = writer(writes, async () => {
      const shot = await f.snapshot();
      return named ? shot : { ...shot, panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot;
    });
    cleanup.push(piWrites(f, writes));
    const judged = judgedLookups();
    const row = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    await serialize("p", () => {});
    expect(row.state).toBe("held");
    expect(f.lookups()).toBe(1);
    named = true;
    const gate = Promise.withResolvers<void>();
    if (lane === "busy") void serialize("p", () => gate.promise);
    const screen = Promise.withResolvers<{ text: string }>();
    if (lane === "free") spyOn(client, "paneRead").mockImplementationOnce(() => screen.promise as never);
    const steer = (id: number) => delivery.pendingFrames["pending-action"](owner,
      { type: "pending-action", id, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: id - 2 });
    const attempt = steer(2);
    const a = await f.lookup.mock.results[1]?.value as { selection?: unknown } | null;
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    await judged[1];
    if (proof === "late B") await f.select(f.b);
    if (proof === "absent") f.missing(true);
    launch.resolve();
    const late = await f.lookup.mock.results[0]?.value as { selection?: unknown } | null;
    if (proof === "late B") expect(late).toMatchObject({ selection: { leaf: "B" } });
    else if (proof === "absent") expect(late).toBeNull();
    else expect(late?.selection).toEqual(a?.selection);
    await judged[0];
    f.missing(false);
    if (proof === "absent" || proof === "late A") await f.select(f.b);
    if (proof === "stable") f.missing(true);
    screen.resolve({ text: "" });
    gate.resolve();
    await attempt;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(writes).toEqual([]);
    f.missing(false);
    if (last === "steer") await steer(3);
    else await delivery.pendingFrames.submit(page(crypto.randomUUID()), { ...firstFrame, id: 3, delivery: "immediate", resend_id: row.id, resend_generation: 1 });
    await serialize("p", () => {});
    expect(writes).toEqual(proof === "stable" ? ["paste:A", "Enter:A"] : []);
    expect((replyTo(frames, 3) as { ok?: boolean } | undefined)?.ok).toBe(proof === "stable");
  },
);

// --- review r17 of #6972: random interleavings of every send path, judged against the pin rule itself ---

/** A small seeded PRNG (mulberry32): the same seed always plays the same schedule. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Played = { readonly t: "start"; readonly lookup: number }
  | { readonly t: "answer"; readonly lookup: number; readonly target: boolean; readonly epoch: number; readonly report: boolean }
  | { readonly t: "arrive"; readonly send: number } | { readonly t: "done"; readonly send: number; readonly ok: boolean }
  | { readonly t: "move" } | { readonly t: "write"; readonly text: string; readonly epoch: number }
  | { readonly t: "ask"; readonly read: number } | { readonly t: "read"; readonly read: number; readonly report: "named" | "none" | "other" };

/**
 * The pin rule over one played schedule, kept by the test itself. Pi's branch is a generation (\`epoch\`): every branch choice
 * makes a new one. The message's pin is the first generation a send's lookup of it confirmed, whatever moved meanwhile. A later
 * lookup confirming another generation disagrees; a lookup or snapshot asked after one that saw herdr's report of the file was
 * answered, seeing none, is a lost report as it answers (in whatever order answers come), and one naming another file is too. A paste goes only to the pin's generation, and only for a send that no move, disagreement or
 * lost report came after, until its paste (the final reads right before a write are the accepted window, as everywhere in this
 * file).
 */
function pinRuleBroken(played: readonly Played[]): string | undefined {
  const startedAt = new Map<number, number>(), askedAt = new Map<number, number>(), moves: number[] = [], against: number[] = [], sightings: number[] = [];
  let pin: number | undefined;
  played.forEach((event, step) => {
    if (event.t === "start") startedAt.set(event.lookup, step);
    if (event.t === "ask") askedAt.set(event.read, step);
    if (event.t === "move") moves.push(step);
    if (event.t === "read") {
      if (event.report === "named") sightings.push(step);
      else if (event.report === "other" || sightings.some((seen) => seen < (askedAt.get(event.read) ?? -1))) against.push(step);
    }
    if (event.t !== "answer") return;
    if (event.report) sightings.push(step);
    else if (sightings.some((seen) => seen < (startedAt.get(event.lookup) ?? -1))) against.push(step);
    if (!event.target) return;
    if (pin === undefined) pin = event.epoch;
    else if (event.epoch !== pin) against.push(step);
  });
  const arrivals = new Map<number, number>();
  for (const [step, event] of played.entries()) if (event.t === "arrive") arrivals.set(event.send, step);
  let paste: { step: number; epoch: number } | undefined;
  for (const [step, event] of played.entries()) {
    if (event.t !== "write") continue;
    if (event.text.startsWith("paste")) { paste = { step, epoch: event.epoch }; continue; }
    if (!paste) return "Enter without a paste";
    if (pin === undefined) return "typed with no confirmed pin";
    if (paste.epoch !== pin) return `typed generation ${paste.epoch} where the pin is ${pin}`;
    // the send that typed is the first one that went after this Enter
    const done = played.slice(step).find((later): later is Extract<Played, { t: "done" }> => later.t === "done" && later.ok);
    if (!done) return "a write no send answered for";
    const arrived = arrivals.get(done.send)!, typedAt = paste.step;
    if (moves.some((move) => move > arrived && move < typedAt)) return `send ${done.send} typed across a move`;
    if (against.some((at) => at > arrived && at < typedAt)) return `send ${done.send} typed after a lookup or report disagreed`;
    paste = undefined;
  }
  return undefined;
}

// 500 fixed schedules (Codex's review r18 seeds among them), 500 more in which herdr's report of the file also comes and goes,
// 500 more in which a first message waits behind a busy lane while panes move, and herdr answers with an empty snapshot,
// 256 reads naming nothing, or a late answer for the pane's ID naming another file or none, and 500 more in which reads
// naming nothing answer in reverse order (a newer one first, the older one held until later): a held message (ordinary, or a first message whose admission lookup is still out) gets Send now and saved copies, new
// and duplicate generations, their lookups answered in random order while Pi switches branches, goes missing, another pane moves
// and the pane's lane is busy; whatever is typed must keep the pin rule (pinRuleBroken)
unix.each((["lookups", "reports", "notices", "reverse"] as const).flatMap(kind => Array.from({ length: 500 }, (_, seed) => [kind, seed] as const)))(
  "Pi held message keeps the pin rule over random interleavings (%s, seed %d)", async (kind, seed) => {
  const random = seeded(seed), pick = <T,>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
  for (const id of ["p", "q", "s"]) forgetReports(id);
  const f = await fixture();
  f.pane.agent_status = "idle";
  const named = f.pane.agent_session ?? null;
  const played: Played[] = [];
  let epoch = 0;
  const select = async (entry: { id: string }) => { epoch++; await f.select(entry); };
  const writes: string[] = [];
  writes.push = (...texts: string[]) => {
    for (const text of texts) played.push({ t: "write", text, epoch });
    return Array.prototype.push.apply(writes, texts);
  };
  let shown = true;
  const { delivery, owner, frames, serialize, page } = writer(writes, async () => {
    const shot = await f.snapshot();
    return shown ? shot : { ...shot, panes: [{ ...f.pane, agent: null, agent_session: null }] } as SessionSnapshot;
  });
  cleanup.push(piWrites(f, writes));
  // the lookups of the sends played: each waits for its own gate, answered when the schedule says
  const gates = new Map<number, PromiseWithResolvers<void>>(), looked = new Map<number, Promise<unknown>>();
  // the lookups the schedule owns: a first message's admission and every send's (an ordinary hold's own is answered at once)
  const first = random() < 0.5;
  let draining = false, gating = first;
  f.reportRead = async phase => {
    const gate = phase === "start" && !draining ? gates.get(f.lookups()) : undefined;
    if (gate) await gate.promise;
  };
  const submitted = piTargets.submittedPi;
  spyOn(piTargets, "submittedPi").mockImplementation((paneId, atArrival) => {
    const lookup = f.lookups() + 1;
    if (gating) gates.set(lookup, Promise.withResolvers<void>());
    played.push({ t: "start", lookup });
    const submission = submitted(paneId, atArrival);
    looked.set(lookup, submission.looked.then((look) => {
      played.push({ t: "answer", lookup, target: look.seen !== undefined, epoch, report: f.pane.agent_session !== null });
    }));
    return submission;
  });
  let row: { id: string }, moved = false;
  const move = () => {
    played.push({ t: "move" });
    delivery.movePendingPane(moved ? "s" : "q", moved ? "q" : "s");
    moved = !moved;
  };
  if (first) {
    shown = false;
    // a first message may wait behind a busy lane, with another pane moving before it is listed
    const listing = kind === "notices" ? Promise.withResolvers<void>() : undefined;
    if (listing) void serialize("p", () => listing.promise);
    const launch = delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
    if (listing && random() < 0.5) move();
    listing?.resolve();
    row = await launch;
    shown = true;
  } else {
    f.missing(true);
    await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
    row = delivery.pending.list(owner, "p")[0]!;
    await serialize("p", () => {});
    await Promise.all(looked.values());
    f.missing(false);
    gating = true;
  }
  const saved = page(crypto.randomUUID());
  const sends: Promise<unknown>[] = [];
  const ops = ["send", "send", "send", "answer", "answer", "answer", "branch", "branch", "missing", "move", "lane",
    ...(kind === "reports" ? ["report", "report"] as const : []),
    ...(kind === "notices" ? ["report", "empty", "misses", "late", "late"] as const : []),
    ...(kind === "reverse" ? ["report", "report", "late", "late", "late", "miss", "miss"] as const : [])] as const;
  // a read of the pane's report by herdr's snapshot, asked now and answered when `answer` resolves
  let reads = 0;
  const snapshotRead = (shown: HerdrPane["agent_session"], answer?: Promise<void>) => {
    const read = ++reads;
    played.push({ t: "ask", read });
    return answered(async () => {
      await answer;
      played.push({ t: "read", read, report: !shown ? "none" : shown.value === named?.value ? "named" : "other" });
      return { panes: [{ ...f.pane, pane_id: "p", agent_session: shown }] } as unknown as SessionSnapshot;
    });
  };
  // answers for the pane's ID asked now and answered when the schedule says (another file's report, or none)
  const lateAnswers: PromiseWithResolvers<void>[] = [], lateDone: Promise<unknown>[] = [];
  let id = 2, generation = 0, busy: PromiseWithResolvers<void> | undefined;
  for (let step = 0; step < 12; step++) {
    const op = pick(ops);
    if (op === "send") {
      const send = id++, fresh = generation === 0 || random() < 0.6, use = fresh ? generation++ : Math.floor(random() * generation);
      played.push({ t: "arrive", send });
      const sent = pick(["steer", "saved"] as const) === "steer"
        ? delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: send, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: use })
        : delivery.pendingFrames.submit(saved, { ...firstFrame, id: send, delivery: "immediate", resend_id: row.id, resend_generation: use });
      sends.push(sent.then(() => { played.push({ t: "done", send, ok: (replyTo(frames, send) as { ok?: boolean } | undefined)?.ok === true }); }));
    } else if (op === "answer") {
      const waiting = [...gates.entries()].filter(([lookup]) => lookup <= f.lookups());
      if (!waiting.length) continue;
      const [lookup, gate] = pick(waiting);
      gates.delete(lookup);
      gate.resolve();
      await f.lookup.mock.results[lookup - 1]?.value;
      await looked.get(lookup);
    } else if (op === "branch") await select(pick([f.a, f.b]));
    else if (op === "missing") f.missing(random() < 0.3);
    else if (op === "report") f.pane.agent_session = random() < 0.5 ? null : named;
    else if (op === "empty") await answered(async () => ({ panes: [], agents: [] }) as unknown as SessionSnapshot);
    else if (op === "misses") {
      f.pane.agent_session = null;
      for (let read = 0; read < 256; read++) await snapshotRead(null);
    } else if (op === "miss") {
      f.pane.agent_session = null;
      await snapshotRead(null);
    } else if (op === "late") {
      const waiting = lateAnswers.shift();
      if (waiting && random() < 0.5) { waiting.resolve(); await lateDone.shift(); continue; }
      if (waiting) lateAnswers.unshift(waiting);
      const gate = Promise.withResolvers<void>(), shown = random() < 0.5 && named ? { ...named, value: named.value + ".other" } : null;
      lateAnswers.push(gate);
      lateDone.push(snapshotRead(shown, gate.promise));
    } else if (op === "move") move();
    else if (busy) { busy.resolve(); busy = undefined; }
    else {
      const held = busy = Promise.withResolvers<void>();
      void serialize("p", () => held.promise);
    }
  }
  draining = true;
  gates.forEach((gate) => gate.resolve());
  for (const gate of lateAnswers) gate.resolve();
  busy?.resolve();
  f.missing(false);
  await Promise.all(sends);
  await serialize("p", () => {});
  await Promise.all([...looked.values(), ...lateDone]);
  expect(pinRuleBroken(played)).toBeUndefined();
});

// --- review r18 of #6972 (Codex probes r18-repro.ts, r18-moves.ts, r18-evidence.ts, r18-reports.ts): a move never discards what
// a lookup confirmed, and a message's pin judges herdr's reports from its first send ---

/** Each submission lookup made from now, in the order sends asked them: awaiting one waits for that lookup itself. */
function submissionLookups(): Promise<unknown>[] {
  const looks: Promise<unknown>[] = [], submitted = piTargets.submittedPi;
  spyOn(piTargets, "submittedPi").mockImplementation((paneId, atArrival) => {
    const submission = submitted(paneId, atArrival);
    looks.push(submission.looked);
    return submission;
  });
  return looks;
}

// a launched Pi's first message (no page asked it) is held; another pane moves while its admission lookup confirms A; Pi then
// goes to B and Send now is refused
unix("First Pi message whose admission lookup confirmed A across another pane's move is never sent to B", async () => {
  for (const id of ["p", "q", "s"]) forgetReports(id);
  const f = await fixture();
  f.pane.agent_status = "idle";
  const writes: string[] = [];
  const { delivery, owner, frames, serialize } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const gate = Promise.withResolvers<void>();
  f.reportRead = async phase => { if (phase === "start" && f.lookups() === 1) await gate.promise; };
  const launch = delivery.queueFirstMessage("p", "FIRST", "pi", null, 41001);
  await f.lookupStarted;
  delivery.movePendingPane("q", "s");
  gate.resolve();
  const row = await launch;
  await serialize("p", () => {});
  expect(row.state).toBe("held");
  expect(writes).toEqual([]);
  const a = await f.lookup.mock.results[0]?.value as { selection: { generation: string } };
  expect(a).toMatchObject({ selection: { leaf: "A" } });
  await f.select(f.b);
  await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: 0 });
  await serialize("p", () => {});
  const b = await f.lookup.mock.results[1]?.value as { selection: { generation: string } };
  expect(b).toMatchObject({ selection: { leaf: "B" } });
  expect(b.selection.generation).not.toBe(a.selection.generation);
  expect(writes).toEqual([]);
  expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// another pane moves as a lookup confirms A (as it starts, between its reads, after it, or not at all), for a first message's
// admission or a Send now refused meanwhile; then Pi goes to B, or to B and back to A (a new generation), or stays
unix.each((["launch", "steer"] as const).flatMap(first => (["steer", "saved"] as const).flatMap(last =>
  (["start", "again", "after", "none"] as const).flatMap(when => (["B", "ABA", "stable"] as const).map(change => [first, last, when, change] as const)))))(
  "Pi message whose lookup confirmed A while another pane moved keeps A (%s, retry %s, move %s, %s)", async (first, last, when, change) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    const writes: string[] = [];
    const { delivery, owner, page, frames, serialize } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const saved = page(crypto.randomUUID());
    let row: { id: string; state?: string } | undefined;
    if (first === "steer") {
      f.missing(true);
      await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" });
      row = delivery.pending.list(owner, "p")[0]!;
      await serialize("p", () => {});
      expect(row.state).toBe("held");
      expect(await f.lookup.mock.results[0]?.value).toBeNull();
      f.missing(false);
    }
    const send = (id: number, route: string, generation: number) => route === "saved"
      ? delivery.pendingFrames.submit(saved, { ...firstFrame, id, delivery: "immediate", resend_id: row!.id, resend_generation: generation })
      : delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row!.id, resend_generation: generation });
    const lane = Promise.withResolvers<void>();
    const busy = serialize("p", () => lane.promise);
    const index = f.lookup.mock.results.length;
    const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    f.reportRead = async phase => {
      if (phase === (when === "again" ? "again" : "start") && f.lookups() === index + 1) { reached.resolve(); await release.promise; }
    };
    const looks = submissionLookups();
    const attempt = first === "launch" ? delivery.queueFirstMessage("p", "FIRST", "pi", null, 41001) : send(2, "steer", 0);
    await reached.promise;
    if (when === "start" || when === "again") delivery.movePendingPane("q", "s");
    release.resolve();
    const a = await f.lookup.mock.results[index]?.value as { selection: { generation: string } };
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    await looks[0];
    if (when === "after") delivery.movePendingPane("q", "s");
    if (first === "steer") f.missing(true);
    lane.resolve();
    await busy;
    const launched = await attempt;
    await serialize("p", () => {});
    if (first === "launch") {
      row = launched as { id: string; state: string };
      expect(row.state).toBe("held");
    } else {
      expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
      f.missing(false);
    }
    expect(writes).toEqual([]);
    if (change !== "stable") await f.select(f.b);
    if (change === "ABA") await f.select(f.a);
    const retry = f.lookup.mock.results.length;
    await send(3, last, first === "launch" ? 0 : 1);
    await serialize("p", () => {});
    const b = await f.lookup.mock.results[retry]?.value as { selection: { generation: string } };
    expect(b).toMatchObject({ selection: { leaf: change === "B" ? "B" : "A" } });
    expect(b.selection.generation === a.selection.generation).toBe(change === "stable");
    expect(writes).toEqual(change === "stable" ? ["paste:A", "Enter:A"] : []);
    expect((replyTo(frames, 3) as { ok?: boolean } | undefined)?.ok).toBe(change === "stable");
  },
);

// two Send nows of an unpinned first message overlap: herdr names A's file to the first one's reads, then stops naming it; the
// second's lookup confirms A first: the pin judges the first one's reads too, so neither is typed
unix("Pi message pinned by an overlapping Send now is judged on the first Send now's reads of herdr's report too", async () => {
  for (const id of ["p", "q", "s"]) forgetReports(id);
  const f = await fixture();
  f.pane.agent_status = "idle";
  const report = f.pane.agent_session!;
  f.pane.agent_session = null;
  f.missing(true);
  const writes: string[] = [];
  const { delivery, owner, page, frames, serialize } = writer(writes, f.snapshot);
  cleanup.push(piWrites(f, writes));
  const other = page(crypto.randomUUID());
  const row = await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001);
  await serialize("p", () => {});
  expect(row.state).toBe("held");
  expect(await f.lookup.mock.results[0]?.value).toBeNull();
  f.missing(false);
  const lane = Promise.withResolvers<void>(), foreground = Promise.withResolvers<void>(), reports = Promise.withResolvers<void>();
  const busy = serialize("p", () => lane.promise);
  const steer = (who: Client, id: number) => delivery.pendingFrames["pending-action"](who,
    { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: 0 });
  const sent: (string | null)[] = [];
  f.told = (call, agent) => {
    if (call === 2 || call === 3) sent.push(agent.agent_session?.value ?? null);
    if (sent.length === 2) reports.resolve();
  };
  let checks = 0;
  f.after = async call => { if (call === 2 && ++checks === 2) await foreground.promise; };
  const looks = submissionLookups();
  f.pane.agent_session = report;
  const first = steer(owner, 2);
  await reports.promise;
  expect(sent).toEqual([f.path, f.path]);
  f.pane.agent_session = null;
  const duplicate = steer(other, 3);
  const quick = await f.lookup.mock.results[2]?.value as { selection?: unknown };
  expect(quick).toMatchObject({ selection: { leaf: "A" } });
  expect(sent).toEqual([f.path, f.path, null, null]);
  await looks[1];
  foreground.resolve();
  const slow = await f.lookup.mock.results[1]?.value as { selection?: unknown };
  expect(slow.selection).toEqual(quick.selection);
  await looks[0];
  lane.resolve();
  await busy;
  await Promise.all([first, duplicate]);
  await serialize("p", () => {});
  expect(writes).toEqual([]);
  for (const id of [2, 3]) expect(replyTo(frames, id)).toMatchObject({ ok: false, code: "pending_target_changed" });
});

// the same over every route: the first send sees herdr's report (or never), the other overtakes it to confirm A or waits; both
// confirm one generation; it is typed only if herdr's report never changed
unix.each((["first", "ordinary"] as const).flatMap(seed => (["steer", "saved"] as const).flatMap(send => (["steer", "saved"] as const).flatMap(copy =>
  (["overtake", "in order", "quiet", "always"] as const).map(mode => [seed, send, copy, mode] as const)))))(
  "Pi message sent twice at once is judged on every read of herdr's report since its first send (%s, %s, duplicate %s, %s)", async (seed, send, copy, mode) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    const named = f.pane.agent_session!;
    f.pane.agent_session = null;
    f.missing(true);
    const writes: string[] = [];
    const { delivery, owner, page, frames, serialize } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const other = page(crypto.randomUUID());
    const row = seed === "first"
      ? await delivery.queueFirstMessage("p", "FIRST", "pi", owner.data.connectionId, 41001)
      : (await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" }), delivery.pending.list(owner, "p")[0]!);
    await serialize("p", () => {});
    expect(row.state).toBe("held");
    expect(await f.lookup.mock.results[0]?.value).toBeNull();
    f.missing(false);
    const go = (id: number, route: string) => route === "saved"
      ? delivery.pendingFrames.submit(other, { ...firstFrame, id, delivery: "immediate", resend_id: row.id, resend_generation: 0 })
      : delivery.pendingFrames["pending-action"](seed === "first" && id === 3 ? other : owner,
        { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: 0 });
    const lane = Promise.withResolvers<void>(), foreground = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
    const busy = serialize("p", () => lane.promise);
    const sent: (string | null)[] = [], order: number[] = [];
    f.told = (call, agent) => {
      if (call === 2 || call === 3) sent.push(agent.agent_session?.value ?? null);
      if (sent.length === 2) ready.resolve();
    };
    f.looked = call => order.push(call);
    let checks = 0;
    f.after = async call => { if (call === 2 && ++checks === 2) await foreground.promise; };
    const looks = submissionLookups();
    if (mode !== "quiet") f.pane.agent_session = named;
    const first = go(2, send);
    await ready.promise;
    const before = mode === "quiet" ? null : f.path;
    expect(sent).toEqual([before, before]);
    if (mode !== "always") f.pane.agent_session = null;
    if (mode === "in order") {
      foreground.resolve();
      await f.lookup.mock.results[1]?.value;
      await looks[0];
    }
    const duplicate = go(3, copy);
    const b = await f.lookup.mock.results[2]?.value as { selection?: unknown };
    await looks[1];
    foreground.resolve();
    const a = await f.lookup.mock.results[1]?.value as { selection?: unknown };
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    expect(a.selection).toEqual(b.selection);
    const after = mode === "always" ? f.path : null;
    expect(sent).toEqual([before, before, after, after]);
    expect(order).toEqual(mode === "in order" ? [2, 3] : [3, 2]);
    await looks[0];
    lane.resolve();
    await busy;
    await Promise.all([first, duplicate]);
    await serialize("p", () => {});
    const stable = mode === "always" || mode === "quiet";
    expect(writes).toEqual(stable ? ["paste:A", "Enter:A"] : []);
    for (const id of [2, 3]) expect((replyTo(frames, id) as { ok?: boolean } | undefined)?.ok).toBe(stable);
  },
);

// --- review r19 of #6972 (Codex probes r19-repro.ts, r19-log.ts, r19-forward.ts): a message's owner hears herdr from its first
// send, so no pin is made that missed a read or a move ---

// a launched Pi's first message (no page asked it) confirms A while herdr names A's file; another pane moves as it is admitted
// or before it is listed; herdr then stops naming the file (an empty snapshot, or 256 reads naming nothing), keeps naming it,
// names it again, or never named it: Send now or a saved copy at p goes only if herdr's report of the file was never lost
unix.each((["early", "late", "none"] as const).flatMap(move => (["empty snapshot", "256 misses", "kept", "restored", "never named"] as const).flatMap(mode =>
  (["steer", "saved"] as const).map(route => [move, mode, route] as const))))(
  "First Pi message confirmed while herdr named its file is judged on every report since, across another pane's move (%s move, %s, %s)", async (move, mode, route) => {
    for (const id of ["p", "q", "s"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    const named = f.pane.agent_session ?? null;
    if (mode === "never named") f.pane.agent_session = null;
    const writes: string[] = [];
    const { delivery, owner, page, frames, serialize } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const saved = page(crypto.randomUUID());
    const lane = Promise.withResolvers<void>();
    const busy = serialize("p", () => lane.promise);
    const gate = Promise.withResolvers<void>();
    f.reportRead = async phase => { if (phase === "start" && f.lookups() === 1) await gate.promise; };
    const reports: (string | null)[] = [];
    f.told = (call, agent) => { if (call === 1) reports.push(agent.agent_session?.value ?? null); };
    const looks = submissionLookups();
    const launch = delivery.queueFirstMessage("p", "FIRST", "pi", null, 41001);
    await f.lookupStarted;
    if (move === "early") delivery.movePendingPane("q", "s");
    gate.resolve();
    const a = await f.lookup.mock.results[0]?.value as { selection?: unknown };
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    expect(reports).toEqual(mode === "never named" ? [null, null] : [f.path, f.path]);
    await looks[0];
    if (move === "late") delivery.movePendingPane("q", "s");
    f.pane.agent_session = null;
    lane.resolve();
    await busy;
    const row = await launch;
    await serialize("p", () => {});
    expect(row.state).toBe("held");
    expect(writes).toEqual([]);
    if (mode === "empty snapshot") await answered(async () => ({ panes: [], agents: [] }) as unknown as SessionSnapshot);
    if (mode === "256 misses") for (let read = 0; read < 256; read++) await answered(f.snapshot);
    if (mode === "restored") f.pane.agent_session = named;
    const next = f.lookup.mock.results.length;
    if (route === "steer") await delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: 0 });
    else await delivery.pendingFrames.submit(saved, { ...firstFrame, id: 2, delivery: "immediate", resend_id: row.id, resend_generation: 0 });
    await serialize("p", () => {});
    const b = await f.lookup.mock.results[next]?.value as { selection?: unknown };
    expect(b.selection).toEqual(a.selection);
    const ok = mode === "restored" || mode === "never named";
    expect(writes).toEqual(ok ? ["paste:A", "Enter:A"] : []);
    expect(replyTo(frames, 2)).toMatchObject(ok ? { ok: true } : { ok: false, code: "pending_target_changed" });
  },
);

// a launched Pi's first message confirmed A with herdr naming no file; another pane moves before it is listed (or as it is
// admitted, or not at all); a Send now at p is refused as herdr moves the pane p -> q, while its read of p answers late, with A's
// file, another file, or none; then a Send now or saved copy at q
unix.each((["late", "early", "none"] as const).flatMap(first => (["steer", "saved"] as const).flatMap(route =>
  (["before move", "before retry", "during retry", "after confirmation", "conflict during retry", "conflict after confirmation", "silent", "restored"] as const)
    .map(phase => [first, route, phase] as const))))(
  "First Pi message refused across its pane's move is judged on the late answer of its old ID (%s unrelated move, %s, %s)", async (first, route, phase) => {
    for (const id of ["p", "q", "s", "t"]) forgetReports(id);
    const f = await fixture();
    f.pane.agent_status = "idle";
    const report = f.pane.agent_session!;
    f.pane.agent_session = null;
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, page, block } = writer(writes, f.snapshot);
    cleanup.push(piWrites(f, writes));
    const saved = page(crypto.randomUUID());
    const lane = Promise.withResolvers<void>();
    block(lane.promise);
    const looks = submissionLookups();
    const launch = delivery.queueFirstMessage("p", "FIRST", "pi", null, 41001);
    if (first === "early") delivery.movePendingPane("s", "t");
    const a = await f.lookup.mock.results[0]?.value as { selection?: unknown };
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    await looks[0];
    if (first === "late") delivery.movePendingPane("s", "t");
    lane.resolve();
    const row = await launch;
    await serialize("p", () => {});
    expect(row.state).toBe("held");
    expect(writes).toEqual([]);
    const attempt = Promise.withResolvers<void>();
    block(attempt.promise);
    const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const conflict = phase.startsWith("conflict");
    const old = { ...f.pane, agent_session: phase === "silent" ? null : conflict ? { ...report, value: f.path + ".other" } : report };
    const reads: HerdrPane[] = [];
    f.told = (call, agent) => { if (call === 2) reads.push(agent); };
    f.reportRead = async stage => { if (stage === "again" && f.lookups() === 2) { asked.resolve(); await release.promise; } };
    f.lastRead = call => call === 2 ? old : { ...f.pane };
    spyOn(client, "paneProcessInfo").mockImplementation(async pane_id => {
      if (pane_id !== f.pane.pane_id) throw new client.HerdrError("pane_not_found", "gone");
      return { pane_id, shell_pid: 41000, foreground_processes: [...f.front] };
    });
    const pending = delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 2, pane_id: "p", pending_id: row.id, action: "steer", resend_generation: 0 });
    await asked.promise;
    expect(reads).toMatchObject([{ pane_id: "p", terminal_id: "p", agent_session: null }]);
    const answer = async () => {
      release.resolve();
      const confirmed = await f.lookup.mock.results[1]?.value as { selection?: unknown } | null;
      expect(reads).toHaveLength(2);
      expect(reads[1]).toEqual(old);
      if (conflict) expect(confirmed).toBeNull();
      else expect(confirmed?.selection).toEqual(a.selection);
      await looks[1];
    };
    if (phase === "before move") await answer();
    f.pane.pane_id = "q";
    delivery.movePendingPane("p", "q");
    for (const who of [owner, saved]) {
      const attached = who.data.attached.get("p");
      if (attached) who.data.attached.set("q", attached);
      who.data.attached.delete("p");
    }
    attempt.resolve();
    await pending;
    await serialize("p", () => {});
    expect(replyTo(frames, 2)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
    if (phase === "restored" || conflict) f.pane.agent_session = report;
    if (phase === "silent" || phase === "before retry" || phase === "restored") await answer();
    const wait = Promise.withResolvers<void>(), check = Promise.withResolvers<void>();
    block(wait.promise);
    f.reportRead = async stage => { if (stage === "start" && f.lookups() === 3) await check.promise; };
    const retry = route === "steer"
      ? delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 3, pane_id: "q", pending_id: row.id, action: "steer", resend_generation: 1 })
      : delivery.pendingFrames.submit(saved, { ...firstFrame, id: 3, pane_id: "q", delivery: "immediate", resend_id: row.id, resend_generation: 1 });
    if (phase.endsWith("during retry")) await answer();
    check.resolve();
    const b = await f.lookup.mock.results[2]?.value as { selection?: unknown };
    expect(b.selection).toEqual(a.selection);
    await looks[2];
    if (phase.endsWith("after confirmation")) await answer();
    wait.resolve();
    await retry;
    await serialize("q", () => {});
    const ok = phase === "silent" || phase === "restored";
    expect(writes).toEqual(ok ? ["paste:A", "Enter:A"] : []);
    expect(replyTo(frames, 3)).toMatchObject(ok ? { ok: true } : { ok: false, code: "pending_target_changed" });
  },
);

// --- review r20 of #6972 (Codex probe r20-repro.ts): a read naming nothing counts when it answers, in whatever order ---

// herdr names A's file to a Send now's reads, then a snapshot (or a roster's, or one of 256) is asked; a newer read naming
// nothing answers first, a retry arrives, and only then the older one answers, also naming nothing: all before any pin
unix.each((["ordinary", "launch"] as const).flatMap(seed => (["steer", "saved"] as const).flatMap(route =>
  (["snapshot", "roster", "256 misses", "one miss", "pin already made", "later retry", "same generation"] as const).map(mode => [seed, route, mode] as const))))(
  "Pi message is held by a read naming nothing that answers after a retry arrived, out of order (%s, %s, %s)", async (seed, route, mode) => {
    forgetReports("p");
    const f = await fixture();
    f.pane.agent_status = "idle";
    const named = f.pane.agent_session!;
    f.pane.agent_session = null;
    f.missing(true);
    const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), answeredSlow = Promise.withResolvers<void>();
    let untilSlow = 0;
    const writes: string[] = [];
    const { delivery, owner, frames, serialize, page } = writer(writes, async () => {
      if (!untilSlow || --untilSlow) return answered(f.snapshot);
      const old = await answered(async () => {
        const shot = await f.snapshot();
        asked.resolve();
        await release.promise;
        return shot;
      });
      expect(old.panes[0]?.agent_session).toBeNull();
      answeredSlow.resolve();
      return old;
    }, undefined, true);
    cleanup.push(piWrites(f, writes));
    const other = page(crypto.randomUUID());
    const row = seed === "launch"
      ? await delivery.queueFirstMessage("p", "FIRST", "pi", null, 41001)
      : (await delivery.pendingFrames.submit(owner, { ...firstFrame, id: 1, delivery: "hold" }), delivery.pending.list(owner, "p")[0]!);
    await serialize("p", () => {});
    expect(row.state).toBe("held");
    const identity = delivery.pending.get(seed === "launch" ? FIRST_MESSAGE_OWNER : owner, "p", row.id)!.identity;
    expect(identity.piSession).toBeUndefined();
    expect(await f.lookup.mock.results[0]?.value).toBeNull();
    f.missing(false);
    const steer = (id: number, generation: number) => delivery.pendingFrames["pending-action"](id === 3 && seed === "launch" ? other : owner,
      { type: "pending-action", id, pane_id: "p", action: "steer", pending_id: row.id, resend_generation: generation });
    const generation = mode === "same generation" ? 0 : 1;
    const again = () => route === "steer" ? steer(3, generation)
      : delivery.pendingFrames.submit(other, { ...firstFrame, id: 3, delivery: "immediate", resend_id: row.id, resend_generation: generation });
    // the Send now's last foreground check stays open, past both of its records: its pane snapshot is asked after both sightings
    const lane = Promise.withResolvers<void>(), foreground = Promise.withResolvers<void>(), observed = Promise.withResolvers<void>(), retryRead = Promise.withResolvers<void>();
    const seen: string[] = [];
    let checks = 0;
    f.after = async call => { if (call === 2 && ++checks === 2) await foreground.promise; };
    f.told = (call, pane) => {
      if (call !== 2) return;
      seen.push(pane.agent_session?.value ?? "none");
      if (seen.length === 2) observed.resolve();
    };
    void serialize("p", () => lane.promise);
    const looks = submissionLookups();
    f.pane.agent_session = named;
    const first = steer(2, 0);
    await observed.promise;
    expect(seen).toEqual([f.path, f.path]);
    f.pane.agent_session = null;
    // a first message's send reads once more, to check the launched process
    untilSlow = seed === "launch" ? 2 : 1;
    lane.resolve();
    await asked.promise;
    if (mode === "pin already made") {
      foreground.resolve();
      await f.lookup.mock.results[1]?.value;
      await looks[0];
    }
    if (mode === "roster") expect((await confirmedTargets({ ...await f.snapshot(), herdr_lifetime: "test" } as SessionSnapshot)).p).toBeTruthy();
    else if (mode !== "one miss") for (let read = 0; read < (mode === "256 misses" ? 256 : 1); read++) await answered(f.snapshot);
    f.pane.agent_session = named;
    const index = f.lookups();
    f.reportRead = async phase => { if (phase === "start" && f.lookups() === index + 1) await retryRead.promise; };
    const later = mode === "later retry";
    const retry = later ? undefined : again();
    if (!later) expect(f.lookups()).toBe(index + 1);
    release.resolve();
    await answeredSlow.promise;
    if (mode !== "pin already made") expect(identity.piSession).toBeUndefined();
    foreground.resolve();
    const a = await f.lookup.mock.results[1]?.value as { selection?: unknown };
    expect(a).toMatchObject({ selection: { leaf: "A" } });
    await first;
    expect(replyTo(frames, 2)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(writes).toEqual([]);
    retryRead.resolve();
    await (retry ?? again());
    await serialize("p", () => {});
    const b = await f.lookup.mock.results[index]?.value as { selection?: unknown };
    expect(b.selection).toEqual(a.selection);
    expect(writes).toEqual(later ? ["paste:A", "Enter:A"] : []);
    expect(replyTo(frames, 3)).toMatchObject(later ? { ok: true } : { ok: false, code: "pending_target_changed" });
  },
);

unix("Chat does not bind a file-tail questionnaire when a legacy Pi bridge names only the file", async () => {
  const f = await fixture(true);
  appendFileSync(f.path, line({ type: "message", id: "call", parentId: "B", message: {
    role: "assistant", content: [{ type: "toolCall", id: "q", name: "questionnaire", arguments: questionnaire.single }],
  } }));
  f.pane.agent_status = "blocked";
  spyOn(live, "liveScreen").mockImplementation(async () => {
    // The socket can disappear before the separate key-safety check.
    await f.stopLegacy?.();
    return questionnaire.screens.single;
  });
  await expect(paneConversation("p")).rejects.toBeInstanceOf(ConversationUnavailable);
  expect((await readKnownPrompt("p", f.pane, "pi")).prompt).toBeNull();
});

unix("Chat switch during foreground check of final lookup", async () => {
  const f = await fixture();
  let reads = 0;
  f.after = async () => { if (++reads === 2) await f.select(f.b); };
  const page = await paneConversation("p");
  expect(page.turns.at(-1)?.parts.at(-1)).toMatchObject({ text: "B" });
});

unix("Chat expanded tool output follows the selected leaf", async () => {
  const f = await fixture();
  const call = { type: "message", id: "call", parentId: "A", message: { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "demo" } }] } };
  const result = { type: "message", id: "result", parentId: "call", message: {
    role: "toolResult", toolCallId: "read1", toolName: "read", content: [
      { type: "text", text: "selected output" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAAN" },
    ],
  } };
  appendFileSync(f.path, [call, result, message("other", "B", "assistant")].map(line).join(""));
  await f.select(f.a, call, result);
  await paneConversation("p");
  expect(await toolOutput("p", "read1")).toBe("selected output");
  expect((await conversationImage("p", "pi:read1:0"))?.mediaType).toBe("image/png");
  await f.select(f.b);
  expect(await toolOutput("p", "read1")).toBeNull();
  expect(await conversationImage("p", "pi:read1:0")).toBeNull();
});

unix("A-B-A and replay of identical started event invalidates the old Pi card", async () => {
  const f = await fixture();
  const call = { type: "message", id: "open", parentId: "A", message: { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", id: "ask1", name: "ask_user" }] } };
  appendFileSync(f.path, line(call));
  await f.select(f.a, call);
  const started = { version: 1, flowId: "form", createdAt: 111, toolCallId: "ask1", source: "tool",
    questions: [{ id: "q", prompt: "Proceed?", options: [{ value: "yes", label: "Yes" }] }] };
  f.bus.emit(PI_ASK_EVENTS.started, started);
  const transcript = await pi.piTranscriptPath("p");
  const bound = transcript && "path" in transcript && await bindPiAsk("p", transcript);
  if (!bound) throw new Error("Missing Pi card");
  const card = piAskUserPrompt("p", f.path, bound);
  await f.select(f.b);
  await f.select(f.a, call);
  f.bus.emit(PI_ASK_EVENTS.started, started);
  const sent: unknown[] = [];
  f.bus.on(PI_ASK_EVENTS.submit, ({ requestId, response }) => {
    sent.push(response);
    f.bus.emit(PI_ASK_EVENTS.submitResult, { requestId, ok: true });
  });
  const reply = await answerPiAskUser("p", card, { pane_id: "p", prompt_id: card.id, option_index: 0 }, new AbortController().signal);
  expect(sent).toEqual([]);
  expect(reply.response.status).toBe(409);
  // The switch could also occur after the host's rebind but before the socket receives the request.
  const submit = async (generation?: string) => (await fetch("http://localhost/v1/submit", {
    unix: bound.socket, method: "POST", body: JSON.stringify({
      flowId: started.flowId, createdAt: started.createdAt, sessionFile: bound.sessionFile, generation, response: { kind: "cancel" },
    }),
  })).json();
  expect(await submit(bound.generation)).toMatchObject({ ok: false, error: "flow_not_found" });
  expect(await submit()).toMatchObject({ ok: false, error: "flow_not_found" });
  expect(sent).toEqual([]);
  const current = await pi.piTranscriptPath("p");
  if (!current || !("path" in current) || !current.selection) throw new Error("Missing live selection");
  expect(await submit(current.selection.generation)).toEqual({ ok: true });
  expect(sent).toEqual([{ kind: "cancel" }]);
  await f.select(f.b);
  await f.select(f.a, call);
  f.bus.emit(PI_ASK_EVENTS.started, started);
  f.missing();
  expect(await submit()).toMatchObject({ ok: false, error: "flow_not_found" });
  expect(sent).toHaveLength(1);
});
