/**
 * A hook for a check that changes the roster on a page already loaded: a route cannot reach the
 * machine events the page already receives (its /api/machines/events stream or its terminal
 * socket), so `window.__rewriteMachinesFrame`, while set, rewrites each event's data before the
 * app reads it (the background-tasks and plan checks below).
 */
export function rewriteMachinesFrames(): void {
  const rewrite = () => (window as unknown as { __rewriteMachinesFrame?: (data: string) => string }).__rewriteMachinesFrame;
  const Native = window.EventSource;
  window.EventSource = class extends Native {
    override get onmessage() { return super.onmessage; }
    override set onmessage(handler) {
      super.onmessage = typeof handler !== "function" ? handler : (event: MessageEvent) => {
        const change = rewrite();
        handler.call(this, change ? new MessageEvent("message", { data: change(event.data) }) : event);
      };
    }
  };
  const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data")!.get!;
  Object.defineProperty(MessageEvent.prototype, "data", { configurable: true, get(this: MessageEvent) {
    const raw: unknown = data.call(this);
    const change = rewrite();
    if (!change || !(this.target instanceof WebSocket) || typeof raw !== "string" || !raw.includes("\"machine-event\"")) return raw;
    let frame: { type?: string; event?: unknown };
    try { frame = JSON.parse(raw); } catch { return raw; }
    if (frame.type !== "machine-event") return raw;
    return JSON.stringify({ ...frame, event: JSON.parse(change(JSON.stringify(frame.event))) });
  } });
}
