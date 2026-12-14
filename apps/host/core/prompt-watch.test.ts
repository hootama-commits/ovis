import { afterAll, expect, it, mock } from "bun:test";
import type { HerdrPane, ServerMessage, SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import * as herdr from "../herdr/client.ts";
import { HerdrLifetime } from "../herdr-host/herdr-lifetime.ts";
import { type Client, connectionData } from "./connections.ts";
import { createPromptWatch } from "./prompt-watch.ts";

const { sessionSnapshot } = herdr;
await mock.module("../herdr/client.ts", () => ({
  ...herdr,
  sessionSnapshot: async () => ({ panes: [{ pane_id: "w1:p1" } as HerdrPane] }) as SessionSnapshot,
}));
afterAll(async () => { await mock.module("../herdr/client.ts", () => ({ ...herdr, sessionSnapshot })); });

function connected() {
  const frames: ServerMessage[] = [];
  let heard = Promise.withResolvers<Extract<ServerMessage, { type: "prompt-changed" }>>();
  const client: Client = {
    data: connectionData({ deviceId: undefined, readOnly: false }), readyState: WebSocket.OPEN, close() {}, getBufferedAmount: () => 0,
    send: (raw: string) => {
      const frame = JSON.parse(raw) as ServerMessage;
      frames.push(frame);
      if (frame.type === "prompt-changed") heard.resolve(frame);
      return raw.length;
    },
  };
  return { client, frames, next: () => (heard = Promise.withResolvers()).promise, heard: () => heard.promise };
}

it("tells a watch that arrives after a herdr replacement nothing the old herdr's pane showed", async () => {
  let identity = "herdr-a";
  const lifetime = new HerdrLifetime(() => identity);
  const shown = new Map([["herdr-a", "Allow this command?"], ["herdr-b", "Pick a model"]]);
  const first = connected();
  const later = connected();
  const watch = createPromptWatch({ clients: new Set([first.client, later.client]), capture: () => lifetime.capture(),
    read: async () => shown.get(identity) });
  // as server-core wires it: the hub's one boundary
  lifetime.onReplace(() => watch.replaced());
  try {
    watch.frames["prompt-watch"](first.client, { type: "prompt-watch", pane_id: "w1:p1", enabled: true });
    const old = await first.heard();
    identity = "herdr-b";
    const fresh = later.next();
    watch.frames["prompt-watch"](later.client, { type: "prompt-watch", pane_id: "w1:p1", enabled: true });
    expect(later.frames).toEqual([]);
    expect(first.frames.at(-1)).toMatchObject({ type: "error", code: "prompt_watch_ended", pane_id: "w1:p1" });
    expect((await fresh).signature).not.toBe(old.signature);
  } finally { watch.stop(); }
});
