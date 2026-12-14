import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unitHerdrOnly } from "../../../../../scripts/test-herdr.ts";
import { startBunRelay } from "../../../../relay/bun.ts";
import { PcAccountState } from "../../../../host/account/pc-binding.ts";
import { createServer } from "../../../../host/index.ts";
import { RelayService } from "../../../../host/relay/service.ts";
import { bounded, deferred, TestClock } from "../../../../host/relay/test-helpers.ts";
import { openRelayChannel, RelayOverCapError, RelayUnreachableError, SecurityOfferChangedError } from "./channel.ts";
import { clearPcRefusal, routeRefused } from "./pcRefusals.ts";
import { DirectCarrierUnusableError, probeDirect } from "../../../../../packages/mux/relay-channel.ts";
import type { RelaySocket } from "../../../../../packages/mux/relay-channel.ts";
import { exportPublicKey, generateKeyPair } from "../../../../../packages/mux/relay-e2ee.ts";
import type { RelayChannel, RelayChannelOptions } from "./channel.ts";
import type { RelayDevice, RelayDeviceStore } from "../../../../../packages/mux/relay-device.ts";
import { MuxProtocolError } from "../../../../../packages/mux/relay-mux.ts";
import { decodeOffer } from "../../../../../packages/mux/relay-offer.ts";
import type { RelayOffer } from "../../../../../packages/mux/relay-offer.ts";
import { clearRelayWinners, DIRECT_BUDGET_MS, DIRECT_HEAD_START_MS, DIRECT_SOCKETS, NETWORK_REPROBE_MIN_MS, nextDirectProbeAt, openRelayTransport } from "./transport.ts";
import type { RelayTransport } from "./transport.ts";

let restoreHerdr: (() => void) | undefined;
beforeAll(() => { restoreHerdr = unitHerdrOnly(); });
afterAll(() => { restoreHerdr?.(); restoreHerdr = undefined; });

const cleanup: (() => unknown)[] = [];
afterEach(async () => { clearRelayWinners(); for (const step of cleanup.splice(0).reverse()) await step(); });

const LAN = "10.0.0.7";
const TAILNET = "ws://100.64.0.7:7319";

class MemoryStore implements RelayDeviceStore {
  saved: RelayDevice | undefined;
  async get() { return this.saved; }
  async update(_id: string, change: (current: RelayDevice | undefined) => RelayDevice) { return (this.saved = change(this.saved)); }
  async list() { return this.saved ? [this.saved] : []; }
  async remove() { this.saved = undefined; }
}

/** A PC whose screen approves each key a code pairing proves (Linux, in an account): what it asks, and its answers. */
function screenOwner() {
  const told: { pending: { id: string; action: { kind: string } }[] }[] = [];
  let push: (line: string) => void = () => {};
  const input = new ReadableStream<Uint8Array>({ start(controller) { push = (line) => controller.enqueue(new TextEncoder().encode(line)); } });
  const asked = deferred<string>();
  const write = (line: string): void => {
    told.push(JSON.parse(line));
    const prompt = told.at(-1)?.pending.find((entry) => entry.action.kind === "approve_key");
    if (prompt) asked.resolve(prompt.id);
  };
  return { desktopOwner: { input, write }, asked: asked.promise, approve: (id: string) => push(`${JSON.stringify({ approve: id })}\n`) };
}

async function pcFixture(extraCarriers: readonly string[] = [], screen?: ReturnType<typeof screenOwner>, laterCarriers: readonly string[] = []) {
  const relay = startBunRelay({ port: 0 });
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-direct-transport-"));
  if (screen) PcAccountState.open(stateDir).migrate("acct_proof", true);
  const synced = deferred<void>();
  const toRelay = (url: string): WebSocket => {
    const target = new URL(url);
    return new WebSocket(`ws://127.0.0.1:${relay.port}${target.pathname}${target.search}`);
  };
  const service = new RelayService({
    stateDir, relay: "wss://relay.test",
    connect: (url) => {
      const socket = toRelay(url);
      socket.addEventListener("message", (event) => { if (typeof event.data === "string" && JSON.parse(event.data).type === "sync") synced.resolve(); });
      return socket;
    },
    direct: { addresses: () => ["127.0.0.1"], peerAllowed: () => true, preferredPort: 0, advertise: (port) => [...extraCarriers, `ws://${LAN}:${port}`, ...laterCarriers] },
  });
  const previous = process.env["OVIS_ACCOUNT_OPENS_ALL"];
  process.env["OVIS_ACCOUNT_OPENS_ALL"] = "0";
  let app: ReturnType<typeof createServer>;
  try { app = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "", tailscaleOwner: null, sidecar: false, relay: service, ...(screen ? { platform: "linux" as const, desktopOwner: screen.desktopOwner } : {}) }); }
  finally {
    if (previous === undefined) delete process.env["OVIS_ACCOUNT_OPENS_ALL"];
    else process.env["OVIS_ACCOUNT_OPENS_ALL"] = previous;
  }
  cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }), () => relay.stop(), async () => { await service.shutdown(); await app.stop(); });
  const base = `http://127.0.0.1:${app.port}`;
  await fetch(`${base}/api/relay/start`, { method: "POST", headers: { origin: base, "x-herdr-update": "1" } });
  await bounded(synced.promise);
  // direct connections are off until the PC's owner turns them on
  expect((await fetch(`${base}/api/relay/direct`, { method: "POST", headers: { origin: base, "x-herdr-update": "1", "content-type": "application/json" }, body: '{"on":true}' })).status).toBe(200);
  const offer = decodeOffer(((await (await fetch(`${base}/api/relay/offer`, { method: "POST", headers: { origin: base, "x-herdr-update": "1" } })).json()) as { url: string }).url)!;
  const direct: string[] = [];
  const directSocket = (url: string): WebSocket => {
    direct.push(url);
    return new WebSocket(url.replace(`ws://${LAN}:`, "ws://127.0.0.1:"));
  };
  const channels: RelayChannel[] = [];
  const next: ((channel: RelayChannel) => void)[] = [];
  const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
    // a session that does not resume, as with a PC from before resume: its switch is make before break (PR 11). A
    // resumable session switches by resume (Q5), in transport.resume.test.ts. Its engine keeps the page's clock: these
    // tests move the transport's clock by minutes at once, which an engine on it reads as a carrier whose PONG never came
    const { clock: _transportClock, ...rest } = options ?? {};
    const channel = await openRelayChannel(channelOffer, { ...rest, resumable: false, ...(options?.direct === undefined ? { socket: toRelay } : {}) });
    channels.push(channel);
    next.shift()?.(channel);
    return channel;
  };
  const opened = (): Promise<RelayChannel> => bounded(new Promise((resolve) => next.push(resolve)));
  return { app, service, offer, direct, directSocket, channels, openChannel, opened };
}

function routeBecomes(transport: RelayTransport, route: RelayTransport["route"]): Promise<void> {
  return bounded(new Promise<void>((resolve) => {
    const stop = transport.onRouteChange(() => { if (transport.route === route) { stop(); resolve(); } });
    if (transport.route === route) { stop(); resolve(); }
  }));
}

/** Settles once `transport`'s switch to a carrier admitted beside its relay is `pending` (true) or called off (false). */
const switchPending = (transport: RelayTransport, pending: boolean): Promise<void> => bounded(new Promise<void>((resolve) => {
  const check = (): void => { if (((transport as unknown as { adopted?: unknown }).adopted !== undefined) === pending) { stop(); resolve(); } };
  const stop = transport.onRouteChange(check);
  check();
}));

/** Keeps `done` in `probing` until it settles. */
function awaited(probing: Set<Promise<void>>, done: Promise<void>): void {
  probing.add(done);
  void done.then(() => probing.delete(done));
}

/**
 * Settles once `transport` holds a direct carrier it admitted beside its relay (make before break: that socket stays,
 * as the session's next carrier), or is off the relay.
 */
function takenOver(transport: RelayTransport): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if ((transport as unknown as { adopted?: unknown }).adopted === undefined && transport.route === "relay") return;
      stop();
      resolve();
    };
    const stop = transport.onRouteChange(check);
    check();
  });
}

function closeOf(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => socket.addEventListener("close", () => resolve()));
}

/**
 * A direct socket for `transport`: the PC's carrier while `reachable()`, else one that is refused. Every refused socket,
 * and every one opened on the relay, is in `probing` until it closes, or the transport took a carrier over (takenOver).
 */
function carrierThatComesBack(reachable: () => boolean, transport: () => RelayTransport | undefined) {
  const probing = new Set<Promise<void>>();
  const socket = (url: string): WebSocket => {
    if (!reachable()) {
      const refused = new WebSocket("ws://127.0.0.1:1/v1/ws?v=1");
      awaited(probing, closeOf(refused));
      return refused;
    }
    const opened = new WebSocket(url.replace(`ws://${LAN}:`, "ws://127.0.0.1:"));
    const now = transport();
    // a probe's socket closes; one the transport admits beside its relay stays, as its next carrier
    if (now?.route === "relay") awaited(probing, Promise.race([closeOf(opened), takenOver(now)]));
    return opened;
  };
  return { socket, probing };
}

async function flush(): Promise<void> { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); }

/** Waits until every socket in `probing` is done with. */
async function drained(probing: Set<Promise<void>>): Promise<void> {
  await flush();
  while (probing.size > 0) { await bounded(Promise.all(probing)); await flush(); }
}

/**
 * Moves `clock` on a second at a time, for `seconds` or until `done` holds. A probe a second starts uses real sockets:
 * they are done with before the next second, so what the probe does next happens at the time the transport sees.
 */
async function secondsPass(clock: TestClock, seconds: number, probing: Set<Promise<void>>, done = (): boolean => false): Promise<void> {
  await drained(probing);
  for (let second = 0; second < seconds && !done(); second++) {
    clock.advance(1_000);
    await drained(probing);
  }
}

/** Whether `transport` has closed its relay channel for the switch a probe earned (or no longer has one). */
function leftRelay(transport: RelayTransport): boolean {
  return (transport as unknown as { switching?: RelayChannel }).switching !== undefined || transport.route !== "relay";
}

/**
 * The phone apps' direct plugin as iOS runs it (OvisDirectPlugin MAX_SOCKETS): two sockets at most, more are refused,
 * and a socket keeps its place until its close is done: at once for one the PC answered on, 5 s after the probe asked
 * for one it did not. What each kind of the PC's carriers (its Tailscale one, `TAILNET`, or its LAN ones) does is
 * `mode`: refuse at once without taking a place, refuse but take a place, or answer. A socket a probe opens on the
 * relay is in `probing` until the probe is done with it.
 */
function iosPlugin(pc: Awaited<ReturnType<typeof pcFixture>>, clock: TestClock, transport: () => RelayTransport | undefined) {
  const probing = new Set<Promise<void>>();
  const mode: { lan: "refuse" | "hold" | "answer"; tailscale: "refuse" | "hold" | "answer" } = { lan: "refuse", tailscale: "refuse" };
  let places = 0;
  const socket = (url: string): RelaySocket => {
    const kind = url.startsWith(`${TAILNET}/`) ? mode.tailscale : mode.lan;
    if (kind === "refuse" || places >= DIRECT_SOCKETS) {
      const refused = new WebSocket("ws://127.0.0.1:1/v1/ws?v=1");
      awaited(probing, closeOf(refused));
      return refused;
    }
    const port = pc.service.status().direct!.carriers.find((carrier) => carrier.startsWith(`ws://${LAN}:`))!.split(":").at(-1);
    const inner = new WebSocket(kind === "answer" ? `ws://127.0.0.1:${port}/v1/ws?v=1` : "ws://127.0.0.1:1/v1/ws?v=1");
    places++;
    const asked = deferred<void>();
    let asking = false;
    const now = transport();
    if (now?.route === "relay") awaited(probing, kind === "answer" ? Promise.race([closeOf(inner), takenOver(now)]) : asked.promise);
    let listener: RelaySocket["onclose"] = null;
    let ended: CloseEvent | undefined;
    let released = false;
    const deliver = (): void => {
      if (ended === undefined || !released) return;
      const event = ended;
      ended = undefined;
      listener?.(event);
    };
    const release = (): void => { released = true; places--; deliver(); };
    inner.onclose = (event) => { ended = event; deliver(); };
    return {
      get binaryType() { return inner.binaryType; }, set binaryType(value) { inner.binaryType = value; },
      get readyState() { return inner.readyState; },
      send: (data) => inner.send(data),
      close: (code, reason) => {
        if (!asking) {
          asking = true;
          asked.resolve();
          if (kind === "answer") release(); else clock.setTimeout(release, 5_000);
        }
        inner.close(code, reason);
      },
      get onmessage() { return inner.onmessage; }, set onmessage(value) { inner.onmessage = value; },
      get onclose() { return listener; }, set onclose(value) { listener = value; },
      get onerror() { return inner.onerror; }, set onerror(value) { inner.onerror = value; },
    };
  };
  return { socket, probing, mode };
}

async function transportFor(pc: Awaited<ReturnType<typeof pcFixture>>, store: MemoryStore, offer: RelayOffer, extra: Partial<Parameters<typeof openRelayTransport>[1]> = {}): Promise<RelayTransport> {
  const transport = await openRelayTransport(offer, { store, openChannel: pc.openChannel, directSocket: pc.directSocket, ...extra });
  cleanup.push(() => transport.close());
  return transport;
}

const withoutDirect = ({ direct: _direct, ...rest }: RelayOffer): RelayOffer => rest;

describe("direct carriers in the relay transport", () => {
  it("pairs through the relay when an offer carries no direct hints, then moves to the PC's direct carrier on its own", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    const moved = pc.opened().then(() => pc.opened());
    const transport = await transportFor(pc, store, withoutDirect(pc.offer));
    expect(pc.channels[0]!.direct).toBeUndefined();
    expect(store.saved?.direct).toEqual([`ws://${LAN}:${pc.service.status().direct!.carriers[0]!.split(":").at(-1)}`]);
    const direct = await moved;
    expect(direct.direct).toBe(store.saved!.direct![0]);
    expect(direct.device.device_id).toBe(pc.channels[0]!.device.device_id);
    await routeBecomes(transport, "direct");
  });

  it("pairs directly on the first attempt when the offer carries direct hints, even if the relay is unreachable", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    expect(pc.offer.direct).toEqual([`ws://${LAN}:${pc.service.status().direct!.carriers[0]!.split(":").at(-1)}`]);
    let relayAttempts = 0;
    const openChannel = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) {
        relayAttempts++;
        return Promise.reject(new RelayUnreachableError(null, true));
      }
      return pc.openChannel(channelOffer, options);
    };
    // the relay joins the race once direct's head start (DIRECT_HEAD_START_MS) is over: on a clock that does not move,
    // a count of 0 says the direct carrier paired on its own, however long it took to answer
    const transport = await transportFor(pc, store, pc.offer, { openChannel, clock: new TestClock() });
    expect(transport.route).toBe("direct");
    expect(relayAttempts).toBe(0);
    expect(pc.channels[0]!.direct).toBe(pc.offer.direct![0]);
    expect(store.saved?.device_id).toBeTruthy();
    expect(store.saved?.direct).toEqual(pc.offer.direct);
  });

  it("keeps a direct code pairing the PC's screen approves after the direct budget, with the relay unreachable", async () => {
    const screen = screenOwner();
    const pc = await pcFixture([], screen);
    const store = new MemoryStore();
    const openChannel = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> =>
      options?.direct === undefined ? Promise.reject(new RelayUnreachableError(null, true)) : pc.openChannel(channelOffer, options);
    const shown = deferred<string>();
    const timers = new TestClock();
    let direct: AbortSignal | undefined;
    const watched = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct !== undefined) direct = options.signal;
      return openChannel(channelOffer, options);
    };
    const opening = openRelayTransport(pc.offer, { store, openChannel: watched, directSocket: pc.directSocket, clock: timers, keyProof: (fingerprint) => shown.resolve(fingerprint) });
    opening.then((transport) => cleanup.push(() => transport.close()), () => {});
    const prompt = await bounded(screen.asked);
    await bounded(shown.promise);
    // the person takes longer than the direct race's whole budget to press Allow: the pairing is not given up then
    timers.advance(DIRECT_BUDGET_MS + 300);
    expect(direct?.aborted).toBe(false);
    screen.approve(prompt);
    const transport = await bounded(opening);
    expect(transport.route).toBe("direct");
    expect(store.saved?.device_id).toBeTruthy();
  });

  it("does not race the relay against a direct code pairing the PC holds for its screen", async () => {
    const screen = screenOwner();
    const pc = await pcFixture([], screen);
    const store = new MemoryStore();
    const timers = new TestClock();
    let relayStarts = 0;
    const openChannel = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) relayStarts++;
      return pc.openChannel(channelOffer, options);
    };
    const shown = deferred<string>();
    const opening = openRelayTransport(pc.offer, { store, openChannel, directSocket: pc.directSocket, clock: timers, keyProof: (fingerprint) => shown.resolve(fingerprint) });
    opening.then((transport) => cleanup.push(() => transport.close()), () => {});
    const prompt = await bounded(screen.asked);
    await bounded(shown.promise);
    timers.advance(DIRECT_HEAD_START_MS);
    expect(relayStarts).toBe(0);
    screen.approve(prompt);
    expect((await bounded(opening)).route).toBe("direct");
    expect(relayStarts).toBe(0);
  });

  it("opens directly first next time, without the relay", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    const first = await transportFor(pc, store, pc.offer);
    first.close();
    const { code: _code, ...saved } = pc.offer;
    const before = pc.channels.length;
    let relayAttempts = 0;
    const openChannel = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) relayAttempts++;
      return pc.openChannel(channelOffer, options);
    };
    // the relay joins the race once direct's head start is over: on a clock that does not move, the saved carrier
    // opens on its own, however long it takes to answer
    const transport = await transportFor(pc, store, saved, { openChannel, clock: new TestClock() });
    expect(pc.channels[before]!.direct).toBe(store.saved!.direct![0]);
    expect(transport.route).toBe("direct");
    expect(relayAttempts).toBe(0);
  });

  it("is told the PC's Tailscale carrier only once the app's socket says it opens one", async () => {
    const pc = await pcFixture(["ws://100.64.0.7:7319"]);
    const store = new MemoryStore();
    let tailnet = false;
    const lan = (): string => `ws://${LAN}:${pc.service.status().direct!.carriers.at(-1)!.split(":").at(-1)}`;
    const first = await transportFor(pc, store, pc.offer, { directTailnet: () => tailnet });
    expect(store.saved?.direct).toEqual([lan()]);
    first.close();
    tailnet = true;
    const { code: _code, ...saved } = pc.offer;
    await transportFor(pc, store, saved, { directTailnet: () => tailnet });
    expect(store.saved?.direct).toEqual(["ws://100.64.0.7:7319", lan()]);
  });

  it("goes through the relay when the direct carrier does not answer", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    (await transportFor(pc, store, pc.offer)).close();
    const { code: _code, ...saved } = pc.offer;
    const transport = await transportFor(pc, store, saved, { directSocket: () => new WebSocket("ws://127.0.0.1:1/v1/ws?v=1") });
    expect(transport.route).toBe("relay");
  });

  it("stays refused when the PC removed the device, rather than falling back", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    (await transportFor(pc, store, pc.offer)).close();
    const afterPair = pc.channels.length;
    pc.app.context.services.devices.revoke(store.saved!.device_id!);
    const { code: _code, ...saved } = pc.offer;
    const error = await openRelayTransport(saved, { store, openChannel: pc.openChannel, directSocket: pc.directSocket }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MuxProtocolError);
    expect((error as MuxProtocolError).code).toBe("auth_failed");
    expect(pc.channels).toHaveLength(afterPair);
  });

  it("never opens a direct carrier without the app's socket for it", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    const transport = await openRelayTransport(pc.offer, { store, openChannel: pc.openChannel });
    cleanup.push(() => transport.close());
    expect(store.saved?.direct).toBeUndefined();
    expect(transport.route).toBe("relay");
    expect(pc.direct).toEqual([]);
  });
});

describe("racing the relay at the start", () => {
  async function paired() {
    const pc = await pcFixture();
    const store = new MemoryStore();
    (await transportFor(pc, store, pc.offer)).close();
    const { code: _code, ...saved } = pc.offer;
    return { pc, store, saved };
  }

  it("lets a direct attempt under way finish when the relay reports its byte cap", async () => {
    const { pc, store, saved } = await paired();
    const timers = new TestClock();
    const directAsked = deferred<void>();
    const letDirect = deferred<void>();
    const relayRefused = deferred<void>();
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) { relayRefused.resolve(); throw new RelayOverCapError(); }
      directAsked.resolve();
      await letDirect.promise;
      return pc.openChannel(channelOffer, options);
    };
    const opening = openRelayTransport(saved, { store, openChannel, directSocket: pc.directSocket, clock: timers });
    opening.then((transport) => cleanup.push(() => transport.close()), () => {});
    await bounded(directAsked.promise);
    timers.advance(DIRECT_HEAD_START_MS);
    await bounded(relayRefused.promise);
    letDirect.resolve();
    expect((await bounded(opening)).route).toBe("direct");
  });

  it("opens the relay too while the saved direct carrier stays silent, before giving up on it", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const { pc, store, saved } = await paired();
    const order: string[] = [];
    const openChannel = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) order.push("relay");
      else options.signal?.addEventListener("abort", () => order.push("direct given up"), { once: true });
      return pc.openChannel(channelOffer, options);
    };
    const transport = await transportFor(pc, store, saved, { openChannel, directSocket: () => new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`) });
    expect(order[0]).toBe("relay");
    expect(transport.route).toBe("relay");
  });

  it("keeps a direct carrier that is up first after the relay started, and never reports the relay channel it drops", async () => {
    const { pc, store, saved } = await paired();
    const clock = new TestClock();
    const directAsked = deferred<void>();
    const relayStarted = deferred<void>();
    const directUp = deferred<void>();
    const late = deferred<RelayChannel>();
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct !== undefined) {
        directAsked.resolve();
        await relayStarted.promise;
        const channel = await pc.openChannel(channelOffer, options);
        directUp.resolve();
        return channel;
      }
      relayStarted.resolve();
      await directUp.promise;
      const { signal: _signal, ...rest } = options ?? {};
      const channel = await pc.openChannel(channelOffer, rest);
      late.resolve(channel);
      return channel;
    };
    const losses: Error[] = [];
    const opening = openRelayTransport(saved, { store, openChannel, directSocket: pc.directSocket, clock, onClose: (error) => losses.push(error) });
    opening.then((transport) => cleanup.push(() => transport.close()), () => {});
    // the relay starts once direct's head start is over; the direct budget does not end, however slow this machine is
    await bounded(directAsked.promise);
    clock.advance(DIRECT_HEAD_START_MS);
    const transport = await bounded(opening);
    expect(transport.route).toBe("direct");
    const dropped = await bounded(late.promise);
    await bounded(new Promise<void>((resolve) => { const check = (): void => { if (!dropped.mux.active) resolve(); else queueMicrotask(check); }; check(); }));
    expect(losses).toEqual([]);
    expect(transport.route).toBe("direct");
  });

  it("races the PC's Tailscale carrier too when a saved LAN address stays silent", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const { pc, store, saved } = await paired();
    const port = pc.service.status().direct!.carriers.at(-1)!.split(":").at(-1);
    const tailscale = `ws://100.64.0.7:${port}`;
    store.saved = { ...store.saved!, direct: [`ws://${LAN}:9`, tailscale] };
    // the LAN sockets open (asked for and not yet closed) when the Tailscale one's connection is up
    const lanOpen = new Set<string>();
    const tailscaleUp = deferred<string[]>();
    const socketFor = (url: string): WebSocket => {
      if (url.startsWith(tailscale)) {
        const socket = new WebSocket(url.replace("ws://100.64.0.7:", "ws://127.0.0.1:"));
        socket.addEventListener("open", () => tailscaleUp.resolve([...lanOpen]), { once: true });
        return socket;
      }
      const socket = new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`);
      lanOpen.add(url);
      socket.addEventListener("close", () => lanOpen.delete(url), { once: true });
      return socket;
    };
    // on a clock that does not move the relay never joins, and neither carrier's budget ends
    const transport = await transportFor(pc, store, saved, { directTailnet: () => true, directSocket: socketFor, clock: new TestClock() });
    // the silent LAN address was in the race with it, not tried before or after
    expect((await bounded(tailscaleUp.promise)).map((url) => new URL(url).host)).toEqual([`${LAN}:9`]);
    expect(transport.route).toBe("direct");
    expect(pc.channels.at(-1)!.direct).toBe(tailscale);
  });

  it("keeps a native socket for the PC's Tailscale carrier behind two silent LAN addresses", async () => {
    // Given a phone away from home whose plugin opens two sockets at most (OvisDirectPlugin MAX_SOCKETS), and a PC
    // that names two LAN addresses, silent from here, before its Tailscale one
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const { pc, store, saved } = await paired();
    const port = pc.service.status().direct!.carriers.at(-1)!.split(":").at(-1);
    const tailscale = `ws://100.64.0.7:${port}`;
    store.saved = { ...store.saved!, direct: [`ws://${LAN}:9`, "ws://10.0.0.8:9", tailscale] };
    let open = 0;
    const refused: string[] = [];
    // every LAN address asked for, and the ones still open, when the Tailscale socket's connection is up
    const lanAsked: string[] = [];
    const lanOpen = new Set<string>();
    const tailscaleUp = deferred<{ asked: string[]; open: string[] }>();
    const socketFor = (url: string): WebSocket => {
      if (open >= 2) { refused.push(url); return new WebSocket("ws://127.0.0.1:1/v1/ws?v=1"); }
      open++;
      const socket = new WebSocket(url.startsWith(tailscale) ? url.replace("ws://100.64.0.7:", "ws://127.0.0.1:") : `ws://127.0.0.1:${silent.port}/v1/ws?v=1`);
      socket.addEventListener("close", () => { open--; }, { once: true });
      if (url.startsWith(tailscale)) socket.addEventListener("open", () => tailscaleUp.resolve({ asked: [...lanAsked], open: [...lanOpen] }), { once: true });
      else {
        const host = new URL(url).host;
        lanAsked.push(host);
        lanOpen.add(host);
        socket.addEventListener("close", () => lanOpen.delete(host), { once: true });
      }
      return socket;
    };
    // on a clock that does not move the relay never joins, and the silent LAN addresses keep their sockets throughout
    const transport = await transportFor(pc, store, saved, { directTailnet: () => true, directSocket: socketFor, clock: new TestClock() });
    // the plugin's two sockets are shared out: one for the first LAN address, open beside the Tailscale one, while the
    // second LAN address waits for it
    expect(await bounded(tailscaleUp.promise)).toEqual({ asked: [`${LAN}:9`], open: [`${LAN}:9`] });
    expect(refused).toEqual([]);
    expect(transport.route).toBe("direct");
    expect(pc.channels.at(-1)!.direct).toBe(tailscale);
  });

  it("gives the PC's Tailscale carrier its whole budget while LAN carriers queue in the other socket", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const { pc, store, saved } = await paired();
    const port = pc.service.status().direct!.carriers.at(-1)!.split(":").at(-1);
    const tailscale = `ws://100.64.0.7:${port}`;
    store.saved = { ...store.saved!, direct: ["ws://10.0.0.8:9", "ws://10.0.0.9:9", tailscale] };
    const clock = new TestClock();
    const firstLan = deferred<void>();
    const tailscaleAsked = deferred<void>();
    const secondLan = deferred<void>();
    let closesDelivered = 0;
    let closesBeforeSecond: number | undefined;
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) throw new RelayUnreachableError(null, true);
      if (options.direct === "ws://10.0.0.8:9") firstLan.resolve();
      if (options.direct === "ws://10.0.0.9:9") { closesBeforeSecond = closesDelivered; secondLan.resolve(); }
      if (options.direct === tailscale) { tailscaleAsked.resolve(); await secondLan.promise; }
      return pc.openChannel(channelOffer, options);
    };
    const socketFor = (url: string): WebSocket => {
      if (url.startsWith(tailscale)) return new WebSocket(url.replace("ws://100.64.0.7:", "ws://127.0.0.1:"));
      const socket = new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`);
      socket.addEventListener("close", () => { closesDelivered++; }, { once: true });
      return socket;
    };
    const opening = openRelayTransport(saved, { store, openChannel, directTailnet: () => true, directSocket: socketFor, clock });
    opening.then((transport) => cleanup.push(() => transport.close()), () => {});
    await bounded(Promise.all([firstLan.promise, tailscaleAsked.promise]));
    // the first LAN address has half the budget, then the second one its socket; the Tailscale carrier is still in the
    // race just before the budget ends
    clock.advance(DIRECT_BUDGET_MS - 1);
    const transport = await bounded(opening);
    // the second LAN address started only once the plugin delivered the first one's close, which frees its socket
    expect(closesBeforeSecond).toBe(1);
    expect(transport.route).toBe("direct");
    expect(pc.channels.at(-1)!.direct).toBe(tailscale);
  });

  it("gives the carrier a probe proved its whole budget on the switch, past two silent LAN addresses", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const pc = await pcFixture(["ws://10.0.0.8:9", "ws://10.0.0.9:9"]);
    const lan = `ws://${LAN}:${pc.service.status().direct!.carriers.at(-1)!.split(":").at(-1)}`;
    const socketFor = (url: string): WebSocket => url.startsWith(lan) ? pc.directSocket(url) : new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`);
    let paired = false;
    const third = deferred<void>();
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (paired && options?.direct === "ws://10.0.0.9:9") third.resolve();
      if (paired && options?.direct === lan) await third.promise;
      return pc.openChannel(channelOffer, options);
    };
    const transport = await transportFor(pc, new MemoryStore(), withoutDirect(pc.offer), { openChannel, directSocket: socketFor });
    paired = true;
    await routeBecomes(transport, "direct");
    expect(pc.channels.at(-1)!.direct).toBe(lan);
  }, 20_000);

  it("still tries a third LAN carrier behind two silent ones within the budget", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const { pc, store, saved } = await paired();
    // the third is the carrier the offer names too, so the race has three, not four
    const third = store.saved!.direct!.at(-1)!;
    store.saved = { ...store.saved!, direct: ["ws://10.0.0.8:9", "ws://10.0.0.9:9", third] };
    const clock = new TestClock();
    const silentAsked = [deferred<void>(), deferred<void>()];
    const thirdAsked = deferred<{ at: number; closesDelivered: number }>();
    const gaveUp: number[] = [];
    let closesDelivered = 0;
    const openChannel = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) return Promise.reject(new RelayUnreachableError(null, true));
      const signal = options.signal!;
      signal.addEventListener("abort", () => gaveUp.push(clock.now()), { once: true });
      const silent = ["ws://10.0.0.8:9", "ws://10.0.0.9:9"].indexOf(options.direct);
      if (silent >= 0) {
        silentAsked[silent]!.resolve();
        return pc.openChannel(channelOffer, options);
      }
      // the third one opens its socket through the plugin as any attempt does, then is held until the race gives it up:
      // what is checked is when it starts and how long it is given
      thirdAsked.resolve({ at: clock.now(), closesDelivered });
      const socket = options.socket!(`${options.direct}/v1/ws?v=1`);
      return new Promise((_, reject) => signal.addEventListener("abort", () => { socket.close(); reject(signal.reason); }, { once: true }));
    };
    // the plugin's count, as iOS keeps it: a socket holds its place until its close event, and a third at once is refused
    let open = 0;
    const refused: string[] = [];
    const socketFor = (url: string): WebSocket => {
      if (open >= 2) { refused.push(url); return new WebSocket("ws://127.0.0.1:1/v1/ws?v=1"); }
      open++;
      const socket = new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`);
      socket.addEventListener("close", () => { open--; closesDelivered++; }, { once: true });
      return socket;
    };
    const opening = openRelayTransport(saved, { store, openChannel, directSocket: socketFor, clock });
    opening.then((transport) => cleanup.push(() => transport.close()), () => {});
    await bounded(Promise.all(silentAsked.map((asked) => asked.promise)));
    // the budget runs on the transport's clock, so however slow this machine is, it ends only when the clock does.
    // Three carriers on two sockets take two rounds: each silent one has the first half, and the third starts as one of
    // their sockets is let go
    clock.advance(DIRECT_BUDGET_MS / 2);
    expect(gaveUp).toEqual([DIRECT_BUDGET_MS / 2, DIRECT_BUDGET_MS / 2]);
    // only once the plugin delivered a silent socket's close, which frees its place
    expect(await bounded(thirdAsked.promise)).toEqual({ at: DIRECT_BUDGET_MS / 2, closesDelivered: 1 });
    // and has the other half, to the end of the budget
    clock.advance(DIRECT_BUDGET_MS / 2 - 1);
    expect(gaveUp).toEqual([DIRECT_BUDGET_MS / 2, DIRECT_BUDGET_MS / 2]);
    clock.advance(1);
    expect(gaveUp).toEqual([DIRECT_BUDGET_MS / 2, DIRECT_BUDGET_MS / 2, DIRECT_BUDGET_MS]);
    expect(await bounded(opening.then(() => null, (error: unknown) => error))).toBeInstanceOf(RelayUnreachableError);
    expect(refused).toEqual([]);
  });

  it("leaves no timer on its clock when the race ends while a lane waits for the plugin to let a socket go", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const { pc, store, saved } = await paired();
    store.saved = { ...store.saved!, direct: ["ws://10.0.0.8:9", "ws://10.0.0.9:9", "ws://10.0.0.10:9"] };
    const clock = new TestClock();
    const relay = deferred<void>();
    const bothAsked = deferred<void>();
    const silentEnded: Promise<unknown>[] = [];
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) { await relay.promise; return pc.openChannel(channelOffer, options); }
      const attempt = pc.openChannel(channelOffer, options);
      silentEnded.push(attempt.catch(() => {}));
      if (silentEnded.length === 2) bothAsked.resolve();
      return attempt;
    };
    // a plugin that keeps each socket's place past its close (iOS: up to 5 s): none is let go during this race
    const held = (): RelaySocket => {
      const inner = new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`);
      return {
        get binaryType() { return inner.binaryType; }, set binaryType(value) { inner.binaryType = value; },
        get readyState() { return inner.readyState; },
        send: (data) => inner.send(data), close: (code, reason) => inner.close(code, reason),
        get onmessage() { return inner.onmessage; }, set onmessage(value) { inner.onmessage = value; },
        onclose: null,
        get onerror() { return inner.onerror; }, set onerror(value) { inner.onerror = value; },
      };
    };
    const opening = openRelayTransport(saved, { store, openChannel, directSocket: held, clock });
    opening.then((transport) => cleanup.push(() => transport.close()), () => {});
    await bounded(bothAsked.promise);
    // the two silent carriers are given up at half the budget, and their lanes wait for the plugin to let them go
    clock.advance(DIRECT_BUDGET_MS / 2);
    await bounded(Promise.all(silentEnded));
    await flush();
    // both lanes wait, to the end of the budget at most
    const waits = [...clock.tasks].filter(([, task]) => task.at === DIRECT_BUDGET_MS).map(([id]) => id);
    expect(waits).toHaveLength(2);
    // the relay wins meanwhile: the race is over, and neither lane waits on, before the transport is even closed
    relay.resolve();
    const transport = await bounded(opening);
    expect(transport.route).toBe("relay");
    expect(waits.filter((id) => clock.tasks.has(id))).toEqual([]);
    transport.close();
    await flush();
    expect([...clock.tasks.values()].map((task) => task.at)).toEqual([]);
  });

  it("gives a switch a probe just earned the direct carriers' whole budget, without racing the relay again", async () => {
    const pc = await pcFixture();
    const clock = new TestClock();
    let paired = false;
    let relayAfterPairing = 0;
    const directAsked = deferred<void>();
    const gate = deferred<void>();
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined && paired) relayAfterPairing++;
      if (options?.direct !== undefined) { directAsked.resolve(); await gate.promise; }
      return pc.openChannel(channelOffer, options);
    };
    const transport = await transportFor(pc, new MemoryStore(), withoutDirect(pc.offer), { openChannel, clock });
    paired = true;
    await bounded(directAsked.promise, 15_000);
    clock.advance(DIRECT_HEAD_START_MS);
    gate.resolve();
    await routeBecomes(transport, "direct");
    expect(relayAfterPairing).toBe(0);
  });

  // Sol, PR 11 final check 4: make before break. A probe only proves the PC's key; the relay goes only for a carrier that
  // passed its whole admission, and one refused for a changed offer leaves the relay as it is
  it("keeps a healthy relay when a probe proves a direct address whose full admission refuses for a changed offer, and tries it no more", async () => {
    const pc = await pcFixture();
    const clock = new TestClock();
    const store = new MemoryStore();
    let directOpens = 0;
    const refused = deferred<void>();
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct !== undefined) { directOpens++; refused.resolve(); throw new SecurityOfferChangedError("network"); }
      return pc.openChannel(channelOffer, options);
    };
    cleanup.push(() => clearPcRefusal(pc.offer.server_id));
    const transport = await transportFor(pc, store, withoutDirect(pc.offer), { openChannel, clock });
    const relay = pc.channels[0]!;
    await bounded(refused.promise, 15_000);
    const address = store.saved!.direct![0]!;
    const probed = pc.direct.length;
    // ten minutes of the upgrade's probe schedule
    for (let second = 0; second < 600; second++) { clock.advance(1_000); await flush(); }
    expect({ route: transport.route, relayUp: relay.carrierOpen, directOpens, refused: routeRefused(pc.offer.server_id, address), probedAgain: pc.direct.length - probed })
      .toEqual({ route: "relay", relayUp: true, directOpens: 1, refused: true, probedAgain: 0 });
  });

  it("gives direct a 100 ms head start, drops it to 0 ms after the relay wins, and restores it after direct wins or the network returns", async () => {
    expect(DIRECT_HEAD_START_MS).toBe(100);
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const { pc, store, saved } = await paired();
    const winners = new Set<string>();
    const silentSocket = (): WebSocket => new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`);

    // 1. First race: direct gets a 100 ms head start before the relay is started.
    const clock1 = new TestClock();
    let relayStarts1 = 0;
    const directStarted1 = deferred<void>();
    const open1 = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) relayStarts1++;
      else directStarted1.resolve();
      return pc.openChannel(channelOffer, options);
    };
    const connecting1 = openRelayTransport(saved, { store, openChannel: open1, directSocket: silentSocket, clock: clock1, relayWinners: winners });
    await bounded(directStarted1.promise);
    clock1.advance(DIRECT_HEAD_START_MS - 1);
    expect(relayStarts1).toBe(0);
    clock1.advance(1);
    const first = await bounded(connecting1);
    cleanup.push(() => first.close());
    expect(relayStarts1).toBe(1);
    expect(first.route).toBe("relay");
    expect(winners.has(saved.server_id)).toBe(true);
    first.close();

    // 2. Second race for the same PC: relay won the last race, so relay starts at 0 ms (simultaneously).
    const clock2 = new TestClock();
    let relayStarts2 = 0;
    const open2 = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) relayStarts2++;
      return pc.openChannel(channelOffer, options);
    };
    const second = await bounded(openRelayTransport(saved, { store, openChannel: open2, directSocket: silentSocket, clock: clock2, relayWinners: winners }));
    cleanup.push(() => second.close());
    expect(relayStarts2).toBe(1);
    expect(clock2.now()).toBe(0);
    expect(second.route).toBe("relay");

    // 3. Network returns (`online`): cache is cleared so direct gets its 100 ms head start again.
    globalThis.dispatchEvent(new Event("online"));
    expect(winners.has(saved.server_id)).toBe(false);
    second.close();

    // 4. Direct wins a simultaneous 0 ms race: cache is cleared, and subsequent race waits 100 ms before starting the relay.
    winners.add(saved.server_id);
    const holdRelay = deferred<void>();
    const open4 = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) await holdRelay.promise;
      return pc.openChannel(channelOffer, options);
    };
    const directWinner = await bounded(openRelayTransport(saved, { store, openChannel: open4, directSocket: pc.directSocket, relayWinners: winners }));
    cleanup.push(() => { holdRelay.resolve(); directWinner.close(); });
    expect(directWinner.route).toBe("direct");
    expect(winners.has(saved.server_id)).toBe(false);
    holdRelay.resolve();
    directWinner.close();

    const clock3 = new TestClock();
    let relayStarts3 = 0;
    const directStarted3 = deferred<void>();
    const open3 = (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) relayStarts3++;
      else directStarted3.resolve();
      return pc.openChannel(channelOffer, options);
    };
    const connecting3 = openRelayTransport(saved, { store, openChannel: open3, directSocket: silentSocket, clock: clock3, relayWinners: winners });
    await bounded(directStarted3.promise);
    clock3.advance(DIRECT_HEAD_START_MS - 1);
    expect(relayStarts3).toBe(0);
    clock3.advance(1);
    const third = await bounded(connecting3);
    cleanup.push(() => third.close());
    expect(relayStarts3).toBe(1);
  });
});

describe("direct carriers that do not all answer", () => {
  it("comes back on the carrier that proved to be the PC, past one that stays silent", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const pc = await pcFixture([`ws://10.0.0.8:${silent.port}`]);
    const store = new MemoryStore();
    const socketFor = (url: string): WebSocket => new WebSocket(url.replace(`ws://${LAN}:`, "ws://127.0.0.1:").replace("ws://10.0.0.8:", "ws://127.0.0.1:"));
    const moved = pc.opened().then(() => pc.opened());
    const transport = await transportFor(pc, store, withoutDirect(pc.offer), { directSocket: socketFor });
    const direct = await bounded(moved, 15_000);
    expect(direct.direct).toBe(`ws://${LAN}:${pc.service.status().direct!.carriers.at(-1)!.split(":").at(-1)}`);
    // admitted beside the relay first (make before break), the carrier takes the session once the relay is let go
    await routeBecomes(transport, "direct");
  });
});

describe("probing again", () => {
  it("still probes five minutes on after a relay reconnect came in between", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    const clock = new TestClock();
    let reachable = false;
    const socketFor = (url: string): WebSocket => new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : "ws://127.0.0.1:1/v1/ws?v=1");
    const reconnected = pc.opened().then(() => pc.opened());
    const transport = await transportFor(pc, store, pc.offer, { directSocket: socketFor, clock });
    pc.channels[0]!.close();
    clock.advance(1_000);
    const relayed = await reconnected;
    expect(relayed.direct).toBeUndefined();
    // the channel's engine runs on this clock too: the PONG of the round trip measured at connect is in before it moves
    // on, or its deadline would end the relay carrier under the probe
    await bounded(relayed.mux.measure());
    reachable = true;
    const moved = pc.opened();
    clock.advance(5 * 60_000);
    expect((await moved).direct).toBeDefined();
    await routeBecomes(transport, "direct");
  });
});

describe("a change of network type", () => {
  it("probes the direct carriers again at once when the phone joins a Wi-Fi, then at most every NETWORK_REPROBE_MIN_MS", async () => {
    // Android's WebView and Chrome tell the network's type; walking onto the PC's Wi-Fi with the app open fires no `online`
    const network = Object.assign(new EventTarget(), { type: "cellular" });
    Object.defineProperty(globalThis.navigator, "connection", { value: network, configurable: true });
    cleanup.push(() => { Reflect.deleteProperty(globalThis.navigator, "connection"); });
    const pc = await pcFixture();
    const clock = new TestClock();
    let reachable = false;
    let sockets = 0;
    let probed = deferred<void>();
    const socketFor = (url: string): WebSocket => {
      sockets++;
      const socket = new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : "ws://127.0.0.1:1/v1/ws?v=1");
      socket.addEventListener("close", () => probed.resolve());
      return socket;
    };
    const transport = await transportFor(pc, new MemoryStore(), pc.offer, { directSocket: socketFor, clock });
    // the probe after connecting found no direct carrier: the relay carries it, and the next timed probe is 5 min away
    await bounded(probed.promise);
    expect(transport.route).toBe("relay");
    const settle = async (): Promise<void> => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
    const change = (type: string): void => { network.type = type; network.dispatchEvent(new Event("change")); };
    // an estimate that changed on the same network is no change
    let before = sockets;
    network.dispatchEvent(new Event("change"));
    await settle();
    expect(sockets).toBe(before);
    // joined a Wi-Fi: probed at once (this one is not the PC's)
    probed = deferred<void>();
    change("wifi");
    await bounded(probed.promise);
    // a probe still running when the type changed is followed by this one as it ends (its socket's error and close
    // come in one turn): no clock time passes, only the microtasks after that close
    await settle();
    expect(sockets).toBeGreaterThan(before);
    // the wake also probed the relay carrier: its PONG (a probe out is shared) is in before the clock moves on
    await bounded((transport as unknown as { channel: RelayChannel }).channel.mux.measure());
    // left it and joined the PC's within the wait: no probe yet, one when the wait ends, which moves to the direct carrier
    reachable = true;
    before = sockets;
    change("cellular");
    change("wifi");
    await settle();
    expect(sockets).toBe(before);
    const moved = pc.opened();
    clock.advance(NETWORK_REPROBE_MIN_MS);
    expect((await bounded(moved)).direct).toBeDefined();
    await routeBecomes(transport, "direct");
  });
});

describe("a handover that ends the direct carrier", () => {
  it("moves back off the relay within seconds once the PC's direct carrier answers again, not at the next five-minute probe", async () => {
    // on Tailscale over LTE, the phone joins the PC's Wi-Fi: Android ends the direct socket, and for a few seconds
    // neither of the PC's carriers answers while the new network settles, so the reconnect lands on the relay
    const network = Object.assign(new EventTarget(), { type: "cellular" });
    Object.defineProperty(globalThis.navigator, "connection", { value: network, configurable: true });
    cleanup.push(() => { Reflect.deleteProperty(globalThis.navigator, "connection"); });
    const pc = await pcFixture();
    const clock = new TestClock();
    let reachable = true;
    let transport: RelayTransport | undefined;
    const probedOnRelay = deferred<void>();
    const socketFor = (url: string): WebSocket => {
      const onRelay = transport?.route === "relay";
      const socket = new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : "ws://127.0.0.1:1/v1/ws?v=1");
      socket.addEventListener("close", () => { if (onRelay) probedOnRelay.resolve(); });
      return socket;
    };
    transport = await transportFor(pc, new MemoryStore(), pc.offer, { directSocket: socketFor, clock });
    expect(transport.route).toBe("direct");
    reachable = false;
    const reconnected = pc.opened();
    network.type = "wifi";
    network.dispatchEvent(new Event("change"));
    pc.channels.at(-1)!.close();
    clock.advance(1_000);
    // losing the direct carrier falls back to the relay at once
    expect((await reconnected).direct).toBeUndefined();
    await routeBecomes(transport, "relay");
    // the probe the relay carrier starts with still finds nothing: the network has not settled yet
    await bounded(probedOnRelay.promise);
    // it ends in the microtasks after its socket's close, and sets the next probe's timer before the clock moves on
    await flush();
    reachable = true;
    const moved = pc.opened();
    clock.advance(30_000);
    expect((await bounded(moved)).direct).toBeDefined();
    await routeBecomes(transport, "direct");
  });

  it("keeps the settle window's probe times whatever probes run out of turn or start before it", () => {
    const fiveMinutes = 5 * 60_000;
    // the page shown again probed at 42 s, between the 40 s and 45 s probes: the 45 s one still comes
    expect(nextDirectProbeAt(42_000, 0, 1)).toBe(45_000);
    // the window began while a probe was running (a network change on a hidden page): its 2 s probe still comes
    expect(nextDirectProbeAt(-500, 0, 1)).toBe(2_000);
    // past the window, and outside any, every five minutes times the backoff
    expect(nextDirectProbeAt(180_500, 0, 2)).toBe(180_500 + 2 * fiveMinutes);
    expect(nextDirectProbeAt(1_000, -Infinity, 1)).toBe(1_000 + fiveMinutes);
  });

  it("probes within 5 s of any moment of the window's first two minutes, and within 10 s up to three", () => {
    for (let at = 0; at < 180_000; at += 250) {
      expect(nextDirectProbeAt(at, 0, 1) - at).toBeLessThanOrEqual(at < 120_000 ? 5_000 : 10_000);
    }
  });

  it("moves to a direct carrier that answers again 40 s after the handover within 10 s", async () => {
    const pc = await pcFixture();
    const clock = new TestClock();
    let reachable = true;
    let transport: RelayTransport | undefined;
    const carrier = carrierThatComesBack(() => reachable, () => transport);
    transport = await transportFor(pc, new MemoryStore(), pc.offer, { directSocket: carrier.socket, clock });
    expect(transport.route).toBe("direct");
    // the handover ends the direct carrier at 0 s, and the PC's carriers stay silent while the new network settles
    reachable = false;
    const onRelay = pc.opened();
    pc.channels.at(-1)!.close();
    clock.advance(1_000);
    expect((await onRelay).direct).toBeUndefined();
    await routeBecomes(transport, "relay");
    await secondsPass(clock, 39, carrier.probing);
    expect(clock.now()).toBe(40_000);
    expect(transport.route).toBe("relay");
    reachable = true;
    const moved = pc.opened();
    await secondsPass(clock, 20, carrier.probing, () => leftRelay(transport!));
    // the switch began within 10 s of the carrier answering; the reconnect after it takes no clock time
    expect(clock.now() - 40_000).toBeLessThanOrEqual(10_000);
    expect((await bounded(moved)).direct).toBeDefined();
    await routeBecomes(transport, "direct");
  });

  it("starts a settle window when a page loads onto the relay during the outage, and moves to direct back at 30 s within 10 s", async () => {
    const pc = await pcFixture();
    const store = new MemoryStore();
    // paired, on the PC's direct carrier; the page then reloads while that carrier is silent (a handover)
    (await transportFor(pc, store, pc.offer)).close();
    const { code: _code, ...saved } = pc.offer;
    const clock = new TestClock();
    let reachable = false;
    let transport: RelayTransport | undefined;
    const carrier = carrierThatComesBack(() => reachable, () => transport);
    transport = await transportFor(pc, store, saved, { directSocket: carrier.socket, clock });
    expect(transport.route).toBe("relay");
    // the probe it starts with, and every one until 30 s, finds nothing
    await secondsPass(clock, 30, carrier.probing);
    expect(transport.route).toBe("relay");
    reachable = true;
    const moved = pc.opened();
    await secondsPass(clock, 20, carrier.probing, () => leftRelay(transport!));
    expect(clock.now() - 30_000).toBeLessThanOrEqual(10_000);
    expect((await bounded(moved)).direct).toBeDefined();
    await routeBecomes(transport, "direct");
  });

  it("moves to a Tailscale carrier that answers just after its probe failed within 10 s, while LAN addresses keep the plugin's sockets", async () => {
    // the PC names three LAN addresses before its Tailscale one; on iOS a closed socket keeps its place for up to 5 s, so
    // trying all three takes the LAN lane 10 s, and the Tailscale lane must not wait for it
    const pc = await pcFixture(["ws://10.0.0.8:7319", "ws://10.0.0.9:7319"], undefined, [TAILNET]);
    const clock = new TestClock();
    let transport: RelayTransport | undefined;
    const plugin = iosPlugin(pc, clock, () => transport);
    transport = await transportFor(pc, new MemoryStore(), pc.offer, { directSocket: plugin.socket, directTailnet: () => true, clock });
    expect(transport.route).toBe("relay");
    await drained(plugin.probing);
    // from now each LAN socket takes a place; the 2 s probes find every carrier refusing
    plugin.mode.lan = "hold";
    await secondsPass(clock, 2, plugin.probing);
    // the Tailscale carrier answers right after its probe failed
    plugin.mode.tailscale = "answer";
    const moved = pc.opened();
    await secondsPass(clock, 20, plugin.probing, () => leftRelay(transport!));
    expect(clock.now() - 2_000).toBeLessThanOrEqual(10_000);
    expect((await bounded(moved)).direct).toBe(TAILNET);
    await routeBecomes(transport, "direct");
  });

  it("reconnects on the LAN carrier a probe proved, while the Tailscale lane's socket still holds a place", async () => {
    const pc = await pcFixture([], undefined, [TAILNET]);
    const clock = new TestClock();
    let transport: RelayTransport | undefined;
    const plugin = iosPlugin(pc, clock, () => transport);
    transport = await transportFor(pc, new MemoryStore(), pc.offer, { directSocket: plugin.socket, directTailnet: () => true, clock });
    expect(transport.route).toBe("relay");
    await drained(plugin.probing);
    // the PC's Wi-Fi answers; its Tailscale carrier, not up yet, keeps each socket's place for 5 s
    plugin.mode.lan = "answer";
    plugin.mode.tailscale = "hold";
    const moved = pc.opened();
    await secondsPass(clock, 10, plugin.probing, () => leftRelay(transport!));
    expect((await bounded(moved)).direct).toStartWith(`ws://${LAN}:`);
    await routeBecomes(transport, "direct");
  });

  it("keeps probing at the settle pace when the relay drops while its first probe runs", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const pc = await pcFixture();
    const clock = new TestClock();
    let reachable = true;
    let transport: RelayTransport | undefined;
    const probing = deferred<void>();
    const probedAgain = deferred<void>();
    let relayProbes = 0;
    // while the network settles a reconnect's direct attempt is refused; the first relay carrier's probe gets no answer
    // (it is still waiting when that carrier drops), and a later one is refused
    const socketFor = (url: string): WebSocket => {
      if (reachable) return new WebSocket(url.replace(`ws://${LAN}:`, "ws://127.0.0.1:"));
      if (transport?.route !== "relay") return new WebSocket("ws://127.0.0.1:1/v1/ws?v=1");
      if (relayProbes++ === 0) {
        probing.resolve();
        return new WebSocket(`ws://127.0.0.1:${silent.port}/v1/ws?v=1`);
      }
      const refused = new WebSocket("ws://127.0.0.1:1/v1/ws?v=1");
      refused.addEventListener("close", () => probedAgain.resolve());
      return refused;
    };
    const settle = async (): Promise<void> => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
    transport = await transportFor(pc, new MemoryStore(), pc.offer, { directSocket: socketFor, clock });
    expect(transport.route).toBe("direct");
    reachable = false;
    const onRelay = pc.opened();
    pc.channels.at(-1)!.close();
    clock.advance(1_000);
    expect((await onRelay).direct).toBeUndefined();
    await bounded(probing.promise);
    // the relay carrier drops while that probe still waits: the next relay carrier keeps the settle pace
    const againOnRelay = pc.opened();
    pc.channels.at(-1)!.close();
    clock.advance(1_000);
    expect((await againOnRelay).direct).toBeUndefined();
    await routeBecomes(transport, "relay");
    // its 2 s settle probe is due already and finds nothing yet
    await bounded(probedAgain.promise);
    await settle();
    reachable = true;
    const moved = pc.opened();
    clock.advance(30_000);
    expect((await bounded(moved)).direct).toBeDefined();
    await routeBecomes(transport, "direct");
  });
});

describe("a planned switch", () => {
  it("is not reported as a lost carrier, a real loss is", async () => {
    const pc = await pcFixture();
    const losses: Error[] = [];
    const moved = pc.opened().then(() => pc.opened());
    const transport = await transportFor(pc, new MemoryStore(), withoutDirect(pc.offer), { onClose: (error) => losses.push(error) });
    const direct = await moved;
    expect(direct.direct).toBeDefined();
    await routeBecomes(transport, "direct");
    expect(losses).toEqual([]);
    const back = pc.opened();
    direct.close();
    await back;
    expect(losses).toHaveLength(1);
  });

  it("waits until no WebSocket sent anything for three seconds", async () => {
    const pc = await pcFixture();
    const clock = new TestClock();
    let reachable = false;
    let probed = deferred<void>();
    const socketFor = (url: string): WebSocket => {
      const socket = new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : "ws://127.0.0.1:1/v1/ws?v=1");
      socket.addEventListener("close", () => probed.resolve());
      return socket;
    };
    const transport = await transportFor(pc, new MemoryStore(), pc.offer, { directSocket: socketFor, clock });
    await probed.promise;
    const terminal = transport.openSocket("/ws");
    cleanup.push(() => terminal.close());
    await bounded(new Promise<void>((resolve, reject) => { terminal.onopen = () => resolve(); terminal.onclose = () => reject(new Error("closed")); }));
    reachable = true;
    probed = deferred<void>();
    terminal.send(JSON.stringify({ type: "ping" }));
    const before = pc.channels.length;
    const moved = pc.opened();
    globalThis.dispatchEvent(new Event("online"));
    await bounded(probed.promise);
    // the carrier admitted beside the relay; the terminal sent within three seconds, so the relay still carries it
    expect((await moved).direct).toBeDefined();
    expect(pc.channels.length).toBe(before + 1);
    // adopted, and the quiet check made at once on adoption kept the relay: no switch has started
    await switchPending(transport, true);
    expect((transport as unknown as { switching?: unknown }).switching).toBeUndefined();
    expect(transport.route).toBe("relay");
    clock.advance(5_000);
    await routeBecomes(transport, "direct");
  });
});

describe("a carrier admitted beside the relay", () => {
  // Sol, PR 11 final check 5: a carrier that passed admission dies while the switch waits for the relay to be quiet
  it("keeps the relay and its session when the carrier admitted beside it closes while the switch waits, and starts no race", async () => {
    const pc = await pcFixture();
    const clock = new TestClock();
    let reachable = false;
    let probed = deferred<void>();
    const socketFor = (url: string): WebSocket => {
      const socket = new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : "ws://127.0.0.1:1/v1/ws?v=1");
      socket.addEventListener("close", () => probed.resolve());
      return socket;
    };
    const admitted = deferred<RelayChannel>();
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      const channel = await pc.openChannel(channelOffer, options);
      if (options?.direct !== undefined) admitted.resolve(channel);
      return channel;
    };
    const transport = await transportFor(pc, new MemoryStore(), pc.offer, { openChannel, directSocket: socketFor, clock });
    const relay = pc.channels[0]!;
    await probed.promise;
    // the relay carries traffic: the switch waits for three quiet seconds on the test's clock
    const terminal = transport.openSocket("/ws");
    cleanup.push(() => terminal.close());
    await bounded(new Promise<void>((resolve, reject) => { terminal.onopen = () => resolve(); terminal.onclose = () => reject(new Error("closed")); }));
    reachable = true;
    terminal.send(JSON.stringify({ type: "ping" }));
    globalThis.dispatchEvent(new Event("online"));
    const candidate = await bounded(admitted.promise, 15_000);
    await switchPending(transport, true);
    const opened = pc.channels.length;
    candidate.close();
    await switchPending(transport, false);
    // the relay is quiet now: nothing closes it, and nothing races
    clock.advance(10_000);
    await flush();
    expect({ relayUp: relay.carrierOpen, route: transport.route, opened: pc.channels.length - opened, terminal: terminal.readyState })
      .toEqual({ relayUp: true, route: "relay", opened: 0, terminal: WebSocket.OPEN });
  });

  // one lane's carrier waits for the switch beside a busy relay when the other lane admits one too: one waits, the other goes
  it("keeps the first carrier waiting for the switch when the other lane admits one beside a busy relay, and closes the later one", async () => {
    const pc = await pcFixture([], undefined, [TAILNET]);
    const clock = new TestClock();
    let transport: RelayTransport | undefined;
    const plugin = iosPlugin(pc, clock, () => transport);
    const admitted: { channel: RelayChannel; closed: boolean }[] = [];
    const first = deferred<void>(), second = deferred<void>(), oneClosed = deferred<void>();
    const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
      if (options?.direct === undefined) return pc.openChannel(channelOffer, options);
      const channel = await pc.openChannel(channelOffer, options);
      const entry = { channel, closed: false };
      // the transport lets a candidate go by closing it
      const close = channel.close.bind(channel);
      channel.close = () => { entry.closed = true; oneClosed.resolve(); close(); };
      admitted.push(entry);
      (admitted.length === 1 ? first : second).resolve();
      return channel;
    };
    transport = await transportFor(pc, new MemoryStore(), pc.offer, { openChannel, directSocket: plugin.socket, directTailnet: () => true, clock });
    expect(transport.route).toBe("relay");
    const relay = pc.channels[0]!;
    await drained(plugin.probing);
    // the relay carries traffic: the switch waits for quiet seconds on the test's clock, which stands still
    const terminal = transport.openSocket("/ws");
    cleanup.push(() => terminal.close());
    await bounded(new Promise<void>((resolve, reject) => { terminal.onopen = () => resolve(); terminal.onclose = () => reject(new Error("closed")); }));
    terminal.send(JSON.stringify({ type: "ping" }));
    // Tailscale answers first: its lane admits a carrier, which waits for the switch
    plugin.mode.tailscale = "answer";
    globalThis.dispatchEvent(new Event("online"));
    await bounded(first.promise, 15_000);
    const waiting = admitted[0]!.channel;
    // then the LAN answers too, and its lane admits another
    plugin.mode.lan = "answer";
    globalThis.dispatchEvent(new Event("online"));
    await bounded(second.promise, 15_000);
    await bounded(oneClosed.promise, 15_000);
    expect({ closed: admitted.map((entry) => entry.closed), waiting: (transport as unknown as { adopted?: { channel: RelayChannel } }).adopted?.channel === waiting, relayUp: relay.carrierOpen })
      .toEqual({ closed: [false, true], waiting: true, relayUp: true });
  });
});

describe("what holds a switch back", () => {
  it("counts a request that only mentions event streams in its Accept header", async () => {
    const pc = await pcFixture();
    const transport = await openRelayTransport(pc.offer, { store: new MemoryStore(), openChannel: pc.openChannel });
    cleanup.push(() => transport.close());
    const open = (): number => (transport as unknown as { openHttp: number }).openHttp;
    const abort = new AbortController();
    cleanup.push(() => abort.abort());
    const response = await transport.fetch("/api/machines/events", { signal: abort.signal, headers: { accept: "application/json, text/event-stream;q=0" } });
    expect(open()).toBe(1);
    abort.abort();
    await response.body?.cancel().catch(() => {});
  });
});

describe("probing a direct carrier", () => {
  it("proves the PC and makes no session; another key is not the PC", async () => {
    const pc = await pcFixture();
    const carrier = `ws://${LAN}:${pc.service.status().direct!.carriers[0]!.split(":").at(-1)}`;
    expect(await probeDirect(pc.offer, carrier, pc.directSocket, 2_000)).toBe(true);
    expect(await probeDirect({ ...pc.offer, server_public_key: exportPublicKey(generateKeyPair().publicKey) }, carrier, pc.directSocket, 2_000)).toBe(false);
    expect(pc.service.status().sessions).toBe(0);
  });

  it("leaves nothing running after a host that is not the PC never answers the handshake", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 426 }),
      websocket: { open: (socket) => { socket.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} } });
    cleanup.push(() => silent.stop(true));
    const live = new Set<unknown>();
    const { setInterval: realSet, clearInterval: realClear } = globalThis;
    globalThis.setInterval = ((callback: () => void, ms?: number) => { const id = realSet(callback, ms); live.add(id); return id; }) as typeof setInterval;
    globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => { live.delete(id); realClear(id); }) as typeof clearInterval;
    cleanup.push(() => { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; for (const id of live) realClear(id as never); });
    const offer: RelayOffer = { v: 1, server_id: "0123456789abcdef0123456789abcdef", server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.test" };
    const proven = await probeDirect(offer, `ws://${LAN}:${silent.port}`, (url) => new WebSocket(url.replace(`ws://${LAN}:`, "ws://127.0.0.1:")), 300);
    expect(proven).toBe(false);
    expect(live.size).toBe(0);
  });

  it("leaves nothing running when the socket refuses the handshake's first send", async () => {
    const live = new Set<unknown>();
    const { setInterval: realSet, clearInterval: realClear } = globalThis;
    globalThis.setInterval = ((callback: () => void, ms?: number) => { const id = realSet(callback, ms); live.add(id); return id; }) as typeof setInterval;
    globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => { live.delete(id); realClear(id); }) as typeof clearInterval;
    cleanup.push(() => { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; for (const id of live) realClear(id as never); });
    const offer: RelayOffer = { v: 1, server_id: "0123456789abcdef0123456789abcdef", server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.test" };
    const socket = { binaryType: "arraybuffer" as BinaryType, readyState: 1, onmessage: null as ((event: MessageEvent) => void) | null, onclose: null, onerror: null,
      send() { throw new Error("socket refused the send"); }, close() {} };
    const probing = probeDirect(offer, `ws://${LAN}:7319`, () => socket, 2_000);
    socket.onmessage?.({ data: JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) }) } as MessageEvent);
    expect(await probing).toBe(false);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(live.size).toBe(0);
  });

  it("pairs with a six-digit code directly, and still refuses codeless pairing without a saved device", async () => {
    const pc = await pcFixture();
    const carrier = `ws://${LAN}:${pc.service.status().direct!.carriers[0]!.split(":").at(-1)}`;
    const { code: _code, ...codeless } = pc.offer;
    const error = await openRelayChannel(codeless, { store: new MemoryStore(), direct: carrier, socket: pc.directSocket }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DirectCarrierUnusableError);
    expect(pc.direct).toEqual([]);
    const channel = await openRelayChannel(pc.offer, { store: new MemoryStore(), direct: carrier, socket: pc.directSocket });
    cleanup.push(() => channel.close());
    expect(channel.direct).toBe(carrier);
    expect(channel.device.device_id).toBeTruthy();
  });
});
