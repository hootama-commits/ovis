/**
 * Which dispatcher a relay session hands its requests to (session.ts): with no `dispatch` option the services'
 * dispatcher, the server's own route table, answers, on a relay link and on a direct carrier, an HTTP request and a WebSocket upgrade alike; a
 * `dispatch` option answers in its place. A device that waits to link is refused before either runs: that is
 * apps/host/account/no-account-code.contract.test.ts ("a waiting device makes two calls and nothing else").
 * Every wait is for the event it names, bounded.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { memoryDeviceStore } from "../../../packages/mux/relay-carrier.test-helpers.ts";
import { openRelayChannel } from "../../../packages/mux/relay-channel.ts";
import type { MuxEngine } from "../../../packages/mux/relay-mux-engine.ts";
import type { RelayOffer } from "../../../packages/mux/relay-offer.ts";
import { DirectCarrier } from "./direct.ts";
import { loadRelayIdentity } from "./identity.ts";
import { bounded, deferred, relayConnection, relayDevice, relayFixture } from "./test-helpers.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

function fixture() {
  const value = relayFixture();
  cleanup.push(() => value.close());
  return value;
}

/** A device signed in on a direct carrier of `f`'s server, with a code of its own: its channel. */
async function directChannel(f: ReturnType<typeof fixture>) {
  const identity = loadRelayIdentity(f.stateDir);
  const direct = new DirectCarrier({ identity, services: f.app.context.services, port: f.app.port,
    addresses: () => ["127.0.0.1"], preferredPort: 0, peerAllowed: () => true });
  await direct.start();
  cleanup.push(() => direct.stop());
  const offer: RelayOffer = { v: 1, server_id: identity.server_id, server_public_key: identity.public_key, relay: "wss://relay.ovis.example" };
  const code = f.app.context.services.devices.startPairing().code;
  const channel = await bounded(openRelayChannel({ ...offer, code }, { store: memoryDeviceStore(), socket: () => new WebSocket(`ws://127.0.0.1:${direct.port}/v1/ws?v=1`) }),
    10_000, "the direct sign-in");
  cleanup.push(() => channel.close());
  return channel;
}

/** A GET on the client's mux: its status and JSON body. */
async function get(mux: MuxEngine, target: string): Promise<{ status: number; body: unknown }> {
  const stream = mux.openHttp({ target, method: "GET", headers: [], body: "none" });
  const answer = deferred<Response>();
  stream.onHeaders = ({ status, headers }) => {
    if (status >= 200) answer.resolve(new Response(stream.noBody ? null : stream.body, { status, headers: headers.map(([k, v]) => [k, v]) }));
  };
  stream.onDispose = (error) => { if (error) answer.reject(error); };
  const response = await bounded(answer.promise, 10_000, `the answer to GET ${target}`);
  return { status: response.status, body: await response.json() };
}

/** A /ws upgrade on the client's mux: "pong" once the PC's socket answered a ping, or the status it was refused with. */
function upgrade(mux: MuxEngine): Promise<"pong" | number> {
  const stream = mux.openWs({ target: "/ws", headers: [], protocols: [] });
  const outcome = deferred<"pong" | number>();
  stream.onAccept = () => stream.send(JSON.stringify({ type: "ping", id: 7 }));
  stream.onMessage = (raw) => {
    const message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as { type: string; id?: number };
    if (message.type === "pong" && message.id === 7) outcome.resolve("pong");
  };
  stream.onClose = (event) => {
    const refusal = stream.rejection;
    if (refusal) refusal.onHeaders = ({ status }) => { if (status >= 200) outcome.resolve(status); };
    else outcome.reject(new Error(`Socket closed: ${event.code}`));
  };
  return bounded(outcome.promise, 10_000, "the answer to the /ws upgrade");
}

describe("a relay link with no dispatch option", () => {
  it("answers an HTTP request and a WebSocket upgrade from the server's own routes", async () => {
    const f = fixture();
    const device = await relayDevice(f);
    const link = await relayConnection(f, { websocket: f.app.context.services.core.socketHandlers });
    await link.auth(device);
    const health = await get(link.mux, "/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ auth: { authenticated: true, via: "relay", role: "drive" } });
    expect(await upgrade(link.mux)).toBe("pong");
  });
});

describe("a direct carrier, which sets no dispatch option", () => {
  it("answers an HTTP request and a WebSocket upgrade from the server's own routes", async () => {
    const channel = await directChannel(fixture());
    const health = await get(channel.mux, "/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ auth: { authenticated: true, via: "relay", role: "drive" } });
    expect(await upgrade(channel.mux)).toBe("pong");
  });
});

describe("the server's own routes, as a session reaches them", () => {
  it("are the dispatcher of the server's services, on a relay link and on a direct carrier", async () => {
    const f = fixture();
    const reached: string[] = [];
    const services = f.app.context.services;
    const dispatch = services.dispatch;
    const spy = spyOn(services, "dispatch").mockImplementation((request, context) => {
      reached.push(new URL(request.url).pathname);
      return dispatch(request, context);
    });
    cleanup.push(() => spy.mockRestore());
    const device = await relayDevice(f);
    const link = await relayConnection(f, { websocket: services.core.socketHandlers });
    await link.auth(device);
    const channel = await directChannel(f);
    for (const mux of [link.mux, channel.mux]) {
      expect((await get(mux, "/api/health")).status).toBe(200);
      expect(await upgrade(mux)).toBe("pong");
    }
    expect(reached).toEqual(["/api/health", "/ws", "/api/health", "/ws"]);
  });
});

describe("a relay link with a dispatch option", () => {
  it("hands the HTTP request and the WebSocket upgrade to it rather than to the server's routes", async () => {
    const f = fixture();
    const device = await relayDevice(f);
    const reached: string[] = [];
    const link = await relayConnection(f, {
      websocket: f.app.context.services.core.socketHandlers,
      dispatch: async (request) => {
        reached.push(new URL(request.url).pathname);
        return Response.json({ answered: "option" }, { status: 418 });
      },
    });
    await link.auth(device);
    expect(await get(link.mux, "/api/health")).toEqual({ status: 418, body: { answered: "option" } });
    expect(await upgrade(link.mux)).toBe(418);
    expect(reached).toEqual(["/api/health", "/ws"]);
  });
});
