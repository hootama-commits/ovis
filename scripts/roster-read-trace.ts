import type { Locator, Page } from "playwright-core";

/**
 * A check that makes a pane an agent and waits for its Agents row (`steps`), traced so that a row that never shows says
 * where the roster was lost. The page reads its own PC's roster on each `machines-changed` notice of its socket
 * (apps/web/src/lib/machineEventStream.ts): at once, or, while that subscription's read is out, once more after it; an
 * answer is dropped when the subscription ended meanwhile, or not applied when a newer read was (rosterLedger.ts), and
 * a read whose request stays pending holds the follow-up back. `rowShown` waits for the row and, if it never shows, names
 * what was observed (each notice and its socket, each read with its request id, status, body and times, each socket
 * close and `machine-events-ended`), what that implies under the page's rules (`inferred`, `unknown` where the trace
 * cannot tell), the roster the Agents list holds and the row as drawn. The page is restored whatever happens; nothing
 * here waits but `rowShown`'s one wait.
 */
export async function traceRosterRow(page: Page, machineId: string, paneId: string, steps: (rowShown: (row: Locator) => Promise<void>) => Promise<void>): Promise<void> {
  let failed = false;
  try {
    await page.evaluate(startRosterReadTrace);
    await steps(async (row) => {
      await row.waitFor().catch(async (cause: unknown) => {
        const state = await rosterRowState(page, machineId, paneId).catch((error: unknown) => `unreadable: ${String(error)}`);
        throw new Error(`the Agents row of ${paneId} never showed: ${JSON.stringify(state)}`, { cause });
      });
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await page.evaluate(endRosterReadTrace).catch((error: unknown) => {
      if (!failed) throw error;
      console.error(`roster trace: the page could not be restored after the failure above: ${String(error)}`);
    });
  }
}

interface TraceEntry { at: number; [field: string]: unknown }
interface RosterTrace { since: number; entries: TraceEntry[]; end: () => void }
type TracedWindow = Window & { __rosterReadTrace?: RosterTrace };

function startRosterReadTrace(): void {
  const traced = window as TracedWindow;
  traced.__rosterReadTrace?.end();
  const since = Date.now();
  const entries: TraceEntry[] = [];
  const restores: { what: string; undo: () => void }[] = [];
  traced.__rosterReadTrace = { since, entries, end: () => {
    if (traced.__rosterReadTrace?.entries === entries) delete traced.__rosterReadTrace;
    const failed: string[] = [];
    for (const { what, undo } of restores.splice(0).reverse()) {
      try {
        undo();
      } catch (error) {
        failed.push(`${what}: ${String(error)}`);
      }
    }
    if (failed.length > 0) throw new Error(`roster trace: not restored: ${failed.join("; ")}`);
  } };
  const note = (entry: Record<string, unknown>): TraceEntry => {
    const kept: TraceEntry = { at: Date.now() - since, ...entry };
    entries.push(kept);
    if (entries.length > 60) entries.shift();
    return kept;
  };
  // the trace only looks: whatever goes wrong in a look is noted, and the app's own call goes on as it would
  const attempt = <T>(what: string, look: () => T): T | null => {
    try {
      return look();
    } catch (error) {
      try {
        note({ traceError: `${what}: ${String(error)}` });
      } catch {}
      return null;
    }
  };
  const observe = (what: string, look: () => void): void => {
    attempt(what, look);
  };
  const sockets = new WeakMap<WebSocket, number>();
  let lastSocket = 0;
  const socketOf = (socket: WebSocket): number => {
    const known = sockets.get(socket);
    if (known !== undefined) return known;
    lastSocket += 1;
    const id = lastSocket;
    sockets.set(socket, id);
    const closed = (event: CloseEvent): void => observe("close", () => { note({ socket: id, closed: event.code }); });
    socket.addEventListener("close", closed);
    restores.push({ what: `close listener of socket ${id}`, undo: () => socket.removeEventListener("close", closed) });
    return id;
  };
  let reads = 0;
  // a notice the app reads reads in the same task: a read started before that task ends started with that notice
  let answering: TraceEntry | null = null;
  const rosterOf = (body: unknown): unknown => {
    const machines = body !== null && typeof body === "object" ? (body as { machines?: unknown }).machines : undefined;
    if (!Array.isArray(machines)) return "no machines list";
    const local = (machines as { id?: unknown; snapshot?: { order_epoch?: string; workspaces?: { workspace_id: string }[]; panes?: { pane_id: string; agent?: string | null; agent_status?: string }[] } | null }[])
      .find((machine) => machine?.id === "local")?.snapshot;
    if (!local) return "no local snapshot";
    const workspaces = (local.workspaces ?? []).map((workspace) => workspace.workspace_id);
    const panes = (local.panes ?? []).map((pane) => `${pane.pane_id}:${pane.agent ?? "-"}:${pane.agent_status ?? "?"}`);
    return { order_epoch: local.order_epoch, workspaces, panes };
  };

  try {
    const fetched = window.fetch;
    window.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const traced = attempt("read start", (): TraceEntry | null => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
        if (url.pathname !== "/api/machines") return null;
        reads += 1;
        const read = note({ read: reads, state: "pending" });
        if (answering !== null) {
          read["withNotice"] = answering["notice"];
          read["socket"] = answering["socket"];
          answering["readStarted"] = reads;
        }
        return read;
      });
      const response = fetched(input, init);
      if (traced === null) return response;
      // the app's read ends with its body (rosterFeed.ts readRoster), or at the headers of an answer that is not ok,
      // whose body it never reads: until then the read is pending, whatever its headers said
      response.then((answer) => observe("read headers", () => {
        traced["headersAt"] = Date.now() - since;
        traced["status"] = answer.status;
        traced["ok"] = answer.ok;
        if (!answer.ok) {
          traced["state"] = "answered";
          traced["doneAt"] = traced["headersAt"];
          traced["body"] = "not read by the app: the answer is not ok";
          return;
        }
        traced["body"] = "pending";
        let body: Promise<unknown>;
        try {
          body = answer.clone().json();
        } catch (error) {
          traced["body"] = `not readable here: ${String(error)}`;
          return;
        }
        body.then((parsed) => observe("read body", () => {
          traced["state"] = "answered";
          traced["doneAt"] = Date.now() - since;
          traced["body"] = "parsed";
          traced["roster"] = rosterOf(parsed);
        }), (error: unknown) => observe("read body", () => {
          traced["state"] = "answered";
          traced["doneAt"] = Date.now() - since;
          traced["body"] = `not parsed: ${String(error)}`;
        }));
      }), (error: unknown) => observe("read failure", () => {
        traced["state"] = "failed";
        traced["doneAt"] = Date.now() - since;
        traced["error"] = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }));
      return response;
    }, fetched);
    restores.push({ what: "fetch", undo: () => {
      window.fetch = fetched;
    } });

    // a routed page's WebSocket is Playwright's own class: `send` is patched where it is defined
    let sender: object | null = WebSocket.prototype;
    while (sender !== null && !Object.hasOwn(sender, "send")) sender = Object.getPrototypeOf(sender) as object | null;
    const owner = sender;
    const send = owner === null ? undefined : Object.getOwnPropertyDescriptor(owner, "send");
    if (owner !== null && send !== undefined && typeof send.value === "function") {
      const sendNow = send.value as WebSocket["send"];
      Object.defineProperty(owner, "send", { ...send, value(this: WebSocket, data: Parameters<WebSocket["send"]>[0]) {
        observe("send", () => {
          if (typeof data !== "string" || !data.includes("\"machine-events\"")) return;
          const frame = JSON.parse(data) as { type?: string; enabled?: boolean; notify?: boolean };
          if (frame.type !== "machine-events") return;
          const kind = frame.enabled ? (frame.notify ? "notify" : "events") : "off";
          note({ socket: socketOf(this), subscribe: kind });
        });
        return sendNow.call(this, data);
      } });
      restores.push({ what: "WebSocket send", undo: () => Object.defineProperty(owner, "send", send) });
    } else note({ subscriptions: "not traceable: no WebSocket send method on its prototypes" });

    const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data")!;
    // every reader of a message reads its data again: each message is noted once
    const noted = new WeakSet<MessageEvent>();
    Object.defineProperty(MessageEvent.prototype, "data", { ...data, get(this: MessageEvent) {
      const raw: unknown = data.get!.call(this);
      observe("message", () => {
        if (noted.has(this) || !(this.target instanceof WebSocket) || typeof raw !== "string") return;
        const notice = raw.startsWith("{\"type\":\"machines-changed\"");
        if (!notice && !raw.startsWith("{\"type\":\"machine-events-ended\"")) return;
        noted.add(this);
        const frame = JSON.parse(raw) as { revision?: unknown; use?: unknown };
        const socket = this.target;
        if (!notice) {
          note({ socket: socketOf(socket), ended: frame.use ?? null });
          return;
        }
        const entry = note({ socket: socketOf(socket), readyState: socket.readyState, notice: frame.revision ?? null });
        answering = entry;
        queueMicrotask(() => observe("notice", () => {
          if (answering === entry) answering = null;
        }));
      });
      return raw;
    } });
    restores.push({ what: "MessageEvent data", undo: () => Object.defineProperty(MessageEvent.prototype, "data", data) });
  } catch (error) {
    traced.__rosterReadTrace?.end();
    throw error;
  }
}

function endRosterReadTrace(): void {
  (window as TracedWindow).__rosterReadTrace?.end();
}

/**
 * The trace, each notice and read with what it implies under the page's rules (`inferred`), the roster the Agents list
 * holds (`held`) and the row as drawn. A read is tied to a notice's subscription only when it started in that notice's
 * task; what is not tied to one subscription's own events is `unknown`.
 */
async function rosterRowState(page: Page, machineId: string, paneId: string): Promise<unknown> {
  return page.evaluate(([machine, pane]: readonly [string, string]) => {
    const entries = (window as Window & { __rosterReadTrace?: { entries: Record<string, unknown>[] } }).__rosterReadTrace?.entries ?? [];
    const num = (value: unknown): number => typeof value === "number" ? value : Number.NaN;
    const reads = entries.filter((entry) => typeof entry["read"] === "number");
    const ownReads = (socket: unknown) => reads.filter((read) => read["socket"] !== undefined && read["socket"] === socket);
    const endedOn = (socket: unknown, from: number, to: number) => entries.some((entry) => entry["socket"] === socket
      && (typeof entry["closed"] === "number" || "ended" in entry) && num(entry["at"]) >= from && num(entry["at"]) <= to);
    const trace = entries.map((entry) => {
      if (typeof entry["notice"] !== "undefined" && typeof entry["read"] !== "number") {
        if (typeof entry["readStarted"] === "number") return { ...entry, inferred: `read #${String(entry["readStarted"])} at once` };
        const out = ownReads(entry["socket"]).filter((read) => num(read["at"]) <= num(entry["at"]) && (read["state"] === "pending" || num(read["doneAt"]) >= num(entry["at"])));
        return { ...entry, inferred: out.length > 0 ? `read once more after #${String(out.at(-1)!["read"])} (readAgain)` : "unknown" };
      }
      if (typeof entry["read"] !== "number") return entry;
      if (entry["socket"] === undefined) return { ...entry, inferred: "unknown: not started with a notice" };
      if (entry["state"] === "pending") {
        const stage = entry["headersAt"] === undefined ? "no headers yet" : entry["body"] === "pending" ? "headers in, body pending" : `headers in, body ${String(entry["body"])}`;
        return { ...entry, inferred: `pending (${stage}): its subscription's follow-up read waits behind it` };
      }
      if (entry["state"] === "failed") return { ...entry, inferred: "failed: no roster from it" };
      if (endedOn(entry["socket"], num(entry["at"]), num(entry["doneAt"]))) return { ...entry, inferred: "dropped: its subscription ended while it was out" };
      if (entry["ok"] !== true || entry["body"] !== "parsed" || entry["roster"] === "no machines list") return { ...entry, inferred: "not applied: no roster in the answer (retried after 5 s)" };
      const overtaken = reads.some((other) => num(other["read"]) > num(entry["read"]) && other["state"] === "answered" && num(other["doneAt"]) < num(entry["doneAt"]));
      return { ...entry, inferred: overtaken ? "unknown: a later read answered first, and only one tied to this subscription could say" : "applied unless a read outside the trace overtook it" };
    });
    let held: unknown;
    try {
      held = heldRoster();
    } catch (error) {
      held = { error: `the Agents list's props could not be read: ${String(error)}` };
    }
    // a DOM node keeps the fiber it was made with, which after an update may be the one not committed: the props are
    // read on the committed tree, found from the root both trees share
    function heldRoster(): unknown {
      const section = document.querySelector(".agents-sidebar");
      if (!section) return "no Agents list";
      const fiberKey = Object.keys(section).find((name) => name.startsWith("__reactFiber$"));
      type Fiber = { tag?: number; stateNode?: unknown; memoizedProps?: { machines?: unknown }; return?: Fiber | null; child?: Fiber | null; sibling?: Fiber | null };
      const own = fiberKey ? (section as unknown as Record<string, Fiber>)[fiberKey] : undefined;
      if (!own) return { unknown: "no React fiber on the Agents list" };
      let top = own;
      while (top.return) top = top.return;
      const committed = top.tag === 3 ? (top.stateNode as { current?: Fiber } | null)?.current : undefined;
      if (!committed) return { unknown: "no React root above the Agents list" };
      const parentOf = new Map<Fiber, Fiber>();
      const stack: Fiber[] = [committed];
      let found: Fiber | undefined;
      while (stack.length > 0 && found === undefined) {
        const fiber = stack.pop()!;
        if (fiber.stateNode === section) found = fiber;
        for (let child = fiber.child; child; child = child.sibling) {
          parentOf.set(child, fiber);
          stack.push(child);
        }
        if (parentOf.size > 200_000) return { unknown: "the committed tree is too large to search" };
      }
      if (found === undefined) return { unknown: "the Agents list is not in the committed tree" };
      let fiber: Fiber | undefined = found;
      while (fiber && !Array.isArray(fiber.memoizedProps?.machines)) fiber = parentOf.get(fiber);
      if (!fiber) return { unknown: "no machines prop above the Agents list in the committed tree" };
      const machines = fiber.memoizedProps!.machines as { id: string; state?: string; snapshot?: { workspaces?: { workspace_id: string }[]; panes?: { pane_id: string; workspace_id?: string; agent?: string | null; agent_status?: string }[] } | null }[];
      const row = machines.find((candidate) => candidate.id === machine);
      if (!row) return { source: "the Agents list's machines prop, committed tree", machine: "absent" };
      const target = row.snapshot?.panes?.find((candidate) => candidate.pane_id === pane);
      const workspace = target?.workspace_id;
      const listed = workspace !== undefined && row.snapshot?.workspaces?.some((candidate) => candidate.workspace_id === workspace) === true;
      return {
        source: "the Agents list's machines prop, committed tree",
        state: row.state,
        pane: target ? `${target.agent ?? "-"}:${target.agent_status ?? "?"}` : "absent",
        workspace: workspace === undefined ? "unknown" : `${workspace} ${listed ? "listed" : "absent"}`,
      };
    }
    const section = document.querySelector(".agents-sidebar");
    const drawn = section?.querySelector<HTMLElement>(`.agent-item[data-machine="${CSS.escape(machine)}"][data-pane="${CSS.escape(pane)}"]`) ?? null;
    const toggle = (selector: string) => section?.querySelector(selector)?.getAttribute("aria-expanded") ?? null;
    return {
      held,
      drawn: drawn === null ? "absent" : { hidden: drawn.hidden, hiddenBy: drawn.closest("[hidden]")?.className ?? null, boxes: drawn.getClientRects().length },
      agentsSection: toggle(".agent-section-toggle"),
      resting: { expanded: toggle(".agent-resting-label .agent-background-toggle"), label: section?.querySelector(".agent-resting-label")?.textContent?.trim() ?? null },
      filter: document.querySelector<HTMLInputElement>(".sidebar-filter-input")?.value ?? null,
      rows: [...section?.querySelectorAll<HTMLElement>(".agent-item") ?? []].map((item) => `${item.dataset["machine"]}/${item.dataset["pane"]}${item.hidden ? " hidden" : ""}`),
      trace,
    };
  }, [machineId, paneId] as const);
}
