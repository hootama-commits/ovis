import { expect, it } from "bun:test";
import type { ServerMessage, SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { type Client, connectionData } from "./connections.ts";
import { createLeaseFrames } from "./lease-frames.ts";
import { createSocket } from "./socket.ts";
import { LEASE_TTL_MS, typingLeases } from "../terminal/typing-lease.ts";

function viewer(): Client & { told: ServerMessage[] } {
  const told: ServerMessage[] = [];
  const data = connectionData({ deviceId: undefined, readOnly: false });
  data.connectionId = "lease-frames-test";
  return { told, data, readyState: WebSocket.OPEN, getBufferedAmount: () => 0, send: (raw: string) => { told.push(JSON.parse(raw) as ServerMessage); return 1; }, close: () => {} } as Client & { told: ServerMessage[] };
}

const READY = { attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true, claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 80 };

function frames(holdsCore: boolean, facts = READY) {
  const client = viewer();
  const lease = createLeaseFrames({ clients: new Set([client]), sight: () => ({ facts: () => facts }) as never, mayType: () => true, authority: () => holdsCore });
  return { client, lease };
}

it("grants a ready member the lease, with its TTL, only while this server holds its herdr-core (S3's lock) (#6)", () => {
  const held = frames(true);
  held.lease["lease-request"](held.client, { type: "lease-request", pane_id: "p" });
  expect(held.client.told).toEqual([{ type: "lease-grant", pane_id: "p", seq: expect.any(Number), ttl_ms: LEASE_TTL_MS }]);
  // the holder's own word: the pane is free for the next request at once
  typingLeases.release("p", "lease-frames-test", (held.client.told[0] as { seq: number }).seq);
  const plain = frames(false);
  plain.lease["lease-request"](plain.client, { type: "lease-request", pane_id: "p" });
  expect(plain.client.told).toEqual([{ type: "lease-end", pane_id: "p", reason: "refused" }]);
});

it("retires a grant its own connection names in lease-leave, and no other connection's (r4 M4)", () => {
  const held = frames(true);
  held.lease["lease-request"](held.client, { type: "lease-request", pane_id: "p" });
  const seq = (held.client.told[0] as { seq: number }).seq;
  const other = frames(true);
  other.client.data.connectionId = "lease-frames-other";
  other.lease["lease-leave"](other.client, { type: "lease-leave", pane_id: "p", seq });
  expect(held.client.told).toHaveLength(1);
  held.lease["lease-leave"](held.client, { type: "lease-leave", pane_id: "p", seq });
  expect(held.client.told.at(-1)).toEqual({ type: "lease-end", pane_id: "p", seq, reason: "ended" });
  // retired, not given back: the pane stays shut to others until the holder's word or the bound
  expect(typingLeases.opens("p", { kind: "ovis", source: "http" })).toBe(false);
  typingLeases.release("p", "lease-frames-test", seq);
  expect(typingLeases.opens("p", { kind: "ovis", source: "http" })).toBe(true);
});

it("refuses a member whose attach is not ready or is held, though the server holds its core", () => {
  for (const facts of [{ ...READY, ready: false }, { ...READY, held: true }, { ...READY, member: false }]) {
    const { client, lease } = frames(true, facts);
    lease["lease-request"](client, { type: "lease-request", pane_id: "p" });
    expect(client.told).toEqual([{ type: "lease-end", pane_id: "p", reason: "refused" }]);
  }
});

it("lists typing-lease among its features only while this server holds its herdr-core (#6)", async () => {
  const listed = async (holdsCore: boolean) => {
    const client = viewer();
    const handler = createSocket({
      clients: new Set(), present: new Set(), stopped: () => false, admit: () => true, setRole() {}, watchable: () => true, terminalHistory: () => false, terminalModes: () => false, watchPane() {}, unwatchPane() {},
      end() {}, holdPending() {}, attachments: new Map(), typingLease: () => holdsCore,
      clientSnapshot: async () => ({}) as SessionSnapshot, herdrLifetime: () => undefined, browserSnapshot: (snapshot) => snapshot, countVisit() {}, drainOutput() {}, frames: {} as never,
    });
    await handler.open(client);
    return client.told.filter((frame) => frame.type === "features" || frame.type === "snapshot")
      .map((frame) => (frame as { features?: string[] }).features?.includes("typing-lease"));
  };
  expect(await listed(true)).toEqual([true, true]);
  expect(await listed(false)).toEqual([false, false]);
});
