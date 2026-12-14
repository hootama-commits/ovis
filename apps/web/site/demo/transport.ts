import type { MachineEvent } from "../../../../packages/protocol/protocol.ts";
import panesFixture from "./fixtures/panes.json";
import { type SseListener, sseListeners, readRoster, preferences, chats, conversationChanged, STREAM_DEMO, snapshot } from "./state.ts";
import { now, finishDemoTurn } from "./turns.ts";
import { route } from "./pcRoutes.ts";
import { DemoSocket } from "./socket.ts";

// the client reads this to know it is the demo (apps/web/src/lib/demo.ts)
Reflect.set(window, "__ovisDemo", true);

const realFetch = window.fetch.bind(window);
window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
  if (!url.pathname.startsWith("/api/")) return realFetch(input, init);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  return route(url, method.toUpperCase(), init, input);
}) as typeof window.fetch;


const RealEventSource = window.EventSource;
class DemoEventSource extends EventTarget {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSED = 2;
  readonly url: string;
  readyState = 1;
  onmessage: SseListener | null = null;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private readonly listener: SseListener = (event) => { this.onmessage?.(event); this.dispatchEvent(new MessageEvent("message", { data: event.data })); };
  constructor(url: string) {
    super();
    this.url = url;
    sseListeners.add(this.listener);
    setTimeout(() => {
      this.onopen?.(new Event("open"));
      this.listener(new MessageEvent("message", { data: JSON.stringify({ type: "machines", machines: readRoster() } satisfies MachineEvent) }));
      this.listener(new MessageEvent("message", { data: JSON.stringify({ type: "preferences", preferences } satisfies MachineEvent) }));
    }, 30);
  }
  close(): void { this.readyState = 2; sseListeners.delete(this.listener); }
}
window.EventSource = function (url: string | URL, init?: EventSourceInit) {
  const target = new URL(String(url), location.href);
  return target.pathname === "/api/machines/events" ? (new DemoEventSource(target.href) as unknown as EventSource) : new RealEventSource(url, init);
} as unknown as typeof EventSource;

const RealWebSocket = window.WebSocket;
window.WebSocket = function (url: string | URL, protocols?: string | string[]) {
  const target = new URL(String(url), location.href);
  return target.pathname === "/ws" ? (new DemoSocket(target.href) as unknown as WebSocket) : new RealWebSocket(url, protocols);
} as unknown as typeof WebSocket;
for (const name of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"] as const) Object.defineProperty(window.WebSocket, name, { value: RealWebSocket[name] });


function finishOpeningTurn(): void {
  const chat = chats.get("api");
  const paneId = panesFixture.api;
  const turn = chat?.turns.filter((turn) => turn.role === "assistant" && !turn.end_ts).at(-1);
  if (!chat || !turn || turn.role !== "assistant") return;
  turn.parts.push(
    // Claude: its own call id, and `ok` from the unflagged tool_result that answered it
    { kind: "tool", name: "Bash", summary: "bun test metrics", input: JSON.stringify({ command: "bun test metrics" }, null, 2), output: " 6 pass\n 0 fail\nRan 6 tests across 1 file. [201ms]", call_id: "toolu_demo_api_metrics_test", state: "ok" },
    { kind: "text", phase: "final_answer", text: "Added `payments_idempotent_replays_total`, incremented where a stored response is replayed, and exposed with the other counters on `/metrics`. 6 tests pass." },
  );
  turn.end_ts = now();
  conversationChanged(paneId);
  finishDemoTurn(paneId);
}
if (Reflect.get(window, "__ovisDemoHoldTurn") === true) Reflect.set(window, "__ovisDemoFinishTurn", finishOpeningTurn);
else if (!STREAM_DEMO) setTimeout(finishOpeningTurn, 4500);


for (const pane of snapshot().panes) {
  if (!pane.agent) continue;
  const key = `ovis:view:${pane.pane_id}`;
  try { if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, "chat"); } catch { }
}


// no service worker: the page would otherwise register /sw.js of the site's origin, which is not there
if ("serviceWorker" in navigator) {
  Object.defineProperty(navigator.serviceWorker, "register", { value: () => new Promise(() => {}) });
}
Object.defineProperty(globalThis, "PushManager", { value: undefined, configurable: true });
