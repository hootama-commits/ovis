import { afterEach, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizePairCode, PairCodeHost, randomPairCode } from "../../../../packages/crypto/relay-pair-code.ts";
import { deriveServerId } from "../../../../packages/crypto/relay-server-proof.ts";
import { SecurityOfferChangedError, type RelaySocket } from "../../../../packages/mux/relay-channel.ts";
import { TypedCodeError } from "../../../../packages/mux/relay-code-offer.ts";
import { exportPublicKey, generateKeyPair, importPublicKey } from "../../../../packages/mux/relay-e2ee.ts";
import { encodeOffer, type RelayOffer } from "../../../../packages/mux/relay-offer.ts";
import { WINDOW_PC_GRACE_MS, windowPcId, type Machine } from "../../../../packages/protocol/machines.ts";
import type { CompletionTracker } from "../../panes/completion.ts";
import type { PushService } from "../notify/push-payload.ts";
import { AccountPcError } from "./account-pc-offer.ts";
import { ACCOUNT_PC_CHECK_CACHE_MAX, ACCOUNT_PC_CHECK_WINDOW_MS, ACCOUNT_PC_CHECKS_PER_WINDOW, ACCOUNT_PC_MS, ACCOUNT_PC_NEGATIVE_CACHE_MS, RELAY_FOUND_MS, type HeldAccountPc, type JobState, type Runtime, WindowSignatureTimeout } from "./machines-parts.ts";
import { AccountAddChannel } from "./account-add-channel.ts";
import { relayClock } from "../../relay/clock.ts";
import type { RelayIdentity } from "../../relay/identity.ts";
import type { SshConnection } from "./ssh.ts";
import { MachineManager, WindowPcError } from "./machines.ts";
import * as identities from "../../relay/identity.ts";
import * as relayPcs from "./relay-pc.ts";
import { RelayPcKey, RelayPcRefused, RouteRefusals, WindowRelayPcKey, type RelayPcTunnel } from "./relay-pc.ts";

// Characterisation pins for MachineManager's account PC group (the PCs of the account it checks, keys, pairs and opens
// through the relay, the PCs typed codes find, and an account add's take over SSH): every refusal, what each one
// spends or keeps, and that a refusal dials nothing. The happy paths over a real relay are in relay-pc*.contract.test.ts.

const ends: (() => unknown)[] = [];
afterEach(async () => { for (const end of ends.splice(0).reverse()) await end(); });

type Inside = {
  foundByCode: Map<string, { offer: RelayOffer; at: number }>;
  accountPcs: Map<string, HeldAccountPc>;
  accountPcTickets: Map<string, HeldAccountPc>;
  accountPcCheckCache: Map<string, { state: string; at: number }>;
  routeRefusals: Map<string, RouteRefusals>;
  openingWindowPcs: Map<string, { abort: AbortController; opened: Promise<Machine> }>;
  machines: Map<string, Runtime>;
  jobs: Map<string, JobState>;
  runtime(machine: Machine): Runtime;
  inspectForAccount(job: JobState, ssh: SshConnection, generation: number): Promise<unknown>;
};
const inside = (manager: MachineManager): Inside => manager as unknown as Inside;

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-account-pc-pins-"));
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeManager(options: { dir?: string; now?: () => number; relaySocket?: (url: string) => RelaySocket; serverId?: () => string | undefined; push?: Partial<PushService> } = {}) {
  const dir = options.dir ?? stateDir();
  const manager = new MachineManager(dir, (options.push ?? { gone: () => {} }) as PushService, {} as CompletionTracker, async () => { throw new Error("local offline"); }, {
    ...(options.now ? { now: options.now } : {}), ...(options.relaySocket ? { relaySocket: options.relaySocket } : {}), ...(options.serverId ? { serverId: options.serverId } : {}),
  });
  ends.push(() => manager.stop());
  return { manager, dir };
}

function pcEntry(name = "Desk") {
  const key = exportPublicKey(generateKeyPair().publicKey);
  return { server_id: deriveServerId(importPublicKey(key)), server_public_key: key, relay: "wss://relay.example", name };
}

const offerOf = (pc: ReturnType<typeof pcEntry>, extra: Partial<RelayOffer> = {}): RelayOffer =>
  ({ v: 1, server_id: pc.server_id, server_public_key: pc.server_public_key, relay: pc.relay, ...extra });

/** a saved relay PC of `serverId` on disk before the manager starts: switched off, so nothing dials it */
function savedPc(dir: string, serverId: string): string {
  const id = randomUUID();
  writeFileSync(join(dir, "relay-pcs.json"), JSON.stringify([{ id, name: "Saved", enabled: false, kind: "relay", relay: { server_id: serverId, relay: "wss://relay.example" } }]));
  return id;
}

const silentSocket = (): RelaySocket => ({ binaryType: "arraybuffer", readyState: 1, onclose: null, onerror: null, onmessage: null, close() {}, send() {} });

/** a relay that closes every socket at once (1006), as one that cannot be reached; it counts its dials */
function closingRelay() {
  const dialed: string[] = [];
  const socket = (url: string): RelaySocket => {
    dialed.push(url);
    const opened = silentSocket();
    queueMicrotask(() => opened.onclose?.(new CloseEvent("close", { code: 1006 })));
    return opened;
  };
  return { dialed, socket };
}

/** a relay whose sockets close only when the test says so */
function heldRelay() {
  const dialed: string[] = [];
  const held: (() => void)[] = [];
  const socket = (url: string): RelaySocket => {
    dialed.push(url);
    const opened = silentSocket();
    held.push(() => opened.onclose?.(new CloseEvent("close", { code: 1006 })));
    return opened;
  };
  return { dialed, held, socket };
}

/** the PC that shows `code`, answering one exchange with `offer` (packages/crypto/relay-pair-code.ts), once `gate` settles */
function codeHost(code: string, offer: () => RelayOffer, gate: () => Promise<void> = () => Promise.resolve()) {
  return (): RelaySocket => {
    const host = new PairCodeHost(normalizePairCode(code)!);
    const opened: RelaySocket = { ...silentSocket(), send(data) {
      const reply = host.answer(new Uint8Array(data as ArrayBuffer), JSON.stringify(offer()))!;
      queueMicrotask(() => opened.onmessage?.(new MessageEvent("message", { data: reply.slice().buffer })));
    } };
    void gate().then(() => opened.onmessage?.(new MessageEvent("message", { data: host.hello().slice().buffer })));
    return opened;
  };
}

const failureOf = (promise: Promise<unknown>): Promise<string> => promise.then(() => "no failure", (error: unknown) =>
  error instanceof TypedCodeError ? `typed:${error.failure}` : error instanceof AccountPcError ? `account:${error.failure}`
    : error instanceof WindowPcError ? `window:${error.code}` : error instanceof Error ? error.message : String(error));

/** a window's sign-in key as the desktop sends it: a P-256 public key, SPKI, base64url */
async function windowKey(): Promise<string> {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url");
}

const relayKeys = (dir: string): string[] => existsSync(join(dir, "relay-pcs")) ? readdirSync(join(dir, "relay-pcs")) : [];

it("finds a PC by a typed code only for a string of at most 64 characters, and dials nothing once stopping", async () => {
  const relay = closingRelay();
  const { manager } = makeManager({ relaySocket: relay.socket });
  for (const code of [42, null, "A".repeat(65)]) expect(await failureOf(manager.relayFoundByCode(code))).toBe("typed:not-a-code");
  expect(relay.dialed).toEqual([]);
  await manager.stop();
  expect(await failureOf(manager.relayFoundByCode(randomPairCode()))).toBe("Server stopping");
  expect(relay.dialed).toEqual([]);
});

it("holds what a typed code found under a fresh ticket, drops tickets older than RELAY_FOUND_MS, and keeps at most 8", async () => {
  let now = 5_000_000;
  const code = randomPairCode();
  let current = offerOf(pcEntry(), { code: "123456", name: "Desk" });
  const { manager } = makeManager({ now: () => now, relaySocket: codeHost(code, () => current) });
  const found = inside(manager).foundByCode;

  const first = await manager.relayFoundByCode(code);
  expect(first).toEqual({ ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), server_id: current.server_id, name: "Desk" });
  // the offer is held whole, its one-time code included; the window gets only the ID to compare
  expect(found.get(first.ticket)).toEqual({ offer: current, at: now });

  const { name: _name, ...unnamed } = offerOf(pcEntry(), { code: "654321" });
  current = unnamed;
  now += RELAY_FOUND_MS;
  const second = await manager.relayFoundByCode(code);
  expect(second.name).toBeNull();
  expect(second.ticket).not.toBe(first.ticket);
  // exactly RELAY_FOUND_MS old: still held
  expect([...found.keys()]).toEqual([first.ticket, second.ticket]);
  now += 1;
  current = offerOf(pcEntry(), { code: "111111" });
  const third = await manager.relayFoundByCode(code);
  expect([...found.keys()]).toEqual([second.ticket, third.ticket]);

  const more: string[] = [];
  for (let index = 0; index < 6; index++) {
    current = offerOf(pcEntry(), { code: "222222" });
    more.push((await manager.relayFoundByCode(code)).ticket);
  }
  expect([...found.keys()]).toEqual([second.ticket, third.ticket, ...more]);
  // a ninth drops the oldest
  const ninth = (await manager.relayFoundByCode(code)).ticket;
  expect([...found.keys()]).toEqual([third.ticket, ...more, ninth]);
});

it("holds nothing a typed code found once the server began stopping during the exchange", async () => {
  const code = randomPairCode();
  const gate = Promise.withResolvers<void>();
  const { manager } = makeManager({ relaySocket: codeHost(code, () => offerOf(pcEntry(), { code: "123456" }), () => gate.promise) });
  const finding = failureOf(manager.relayFoundByCode(code));
  await manager.stop();
  gate.resolve();
  expect(await finding).toBe("Server stopping");
  expect(inside(manager).foundByCode.size).toBe(0);
});

it("adds by a found ticket only while it is held and not older than RELAY_FOUND_MS, and spends it at its first use", async () => {
  let now = 9_000_000;
  const relay = closingRelay();
  const saved = pcEntry("Saved");
  const dir = stateDir();
  savedPc(dir, saved.server_id);
  const { manager } = makeManager({ dir, now: () => now, relaySocket: relay.socket });
  const found = inside(manager).foundByCode;
  const pc = pcEntry();

  for (const ticket of ["nope", 42]) expect(await failureOf(manager.addRelay(undefined, undefined, ticket))).toContain("no longer waiting");
  // too old: refused, and left for relayFoundByCode to drop
  found.set("old", { offer: offerOf(pc, { code: "123456" }), at: now - RELAY_FOUND_MS - 1 });
  expect(await failureOf(manager.addRelay(undefined, undefined, "old"))).toContain("no longer waiting");
  expect(found.has("old")).toBe(true);

  // exactly RELAY_FOUND_MS old: taken and spent, though the name given is refused after it
  found.set("edge", { offer: offerOf(pc, { code: "123456" }), at: now - RELAY_FOUND_MS });
  expect(await failureOf(manager.addRelay(undefined, " ", "edge"))).toBe("Enter a PC name (1–100 characters)");
  expect(found.has("edge")).toBe(false);
  found.set("long", { offer: offerOf(pc, { code: "123456" }), at: now });
  expect(await failureOf(manager.addRelay(undefined, "x".repeat(101), "long"))).toBe("Enter a PC name (1–100 characters)");
  expect(found.has("long")).toBe(false);

  // an offer with no one-time code is no pairing link, and the ticket is spent all the same
  found.set("bare", { offer: offerOf(pc), at: now });
  expect(await failureOf(manager.addRelay(undefined, undefined, "bare"))).toContain("not a pairing link");
  expect(found.has("bare")).toBe(false);

  // a PC already listed: no key is made for it
  found.set("listed", { offer: offerOf(saved, { code: "123456" }), at: now });
  expect(await failureOf(manager.addRelay(undefined, undefined, "listed"))).toBe("That PC is already added.");
  expect(found.has("listed")).toBe(false);
  expect(relayKeys(dir)).toEqual([]);
  expect(relay.dialed).toEqual([]);
});

it("adds no PC and keeps no key when the tunnel to the PC is refused, and a stopping server takes no ticket", async () => {
  const relay = closingRelay();
  const { manager, dir } = makeManager({ relaySocket: relay.socket });
  const pc = pcEntry();
  // this PC's tunnels to that PC were refused for a changed offer: a new one dials nothing and fails at once
  const refusals = new RouteRefusals();
  refusals.relay = new SecurityOfferChangedError("relay");
  inside(manager).routeRefusals.set(pc.server_id, refusals);
  const link = encodeOffer(offerOf(pc, { code: "123456", name: "Desk" }), "https://app.example");
  const refused = await manager.addRelay(`  ${link}  `).then(() => null, (error: unknown) => error as Error);
  expect(refused?.message).toStartWith("Connection blocked: the relay changed the security offer");
  expect(refused?.cause).toBeInstanceOf(RelayPcRefused);
  expect(manager.list().some((machine) => machine.kind === "relay")).toBe(false);
  expect(relayKeys(dir)).toEqual([]);
  expect(existsSync(join(dir, "relay-pcs.json"))).toBe(false);
  expect(relay.dialed).toEqual([]);

  for (const link of [42, "x".repeat(4097), encodeOffer(offerOf(pc), "https://app.example")]) expect(await failureOf(manager.addRelay(link))).toContain("not a pairing link");

  inside(manager).foundByCode.set("kept", { offer: offerOf(pc, { code: "123456" }), at: 0 });
  await manager.stop();
  expect(await failureOf(manager.addRelay(undefined, undefined, "kept"))).toBe("Server stopping");
  expect(inside(manager).foundByCode.has("kept")).toBe(true);
});

it("refuses a window open before it dials anything: a bad entry or sign-in key, this PC, or a PC already listed", async () => {
  const relay = closingRelay();
  const own = pcEntry("This PC");
  const saved = pcEntry("Saved");
  const dir = stateDir();
  const savedId = savedPc(dir, saved.server_id);
  const { manager } = makeManager({ dir, relaySocket: relay.socket, serverId: () => own.server_id });
  const key = await windowKey();
  expect(key).toHaveLength(122);

  expect(await failureOf(manager.openAccountPc({ ...pcEntry(), server_id: "0".repeat(32) }, key))).toBe("account:invalid");
  for (const bad of [undefined, key.slice(1), `${key}A`, `${key.slice(1)}+`]) expect(await failureOf(manager.openAccountPc(pcEntry(), bad))).toBe("window:invalid_body");
  expect(await failureOf(manager.openAccountPc(own, key))).toBe("window:already_listed");
  expect(await failureOf(manager.openAccountPc(saved, key))).toBe("window:already_listed");
  // a fallback names the exact saved row, and only while that row's pairing is refused
  expect(await failureOf(manager.openAccountPc(saved, key, savedId))).toBe("window:already_listed");
  expect(await failureOf(manager.openAccountPc(saved, key, randomUUID()))).toBe("window:already_listed");
  expect(relay.dialed).toEqual([]);
  expect(inside(manager).openingWindowPcs.size).toBe(0);

  await manager.stop();
  expect(await failureOf(manager.openAccountPc(pcEntry(), key))).toBe("window:machine_unavailable");
  expect(relay.dialed).toEqual([]);
  expect(inside(manager).openingWindowPcs.size).toBe(0);
});

it("a sign-in key that is not one changes nothing the window opened", async () => {
  const { manager } = makeManager({ relaySocket: closingRelay().socket });
  standIns();
  const pc = pcEntry();
  const key = await windowKey();
  const opened = await manager.openAccountPc(pc, key);
  for (const bad of [key.slice(1), `${key.slice(1)}+`]) expect(await failureOf(manager.openAccountPc(pcEntry(), bad))).toBe("window:invalid_body");
  expect(inside(manager).machines.get(opened.id)?.machine).toBe(opened);
});

it("ends a window open the window gave up on while its key was read, before any tunnel", async () => {
  const { manager } = makeManager({ relaySocket: closingRelay().socket });
  const { open } = standIns();
  const pc = pcEntry();
  const read = WindowRelayPcKey.open.bind(WindowRelayPcKey);
  const keyRead = spyOn(WindowRelayPcKey, "open").mockImplementation(async (offer: RelayOffer, key: string, direct: readonly string[]) => {
    // the open is under way (openingWindowPcs) only once its first await returned
    await Promise.resolve();
    manager.closeAccountPc(pc.server_id);
    return read(offer, key, direct);
  });
  ends.push(() => keyRead.mockRestore());
  expect(await failureOf(manager.openAccountPc(pc, await windowKey()))).toBe("window:machine_unavailable");
  expect(open).not.toHaveBeenCalled();
});

it("lets the window PCs of a window with no sign stream expire after their grace", async () => {
  const { manager } = makeManager({ relaySocket: closingRelay().socket });
  standIns();
  const timers: { run: () => void; ms: number }[] = [];
  const clock = spyOn(relayClock, "setTimeout").mockImplementation((run: () => void, ms: number) => { timers.push({ run, ms }); return () => {}; });
  ends.push(() => clock.mockRestore());
  const pc = pcEntry();
  const opened = await manager.openAccountPc(pc, await windowKey());
  expect(timers.map((timer) => timer.ms)).toEqual([WINDOW_PC_GRACE_MS]);
  timers[0]!.run();
  expect(inside(manager).machines.has(opened.id)).toBe(false);
});

it("a pressed open forgets that PC's refused routes even when it is refused itself; an automatic one keeps them", async () => {
  const { manager } = makeManager({ relaySocket: closingRelay().socket });
  const pc = pcEntry();
  const refusals = inside(manager).routeRefusals;
  refusals.set(pc.server_id, new RouteRefusals());
  expect(await failureOf(manager.openAccountPc(pc, "short"))).toBe("window:invalid_body");
  expect(refusals.has(pc.server_id)).toBe(true);
  expect(await failureOf(manager.openAccountPc(pc, "short", undefined, true))).toBe("window:invalid_body");
  expect(refusals.has(pc.server_id)).toBe(false);
});

it("opens a window PC with the first four direct hints the window names, of those only the ones this server dials", async () => {
  const relay = closingRelay();
  const { manager } = makeManager({ relaySocket: relay.socket });
  const asked: (readonly string[])[] = [];
  const open = spyOn(WindowRelayPcKey, "open").mockImplementation(async (_offer: RelayOffer, _key: string, direct: readonly string[]) => { asked.push(direct); throw new Error("stop here"); });
  ends.push(() => open.mockRestore());
  const direct = ["ws://192.168.0.10:7319", 42, "ws://169.254.169.254:7319", "ws://100.64.0.7:7319", "ws://10.0.0.9:7319", "ws://10.0.0.8:7319"];
  expect(await failureOf(manager.openAccountPc({ ...pcEntry(), direct }, await windowKey()))).toBe("window:invalid_body");
  expect(asked).toEqual([["ws://192.168.0.10:7319", "ws://100.64.0.7:7319"]]);
  expect(await failureOf(manager.openAccountPc({ ...pcEntry(), direct: "ws://192.168.0.10:7319" }, await windowKey()))).toBe("window:invalid_body");
  expect(asked[1]).toEqual([]);
  expect(relay.dialed).toEqual([]);
  expect(inside(manager).openingWindowPcs.size).toBe(0);
});

it("lets a refused saved pairing's own row fall back to a window open, and keeps no open in flight after it fails", async () => {
  const saved = pcEntry("Saved");
  const dir = stateDir();
  const savedId = savedPc(dir, saved.server_id);
  const relay = closingRelay();
  const { manager } = makeManager({ dir, relaySocket: relay.socket });
  inside(manager).machines.get(savedId)!.machine.pairing_refused = true;
  const refusals = new RouteRefusals();
  refusals.relay = new SecurityOfferChangedError("relay");
  inside(manager).routeRefusals.set(saved.server_id, refusals);
  // past the listing check: the tunnel itself is what refuses
  expect(await failureOf(manager.openAccountPc(saved, await windowKey(), savedId))).toBe("window:offer_changed");
  expect(inside(manager).openingWindowPcs.size).toBe(0);
  expect(inside(manager).machines.has(windowPcId(saved.server_id))).toBe(false);
  expect(relay.dialed).toEqual([]);
  // a refused row, but not the one the fallback names
  expect(await failureOf(manager.openAccountPc(saved, await windowKey(), randomUUID()))).toBe("window:already_listed");
});

it("closes only a PC the window opened, ends an open under way, and says so once", async () => {
  const gone: (string | undefined)[] = [];
  const { manager } = makeManager({ push: { gone: (_panes, _newer, id) => { gone.push(id); } } });
  const pc = pcEntry();
  let events = 0;
  manager.subscribe(() => { events++; });
  events = 0;
  manager.closeAccountPc(pc.server_id);
  expect(events).toBe(0);

  const abort = new AbortController();
  inside(manager).openingWindowPcs.set(pc.server_id, { abort, opened: new Promise<Machine>(() => {}) });
  manager.closeAccountPc(pc.server_id);
  expect([abort.signal.aborted, inside(manager).openingWindowPcs.has(pc.server_id), events]).toEqual([true, false, 0]);

  const runtime = inside(manager).runtime({ id: windowPcId(pc.server_id), name: "Desk", kind: "relay", relay: { server_id: pc.server_id, relay: pc.relay },
    enabled: true, state: "connected", error: null, snapshot: null });
  inside(manager).machines.set(runtime.machine.id, runtime);
  // the same id, not opened by the window: kept
  manager.closeAccountPc(pc.server_id);
  expect([inside(manager).machines.has(runtime.machine.id), events, gone]).toEqual([true, 0, []]);
  runtime.windowKey = {} as WindowRelayPcKey;
  manager.closeAccountPc(pc.server_id);
  expect([inside(manager).machines.has(runtime.machine.id), runtime.machine.enabled, events, gone]).toEqual([false, false, 1, [runtime.machine.id]]);
  manager.closeAccountPc(pc.server_id);
  expect(events).toBe(1);
});

it("checks at most 32 PCs a call, answers each in order, and names a retry only for those over the probe budget", async () => {
  const relay = closingRelay();
  const { manager } = makeManager({ now: () => 1_000_000, relaySocket: relay.socket });
  for (const pcs of [null, { length: 1 }, Array.from({ length: 33 }, () => pcEntry())]) expect(await failureOf(manager.checkAccountPcs(pcs))).toBe("account:invalid");
  expect(await failureOf(manager.checkAccountPcs([{ ...pcEntry(), relay: "https://relay.example" }]))).toBe("account:invalid");
  expect(relay.dialed).toEqual([]);
  const pcs = Array.from({ length: 32 }, () => pcEntry());
  const checked = await manager.checkAccountPcs(pcs);
  expect(checked.map((answer) => answer.server_id)).toEqual(pcs.map((pc) => pc.server_id));
  expect(checked.slice(0, ACCOUNT_PC_CHECKS_PER_WINDOW)).toEqual(pcs.slice(0, ACCOUNT_PC_CHECKS_PER_WINDOW).map((pc) => ({ server_id: pc.server_id, state: "unreachable" })));
  expect(checked.slice(ACCOUNT_PC_CHECKS_PER_WINDOW)).toEqual(pcs.slice(ACCOUNT_PC_CHECKS_PER_WINDOW).map((pc) => ({ server_id: pc.server_id, state: "unreachable", retry_after_ms: ACCOUNT_PC_CHECK_WINDOW_MS })));
  expect(relay.dialed).toHaveLength(ACCOUNT_PC_CHECKS_PER_WINDOW);
  await manager.stop();
  expect(await failureOf(manager.checkAccountPcs([]))).toBe("Server stopping");
});

it("keeps a failed check for ACCOUNT_PC_NEGATIVE_CACHE_MS for status checks, while an Add checks again at once", async () => {
  let now = 3_000_000;
  const relay = closingRelay();
  const { manager } = makeManager({ now: () => now, relaySocket: relay.socket });
  const pc = pcEntry();
  expect(await manager.checkAccountPcs([pc])).toEqual([{ server_id: pc.server_id, state: "unreachable" }]);
  expect(await manager.checkAccountPcs([pc])).toEqual([{ server_id: pc.server_id, state: "unreachable" }]);
  expect(relay.dialed).toHaveLength(1);
  const added = await manager.startAccountPc(pc).then(() => null, (error: unknown) => error as AccountPcError);
  expect([added?.failure, added?.message]).toEqual(["offline", "That PC could not be reached just now. Try again."]);
  expect(relay.dialed).toHaveLength(2);
  now += ACCOUNT_PC_NEGATIVE_CACHE_MS - 1;
  await manager.checkAccountPcs([pc]);
  expect(relay.dialed).toHaveLength(2);
  now += 1;
  await manager.checkAccountPcs([pc]);
  expect(relay.dialed).toHaveLength(3);
  // an Add that found nothing holds no key and hands out no ticket
  expect([inside(manager).accountPcs.size, inside(manager).accountPcTickets.size]).toEqual([0, 0]);
});

it("keeps no check that ends after the server began stopping", async () => {
  const relay = heldRelay();
  const { manager } = makeManager({ relaySocket: relay.socket });
  const checking = manager.checkAccountPcs([pcEntry()]);
  for (let turn = 0; turn < 20 && relay.held.length === 0; turn++) await Promise.resolve();
  expect(relay.dialed).toHaveLength(1);
  await manager.stop();
  relay.held.splice(0).forEach((close) => close());
  await checking;
  expect(inside(manager).accountPcCheckCache.size).toBe(0);
});

it(`keeps at most ${ACCOUNT_PC_CHECK_CACHE_MAX} checks, dropping the one remembered longest ago`, async () => {
  let now = 4_000_000;
  const relay = closingRelay();
  const { manager } = makeManager({ now: () => now, relaySocket: relay.socket });
  const pcs = Array.from({ length: ACCOUNT_PC_CHECK_CACHE_MAX + 1 }, () => pcEntry());
  const keyOf = (pc: ReturnType<typeof pcEntry>) => `${pc.server_id}\n${pc.server_public_key}\n${pc.relay}`;
  await manager.checkAccountPcs([pcs[0]!, pcs[1]!]);
  // an Add checks the first again: what it found is remembered as the newest
  await manager.startAccountPc(pcs[0]!).catch(() => {});
  const cache = inside(manager).accountPcCheckCache;
  expect([...cache.keys()]).toEqual([keyOf(pcs[1]!), keyOf(pcs[0]!)]);
  for (let at = 2; at < pcs.length; at += ACCOUNT_PC_CHECKS_PER_WINDOW) {
    now += ACCOUNT_PC_CHECK_WINDOW_MS;
    await manager.checkAccountPcs(pcs.slice(at, at + ACCOUNT_PC_CHECKS_PER_WINDOW));
  }
  expect(cache.size).toBe(ACCOUNT_PC_CHECK_CACHE_MAX);
  expect([cache.has(keyOf(pcs[1]!)), cache.has(keyOf(pcs[0]!)), cache.has(keyOf(pcs.at(-1)!))]).toEqual([false, true, true]);
});

it("refuses to start an Add of this PC, of a PC already listed, or of a bad entry, before it checks anything", async () => {
  const relay = closingRelay();
  const own = pcEntry("This PC");
  const saved = pcEntry("Saved");
  const dir = stateDir();
  savedPc(dir, saved.server_id);
  const { manager } = makeManager({ dir, relaySocket: relay.socket, serverId: () => own.server_id });
  expect(await failureOf(manager.startAccountPc(own))).toBe("account:self");
  expect(await failureOf(manager.startAccountPc(saved))).toBe("account:added");
  expect(await failureOf(manager.startAccountPc({ ...pcEntry(), server_id: "0".repeat(32) }))).toBe("account:invalid");
  expect(relay.dialed).toEqual([]);
  await manager.stop();
  expect(await failureOf(manager.startAccountPc(pcEntry()))).toBe("Server stopping");
});

it("starts no Add over the probe budget, and says when to try again", async () => {
  let now = 6_000_000;
  const relay = closingRelay();
  const { manager } = makeManager({ now: () => now, relaySocket: relay.socket });
  await manager.checkAccountPcs(Array.from({ length: ACCOUNT_PC_CHECKS_PER_WINDOW }, () => pcEntry()));
  now += 1_000;
  const refused = await manager.startAccountPc(pcEntry()).then(() => null, (error: unknown) => error as AccountPcError);
  expect([refused?.failure, refused?.retryAfterMs]).toEqual(["throttled", ACCOUNT_PC_CHECK_WINDOW_MS - 1_000]);
  expect(relay.dialed).toHaveLength(ACCOUNT_PC_CHECKS_PER_WINDOW);
  expect(inside(manager).accountPcs.size).toBe(0);
});

/** a key held for `pc` as startAccountPc leaves it, at `at`, and a ticket for it */
function hold(manager: MachineManager, pc: ReturnType<typeof pcEntry>, at: number, paired = false) {
  const held: HeldAccountPc = { offer: offerOf(pc, { name: pc.name }), key: { paired, list: async () => [{ public_spki: "held-key", label: "Ovis on this PC" }] } as unknown as RelayPcKey, id: randomUUID(), name: pc.name, at };
  const ticket = `ticket-${randomUUID()}`;
  inside(manager).accountPcs.set(pc.server_id, held);
  inside(manager).accountPcTickets.set(ticket, held);
  return { held, ticket };
}

const never = (): void => { throw new Error("nothing was shown to wait for"); };

it("pairs only by a held ticket of the key still held for that PC, not older than ACCOUNT_PC_MS, and spends the ticket", async () => {
  let now = 7_000_000;
  const relay = closingRelay();
  const { manager } = makeManager({ now: () => now, relaySocket: relay.socket });
  const signal = new AbortController().signal;
  for (const ticket of [undefined, 42, "unknown"]) expect(await failureOf(manager.pairAccountPc(ticket, never, signal))).toBe("account:gone");

  const old = hold(manager, pcEntry(), now - ACCOUNT_PC_MS - 1);
  expect(await failureOf(manager.pairAccountPc(old.ticket, never, signal))).toBe("account:gone");
  expect(inside(manager).accountPcTickets.has(old.ticket)).toBe(false);
  expect(inside(manager).accountPcs.get(old.held.offer.server_id)).toBe(old.held);

  const pc = pcEntry();
  const replaced = hold(manager, pc, now);
  hold(manager, pc, now);
  expect(await failureOf(manager.pairAccountPc(replaced.ticket, never, signal))).toBe("account:gone");

  // exactly ACCOUNT_PC_MS old: still good, so it goes on to this PC's own identity, which it lacks
  const edge = hold(manager, pcEntry(), now - ACCOUNT_PC_MS);
  expect(await failureOf(manager.pairAccountPc(edge.ticket, never, signal))).toBe("account:refused");
  expect(relay.dialed).toEqual([]);
  now += 1;
});

it("tells a second window a PC is being added while its comparison runs, and waits for one being cancelled", async () => {
  const relay = closingRelay();
  const { manager } = makeManager({ now: () => 8_000_000, relaySocket: relay.socket });
  const signal = new AbortController().signal;
  const busy = hold(manager, pcEntry(), 8_000_000);
  const running = { comparison: new AbortController(), done: new Promise<void>(() => {}) };
  busy.held.running = running;
  expect(await failureOf(manager.pairAccountPc(busy.ticket, never, signal))).toBe("account:busy");
  expect(inside(manager).accountPcTickets.has(busy.ticket)).toBe(false);
  expect(busy.held.running).toBe(running);

  // a cancelled comparison whose end leaves it running still: busy
  const stuck = hold(manager, pcEntry(), 8_000_000);
  const cancelled = new AbortController();
  cancelled.abort();
  stuck.held.running = { comparison: cancelled, done: Promise.resolve() };
  expect(await failureOf(manager.pairAccountPc(stuck.ticket, never, signal))).toBe("account:busy");

  // one that ends: this one goes on
  const after = hold(manager, pcEntry(), 8_000_000);
  after.held.running = { comparison: cancelled, done: Promise.resolve().then(() => { after.held.running = undefined; }) };
  expect(await failureOf(manager.pairAccountPc(after.ticket, never, signal))).toBe("account:refused");
  expect(relay.dialed).toEqual([]);
});

it("pairs no PC already listed, and keeps the ticket of a server that is stopping", async () => {
  const saved = pcEntry("Saved");
  const dir = stateDir();
  savedPc(dir, saved.server_id);
  const relay = closingRelay();
  const { manager } = makeManager({ dir, now: () => 1_000, relaySocket: relay.socket });
  const signal = new AbortController().signal;
  const listed = hold(manager, saved, 1_000);
  expect(await failureOf(manager.pairAccountPc(listed.ticket, never, signal))).toBe("account:added");
  expect(inside(manager).accountPcTickets.has(listed.ticket)).toBe(false);
  const kept = hold(manager, pcEntry(), 1_000);
  await manager.stop();
  expect(await failureOf(manager.pairAccountPc(kept.ticket, never, signal))).toBe("Server stopping");
  expect(inside(manager).accountPcTickets.has(kept.ticket)).toBe(true);
  expect(relay.dialed).toEqual([]);
});

it("a comparison that fails removes the key file, keeps the key for the next Add unless that PC admitted it, and ends its run", async () => {
  const relay = closingRelay();
  const { manager, dir } = makeManager({ now: () => 2_000, relaySocket: relay.socket });
  const signal = new AbortController().signal;
  for (const paired of [false, true]) {
    const pc = pcEntry();
    const { held, ticket } = hold(manager, pc, 2_000, paired);
    mkdirSync(join(dir, "relay-pcs"), { recursive: true });
    writeFileSync(join(dir, "relay-pcs", `${held.id}.json`), "{}");
    const failed = await manager.pairAccountPc(ticket, never, signal).then(() => null, (error: unknown) => error as AccountPcError);
    // this PC has no server identity to prove: refused before anything is sent
    expect([failed?.failure, (failed?.cause as Error | undefined)?.message]).toEqual(["refused", "This PC has no server identity"]);
    expect(relayKeys(dir)).toEqual([]);
    expect(held.running).toBeUndefined();
    expect(inside(manager).accountPcs.get(pc.server_id)).toBe(paired ? undefined : held);
    expect(manager.list().some((machine) => machine.kind === "relay")).toBe(false);
  }
  // a window that already gave up: cancelled, whatever else went wrong
  const gaveUp = new AbortController();
  gaveUp.abort();
  const { ticket } = hold(manager, pcEntry(), 2_000);
  expect(await failureOf(manager.pairAccountPc(ticket, never, gaveUp.signal))).toBe("account:cancelled");
  expect(relay.dialed).toEqual([]);
});

it("writes a key it made for an Add only while that PC's comparison runs or once that PC is added, and never once stopping", async () => {
  // RelayPcKey.create's wanted(), asked at each write: read live, never captured
  const relay = closingRelay();
  const { manager, dir } = makeManager({ now: () => 3_000, relaySocket: relay.socket });
  const vouched = spyOn(relayPcs, "vouchedSupport").mockResolvedValue("ready");
  ends.push(() => vouched.mockRestore());
  const made: { path: string; wanted: () => boolean }[] = [];
  const create = spyOn(RelayPcKey, "create").mockImplementation(async (path: string, _offer: RelayOffer, wanted: () => boolean) => {
    made.push({ path, wanted });
    return { list: async () => [{ public_spki: "spki-of-the-key", label: "Ovis on this PC" }] } as unknown as RelayPcKey;
  });
  ends.push(() => create.mockRestore());
  const pc = pcEntry();
  const started = await manager.startAccountPc(pc);
  expect(started).toEqual({ ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), key: "spki-of-the-key", label: "Ovis on this PC" });
  const held = inside(manager).accountPcs.get(pc.server_id)!;
  expect(made).toEqual([{ path: join(dir, "relay-pcs", `${held.id}.json`), wanted: expect.any(Function) }]);
  const { wanted } = made[0]!;
  expect(wanted()).toBe(false);

  // a second Add of that PC asks with the same key, under a ticket of its own
  const again = await manager.startAccountPc(pc);
  expect([again.ticket === started.ticket, made.length, inside(manager).accountPcTickets.get(again.ticket)]).toEqual([false, 1, held]);

  // while its comparison runs
  let during: boolean | undefined;
  const reader = spyOn(identities, "savedIdentityReader").mockImplementation(() => () => { during = wanted(); return undefined; });
  ends.push(() => reader.mockRestore());
  expect(await failureOf(manager.pairAccountPc(started.ticket, never, new AbortController().signal))).toBe("account:refused");
  expect([during, wanted()]).toEqual([true, false]);

  // once a PC of that id is listed here
  const runtime = inside(manager).runtime({ id: held.id, name: "Desk", kind: "relay", relay: { server_id: pc.server_id, relay: pc.relay }, enabled: false, state: "disconnected", error: null, snapshot: null });
  inside(manager).machines.set(held.id, runtime);
  expect(wanted()).toBe(true);
  await manager.stop();
  expect(wanted()).toBe(false);
  expect(relay.dialed).toEqual([]);
});

/** a tunnel that opened (its endpoint refuses at once, so the PC's first read fails) and counts its closes */
function fakeTunnel() {
  const tunnel = { closed: 0, endpoint: { url: "http://127.0.0.1:1", token: "t" }, route: "relay", directVia: undefined, role: "drive", security: undefined, carrier: "c1",
    noticeSeen: async () => false, close() { tunnel.closed++; } };
  return tunnel;
}

/** RelayPcKey.create and openRelayPcTunnel stood in for: each key "written" at its path as an admitted key is */
function standIns(options: { beforeTunnel?: () => void | Promise<void>; tunnel?: () => Promise<RelayPcTunnel> } = {}) {
  const made: { path: string; wanted: () => boolean }[] = [];
  const tunnels: ReturnType<typeof fakeTunnel>[] = [];
  const create = spyOn(RelayPcKey, "create").mockImplementation(async (path: string, _offer: RelayOffer, wanted: () => boolean) => {
    made.push({ path, wanted });
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{}");
    return { list: async () => [{ public_spki: "spki", label: "Ovis on this PC" }] } as unknown as RelayPcKey;
  });
  const open = spyOn(relayPcs, "openRelayPcTunnel").mockImplementation(async () => {
    await options.beforeTunnel?.();
    if (options.tunnel) return options.tunnel();
    const tunnel = fakeTunnel();
    tunnels.push(tunnel);
    return tunnel as unknown as RelayPcTunnel;
  });
  ends.push(() => { create.mockRestore(); open.mockRestore(); });
  return { made, tunnels, open };
}

const linkOf = (pc: ReturnType<typeof pcEntry>) => encodeOffer(offerOf(pc, { code: "123456", name: pc.name }), "https://app.example");

it("adds a relay PC only once its registration is on disk, and announces it after that write", async () => {
  const { manager, dir } = makeManager({ relaySocket: closingRelay().socket });
  const { made, tunnels } = standIns();
  const pc = pcEntry();
  const seen: boolean[] = [];
  manager.subscribe((event) => {
    if (event.type !== "machines" || !event.machines.some((machine) => machine.relay?.server_id === pc.server_id)) return;
    seen.push(existsSync(join(dir, "relay-pcs.json")) && Bun.file(join(dir, "relay-pcs.json")).size > 2);
  });
  const machine = await manager.addRelay(linkOf(pc), " Lab ");
  expect(machine).toMatchObject({ kind: "relay", name: "Lab", relay: { server_id: pc.server_id, relay: pc.relay } });
  expect(seen[0]).toBe(true);
  expect(made).toHaveLength(1);
  expect(made[0]!.path).toBe(join(dir, "relay-pcs", `${machine.id}.json`));
  expect(relayKeys(dir)).toEqual([`${machine.id}.json`]);
  expect(tunnels).toHaveLength(1);
  // its key is written while this server runs, and not once it stops
  expect(made[0]!.wanted()).toBe(true);
  await manager.stop();
  expect(made[0]!.wanted()).toBe(false);
});

it("keeps no key or tunnel of a relay PC whose tunnel failed, or that was listed or the server stopped while it opened", async () => {
  const { manager, dir } = makeManager({ relaySocket: closingRelay().socket });
  const pc = pcEntry();
  let step: "fail" | "listed" | "stop" = "fail";
  const { tunnels } = standIns({ beforeTunnel: () => {
    if (step === "fail") throw new Error("relay away");
    if (step === "listed") {
      const runtime = inside(manager).runtime({ id: randomUUID(), name: "Other", kind: "relay", relay: { server_id: pc.server_id, relay: pc.relay }, enabled: false, state: "disconnected", error: null, snapshot: null });
      inside(manager).machines.set(runtime.machine.id, runtime);
    } else void manager.stop();
  } });
  expect(await failureOf(manager.addRelay(linkOf(pc)))).toBe("That PC could not be reached through the relay: relay away");
  expect(relayKeys(dir)).toEqual([]);
  step = "listed";
  expect(await failureOf(manager.addRelay(linkOf(pc)))).toBe("That PC is already added.");
  expect([relayKeys(dir), tunnels.map((tunnel) => tunnel.closed)]).toEqual([[], [1]]);
  inside(manager).machines.clear();
  step = "stop";
  expect(await failureOf(manager.addRelay(linkOf(pc)))).toBe("Server stopping");
  expect([relayKeys(dir), tunnels.map((tunnel) => tunnel.closed)]).toEqual([[], [1, 1]]);
  expect(existsSync(join(dir, "relay-pcs.json"))).toBe(false);
});

it("leaves no PC, key or open tunnel behind when a relay PC's registration cannot be saved", async () => {
  const { manager, dir } = makeManager({ relaySocket: closingRelay().socket });
  const { tunnels } = standIns();
  // the relay PC's own file, so the write that fails is relay-pcs.json and not machines.json, which is written first
  mkdirSync(join(dir, "relay-pcs.json"));
  const pc = pcEntry();
  let events = 0;
  manager.subscribe((event) => { if (event.type === "machines" && event.machines.some((machine) => machine.kind === "relay")) events++; });
  expect(await failureOf(manager.addRelay(linkOf(pc)))).toStartWith("This PC could not be saved (");
  expect(manager.list().some((machine) => machine.kind === "relay")).toBe(false);
  expect(inside(manager).machines.size).toBe(0);
  expect([relayKeys(dir), tunnels.map((tunnel) => tunnel.closed), events]).toEqual([[], [1], 0]);
});

it("opens a window PC once, in memory only, shares an open under way and reuses an open one", async () => {
  const { manager, dir } = makeManager({ relaySocket: closingRelay().socket });
  const { open, tunnels } = standIns();
  const pc = pcEntry();
  const key = await windowKey();
  const [one, two] = await Promise.all([manager.openAccountPc(pc, key), manager.openAccountPc(pc, key)]);
  expect(one).toBe(two);
  expect(one).toMatchObject({ id: windowPcId(pc.server_id), kind: "relay", view_only: true, own_window_drives: true, relay: { server_id: pc.server_id } });
  expect(open).toHaveBeenCalledTimes(1);
  expect(await manager.openAccountPc(pc, key)).toBe(one);
  expect(open).toHaveBeenCalledTimes(1);
  expect(existsSync(join(dir, "relay-pcs.json"))).toBe(false);
  // another sign-in key closes what the previous one opened
  const other = pcEntry();
  await manager.openAccountPc(other, await windowKey());
  expect([inside(manager).machines.has(windowPcId(pc.server_id)), tunnels[0]!.closed]).toEqual([false, 1]);
});

it("refuses a window open the window gave up on, or that a saved PC or a stop overtook while it opened", async () => {
  const { manager } = makeManager({ relaySocket: closingRelay().socket });
  const pc = pcEntry();
  const key = await windowKey();
  let step: "close" | "listed" | "stop" = "close";
  const { tunnels } = standIns({ beforeTunnel: () => {
    if (step === "close") manager.closeAccountPc(pc.server_id);
    else if (step === "listed") {
      const runtime = inside(manager).runtime({ id: randomUUID(), name: "Saved", kind: "relay", relay: { server_id: pc.server_id, relay: pc.relay }, enabled: false, state: "disconnected", error: null, snapshot: null });
      inside(manager).machines.set(runtime.machine.id, runtime);
    } else void manager.stop();
  } });
  expect(await failureOf(manager.openAccountPc(pc, key))).toBe("window:machine_unavailable");
  expect(tunnels.map((tunnel) => tunnel.closed)).toEqual([1]);
  step = "listed";
  expect(await failureOf(manager.openAccountPc(pc, key))).toBe("window:already_listed");
  expect(tunnels.map((tunnel) => tunnel.closed)).toEqual([1, 1]);
  inside(manager).machines.clear();
  step = "stop";
  expect(await failureOf(manager.openAccountPc(pc, key))).toBe("window:machine_unavailable");
  expect(tunnels.map((tunnel) => tunnel.closed)).toEqual([1, 1, 1]);
  expect(inside(manager).machines.has(windowPcId(pc.server_id))).toBe(false);
});

it("lists a window PC whose window did not sign in time, unconnected, except for a saved pairing's fallback", async () => {
  const saved = pcEntry("Saved");
  const dir = stateDir();
  const savedId = savedPc(dir, saved.server_id);
  const { manager } = makeManager({ dir, relaySocket: closingRelay().socket });
  standIns({ tunnel: () => Promise.reject(new WindowSignatureTimeout()) });
  const pc = pcEntry();
  const machine = await manager.openAccountPc(pc, await windowKey());
  expect(machine).toMatchObject({ id: windowPcId(pc.server_id), own_window_drives: true });
  expect(machine.state).not.toBe("connected");
  expect(inside(manager).machines.has(machine.id)).toBe(true);
  inside(manager).machines.get(savedId)!.machine.pairing_refused = true;
  expect(await failureOf(manager.openAccountPc(saved, await windowKey(), savedId))).toBe("window:machine_unavailable");
  expect(inside(manager).machines.has(windowPcId(saved.server_id))).toBe(false);
});

it("drops a saved pairing's fallback window PC again when it does not connect", async () => {
  const saved = pcEntry("Saved");
  const dir = stateDir();
  const savedId = savedPc(dir, saved.server_id);
  const { manager } = makeManager({ dir, relaySocket: closingRelay().socket });
  const { tunnels } = standIns();
  inside(manager).machines.get(savedId)!.machine.pairing_refused = true;
  expect(await failureOf(manager.openAccountPc(saved, await windowKey(), savedId))).toBe("window:machine_unavailable");
  expect([inside(manager).machines.has(windowPcId(saved.server_id)), tunnels[0]!.closed]).toEqual([false, 1]);
});

it("makes no key for an Add once the server began stopping during its check", async () => {
  const { manager } = makeManager({ relaySocket: closingRelay().socket });
  const vouched = spyOn(relayPcs, "vouchedSupport").mockImplementation(async () => { void manager.stop(); return "ready"; });
  ends.push(() => vouched.mockRestore());
  const { made } = standIns();
  expect(await failureOf(manager.startAccountPc(pcEntry()))).toBe("Server stopping");
  expect(made).toEqual([]);
});

it("adds a PC whose comparison its member allowed, and lets go of the key held for it", async () => {
  const { manager, dir } = makeManager({ now: () => 4_000, relaySocket: closingRelay().socket });
  const reader = spyOn(identities, "savedIdentityReader").mockImplementation(() => () => ({}) as RelayIdentity);
  ends.push(() => reader.mockRestore());
  const { open } = standIns();
  const pc = pcEntry();
  const { held, ticket } = hold(manager, pc, 4_000);
  const machine = await manager.pairAccountPc(ticket, never, new AbortController().signal);
  expect(machine).toMatchObject({ id: held.id, kind: "relay", name: pc.name, relay: { server_id: pc.server_id } });
  expect(open).toHaveBeenCalledTimes(1);
  expect(inside(manager).accountPcs.has(pc.server_id)).toBe(false);
  expect(held.running).toBeUndefined();
  expect(Bun.file(join(dir, "relay-pcs.json")).size).toBeGreaterThan(2);
});

/** a job an SSH add reached, as setup leaves it: its PC's runtime, connection and the forward to that PC's own Ovis */
function reachedJob(manager: MachineManager, take: () => Promise<unknown>) {
  const target = pcEntry();
  const ssh = { live: true, connected() { return ssh.live; }, close() {} };
  // open as AccountAddChannel reads it: closed once closed, or once the SSH connection it runs over ends
  let isOpen = true;
  const channel = {
    closed: 0, take, inspect: async () => null as unknown,
    get open() { return isOpen && ssh.connected(); },
    set open(value: boolean) { isOpen = value; },
    close: async () => { channel.closed++; isOpen = false; },
  };
  const runtime = inside(manager).runtime({ id: randomUUID(), name: "Box", kind: "ssh", enabled: false, state: "connected", error: null, snapshot: null });
  runtime.ssh = ssh as unknown as SshConnection;
  inside(manager).machines.set(runtime.machine.id, runtime);
  const job = { public: { machine_id: runtime.machine.id, phase: "connected" },
    accountAdd: { remoteSocket: "/run/ovis/recovery.sock", reached: { channel, ssh, generation: runtime.generation, serverId: target.server_id } } } as unknown as JobState;
  const id = randomUUID();
  inside(manager).jobs.set(id, job);
  // a job only as far as the take reads it: gone before the manager stops, so stop() cancels no half a job
  ends.push(() => inside(manager).jobs.delete(id));
  return { id, job, runtime, ssh, channel, target };
}

const wordOf = (pc: ReturnType<typeof pcEntry>, account: string | null) => ({ server_id: pc.server_id, public_key: pc.server_public_key, relay: pc.relay, label: "Box", account });
const codeOf = (promise: Promise<unknown>): Promise<string> => promise.then(() => "no failure", (error: unknown) => (error as { code?: string }).code ?? String(error));

it("takes an account add only on the job's own connection, at the generation it reached, while it is connected", async () => {
  const { manager } = makeManager();
  const answer = { account: "acct_1", relay: { phase: "online", blocked: null } };
  const job = reachedJob(manager, async () => answer);
  expect(await manager.accountTake(job.id, job.target.server_id, "acct_1")).toEqual({ account: "acct_1", relay: { phase: "online", blocked: null } });
  for (const change of ["phase", "generation", "ssh", "channel"] as const) {
    const other = reachedJob(manager, async () => answer);
    if (change === "phase") (other.job.public as { phase: string }).phase = "verifying";
    if (change === "generation") other.runtime.generation++;
    if (change === "ssh") other.runtime.ssh = { connected: () => true, close() {} } as unknown as SshConnection;
    if (change === "channel") other.channel.open = false;
    expect([change, await codeOf(manager.accountTake(other.id, other.target.server_id, "acct_1"))]).toEqual([change, change === "phase" ? "job_not_found" : "disconnected"]);
    expect([change, other.channel.closed]).toEqual([change, change === "phase" ? 0 : 1]);
  }
  expect(await codeOf(manager.accountTake("unknown", job.target.server_id, "acct_1"))).toBe("job_not_found");
});

it("says what a take's answer says: its error and code, another account, or a relay word it cannot use", async () => {
  const { manager } = makeManager();
  for (const [answer, expected] of [
    [{ error: "No admission", code: "no_admission" }, "no_admission"],
    [{ error: "Refused" }, "refused"],
    [{ account: "acct_2" }, "account_mismatch"],
    [null, "account_mismatch"],
  ] as const) {
    const job = reachedJob(manager, async () => answer);
    expect([answer, await codeOf(manager.accountTake(job.id, job.target.server_id, "acct_1"))]).toEqual([answer, expected]);
  }
  const odd = reachedJob(manager, async () => ({ account: "acct_1", relay: { phase: "sideways" } }));
  expect(await manager.accountTake(odd.id, odd.target.server_id, "acct_1")).toEqual({ account: "acct_1", relay: null });
});

it("asks a PC whose take got no answer once more, on its own forward, and believes only its word for the PC the add reached", async () => {
  const { manager } = makeManager();
  let word: unknown = null;
  const asked: ReturnType<typeof reachedJob>["channel"][] = [];
  const open = spyOn(AccountAddChannel, "open").mockImplementation(async () => {
    const channel = { open: true, closed: 0, take: async () => null, inspect: async () => word, close: async () => { channel.closed++; } };
    asked.push(channel);
    return channel as unknown as AccountAddChannel;
  });
  ends.push(() => open.mockRestore());
  const lost = async () => { throw new Error("forward dropped"); };
  for (const [said, expected] of [["acct_1", "unanswered"], ["acct_2", "refused"], [null, "refused"], ["other PC", "take_unanswered"], ["unreadable", "take_unanswered"]] as const) {
    const job = reachedJob(manager, lost);
    word = said === "other PC" ? wordOf(pcEntry(), "acct_1") : said === "unreadable" ? { nonsense: true } : wordOf(job.target, said);
    const result = await manager.accountTake(job.id, job.target.server_id, "acct_1").then((taken) => taken.unanswered ? "unanswered" : "taken", (error: unknown) => (error as { code: string }).code);
    expect([said, result, asked.at(-1)?.closed]).toEqual([said, expected, 1]);
  }
  // a connection that ended before the take sends no take
  const ended = reachedJob(manager, async () => { throw new Error("no take is sent"); });
  ended.ssh.live = false;
  word = wordOf(ended.target, "acct_1");
  const before = asked.length;
  expect(await codeOf(manager.accountTake(ended.id, ended.target.server_id, "acct_1"))).toBe("disconnected");
  // a connection that ends while the take waits is not asked again
  const gone: ReturnType<typeof reachedJob> = reachedJob(manager, async () => { gone.ssh.live = false; throw new Error("connection dropped"); });
  word = wordOf(gone.target, "acct_1");
  expect(await codeOf(manager.accountTake(gone.id, gone.target.server_id, "acct_1"))).toBe("take_unanswered");
  expect(asked).toHaveLength(before);
});

it("reads an account add's target only from an Ovis that names its socket, and keeps the connection and generation it read it on", async () => {
  const { manager } = makeManager();
  let word: unknown = null;
  const channel = { open: true, inspect: async () => word, close: async () => {} };
  const open = spyOn(AccountAddChannel, "open").mockImplementation(async () => channel as unknown as AccountAddChannel);
  ends.push(() => open.mockRestore());
  const ssh = {} as SshConnection;
  const jobWith = (remoteSocket?: string) => ({ accountAdd: { ...(remoteSocket ? { remoteSocket } : {}) } }) as unknown as JobState;
  const message = (promise: Promise<unknown>) => promise.then(() => "no failure", (error: unknown) => (error as Error).message);
  expect(await message(inside(manager).inspectForAccount(jobWith(), ssh, 3))).toBe("That PC's Ovis is too old to be added over SSH. Update it there, then try again.");
  expect(open).not.toHaveBeenCalled();
  word = { error: "Recovery is off on that PC" };
  expect(await message(inside(manager).inspectForAccount(jobWith("/r.sock"), ssh, 3))).toBe("Recovery is off on that PC");
  word = { server_id: "nope" };
  expect(await message(inside(manager).inspectForAccount(jobWith("/r.sock"), ssh, 3))).toContain("answered with something this app cannot use");
  const pc = pcEntry();
  word = wordOf(pc, null);
  const job = jobWith("/r.sock");
  expect(await inside(manager).inspectForAccount(job, ssh, 3)).toEqual(wordOf(pc, null));
  const forward = channel as unknown as AccountAddChannel;
  expect(job.accountAdd).toEqual({ remoteSocket: "/r.sock", channel: forward, reached: { channel: forward, ssh, generation: 3, serverId: pc.server_id } });
});

it("makes a new key for a PC whose held key is older than ACCOUNT_PC_MS and not in a comparison, and drops that key's tickets", async () => {
  let now = 50_000_000;
  const { manager } = makeManager({ now: () => now, relaySocket: closingRelay().socket });
  const vouched = spyOn(relayPcs, "vouchedSupport").mockResolvedValue("ready");
  ends.push(() => vouched.mockRestore());
  let made = 0;
  const create = spyOn(RelayPcKey, "create").mockImplementation(async () => {
    made++;
    return { list: async () => [{ public_spki: `key-${made}`, label: "Ovis on this PC" }] } as unknown as RelayPcKey;
  });
  ends.push(() => create.mockRestore());
  const pc = pcEntry();
  const running = pcEntry();
  const old = hold(manager, pc, now - ACCOUNT_PC_MS);
  const busy = hold(manager, running, now - ACCOUNT_PC_MS - 1);
  busy.held.running = { comparison: new AbortController(), done: new Promise<void>(() => {}) };
  // exactly ACCOUNT_PC_MS old: still the key it asks with
  expect((await manager.startAccountPc(pc)).key).toBe("held-key");
  expect([made, inside(manager).accountPcs.get(pc.server_id)]).toEqual([0, old.held]);
  now += 1;
  const fresh = await manager.startAccountPc(pc);
  expect([made, fresh.key, inside(manager).accountPcs.get(pc.server_id) === old.held, inside(manager).accountPcTickets.has(old.ticket)]).toEqual([1, "key-1", false, false]);
  // a key whose comparison runs stays, however old
  expect(inside(manager).accountPcs.get(running.server_id)).toBe(busy.held);
  expect(inside(manager).accountPcTickets.has(busy.ticket)).toBe(true);
});
