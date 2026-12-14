import { afterEach, describe, expect, it, jest, setSystemTime, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { fromBase64Url, toBase64Url } from "../../../packages/crypto/relay-pair-sas.ts";
import { deriveServerId } from "../../../packages/crypto/relay-server-proof.ts";
import { signSuiteRecord, verifySuiteRecord } from "../../../packages/crypto/suite-record.ts";
import type { SuiteRecord } from "../../../packages/crypto/suite-record.ts";
import { ADMISSION_MS, OFFER_CHANGED_CLOSE, openRelayChannel, RelayAdmissionTimeoutError, SecurityOfferChangedError } from "../../../packages/mux/relay-channel.ts";
import type { RelaySocket } from "../../../packages/mux/relay-channel.ts";
import type { RelayDevice, RelayDeviceStore } from "../../../packages/mux/relay-device.ts";
import {
  exportPublicKey, generateKeyPair, helloDigest, openClientSecureChannel, openDaemonSecureChannel, PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE,
} from "../../../packages/mux/relay-e2ee.ts";
import type { Transport, TransportMessage } from "../../../packages/mux/relay-e2ee.ts";
import { ACCOUNT_FEATURE, E2EE_REKEY, E2EE_SUITE, FrameType, MuxProtocolError, PAIR_INTENT_PC, PAIR_SAS_FEATURE } from "../../../packages/mux/relay-mux.ts";
import type { MuxFrame } from "../../../packages/mux/relay-mux.ts";
import type { RelayOffer } from "../../../packages/mux/relay-offer.ts";
import { DirectCarrier } from "./direct.ts";
import { RelayPcKey } from "../services/machines/relay-pc.ts";
import { loadRelayIdentity } from "./identity.ts";
import { RelaySession } from "./session.ts";
import { signedSuiteRecord } from "./suites.ts";
import { memoryDeviceStore, relayCarrier, relayPc } from "../../../packages/mux/relay-carrier.test-helpers.ts";
import { RELAY_COMPAT_TAGS, tagTree } from "../../../scripts/tag-tree.ts";
import { bounded, deferred, relayConnection, relayDevice, relayFixture, signedBy, TAPPED_RECORD_SEQ, tappedConnection } from "./test-helpers.ts";
import type { TappedPc } from "./test-helpers.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const connect = (options: Parameters<typeof tappedConnection>[1] = {}) => tappedConnection(cleanup, options);

/** Holds this process's wall clock at `at` (ms) until the test ends: admission stamps read it. */
function stillClock(at: number): void {
  setSystemTime(new Date(at));
  cleanup.push(() => setSystemTime());
}

function warnings(): () => string[] {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  cleanup.push(() => warn.mockRestore());
  return () => warn.mock.calls.map((call) => String(call[0]));
}

/** A history's value without the ids of observations it applied (bookkeeping, not what the tests compare). */
const withoutIds = (suite: RelayDevice["suite"]): RelayDevice["suite"] => {
  if (!suite) return suite;
  const { applied: _applied, ...rest } = suite;
  return rest;
};

const digestOf = (text: string | undefined): string => toBase64Url(sha256(utf8ToBytes(text ?? "")));

/** The final WELCOME as a PC from before the strip check sends it: no feature, no digest, no record. */
const asOlderPc = ({ hello_sha256: _, suite_record: __, ...welcome }: Record<string, unknown>): Record<string, unknown> =>
  ({ ...welcome, features: (welcome.features as string[]).filter((name) => name !== E2EE_SUITE) });

/** One store's history by key, its writes applied in one step, with a gate that holds the next write until it is let go. */
function keyedStore(values = new Map<string, NonNullable<RelayDevice["suite"]>>()) {
  let applied = 0;
  let attempts = 0;
  const tried = new Map<number, () => void>();
  const waiting = new Map<number, () => void>();
  let gate: Promise<unknown> | undefined;
  let failing = false;
  const suites: NonNullable<RelayDeviceStore["suites"]> = {
    update: (serverId, serverPublicKey, change) => {
      const key = `${serverId} ${serverPublicKey}`;
      const held = gate;
      gate = undefined;
      attempts += 1;
      tried.get(attempts)?.();
      if (failing) { failing = false; return Promise.reject(new Error("the store refused this write")); }
      return Promise.resolve(held).then(() => {
        const next = change(values.get(key));
        if (next) values.set(key, next);
        applied += 1;
        waiting.get(applied)?.();
      });
    },
  };
  return { suites, values, hold(until: Promise<unknown>) { gate = until; }, failNext() { failing = true; },
    /** settles once `count` writes were tried, applied or not */
    attempted(count: number): Promise<void> {
      if (attempts >= count) return Promise.resolve();
      return new Promise<void>((resolve) => tried.set(count, resolve));
    },
    /** settles once `count` writes were applied */
    written(count: number): Promise<void> {
      if (applied >= count) return Promise.resolve();
      return new Promise<void>((resolve) => waiting.set(count, resolve));
    } };
}

describe("E-03 strip check and suite record, real host session and real phone channel", () => {
  it("states the digest of the hello the relay carried, and the phone stores the record over [1] with best 1", async () => {
    const log = warnings();
    const link = await connect();
    const channel = await link.opened();
    expect(channel.server.features).toContain(E2EE_SUITE);
    expect(helloDigest(link.daemon)).toBe(digestOf(link.tap.hello));
    expect(channel.security).toEqual({ suite: 1 });
    expect(link.saved?.suite?.best).toBe(1);
    expect(link.saved?.suite?.record).toEqual(signedBy(link.pc.keys, [1], TAPPED_RECORD_SEQ));
    expect(log()).toEqual([]);
  });

  // (d): the last three leave the JSON equal and change only its bytes
  it.each([
    ["changes key", (text: string) => JSON.stringify({ ...JSON.parse(text), key: exportPublicKey(generateKeyPair().publicKey) })],
    ["reorders two fields", (text: string) => { const { type, key, ...rest } = JSON.parse(text); return JSON.stringify({ key, type, ...rest }); }],
    ["appends a space", (text: string) => `${text} `],
    ["writes one letter of a field name as an escape", (text: string) => text.replace('"type"', '"t\\u0079pe"')],
  ])("refuses a hello the relay %s: SecurityOfferChangedError, a 4012 close, no stream and no store write", async (_, edit) => {
    const link = await connect({ editHello: edit });
    const refusal = await bounded(link.opening.then(() => undefined, (error: unknown) => error), 10_000, "the refused open");
    expect(refusal).toBeInstanceOf(SecurityOfferChangedError);
    expect(await bounded(link.tap.closed, 10_000, "the carrier's close")).toEqual({ by: "phone", code: 4012 });
    // the PC answered the hello it got: the refusal is the phone's, on the PC's own word
    expect(helloDigest(link.daemon)).toBe(digestOf(link.tap.hello));
    expect(link.read.every((type) => type === FrameType.HELLO || type === FrameType.AUTH)).toBe(true);
    expect(link.writes).toBe(0);
  });

  // (i)
  it.each([
    ["a flipped signature bit", (pc: TappedPc) => { const record = signedBy(pc.keys, [1], TAPPED_RECORD_SEQ + 1); const sig = fromBase64Url(record.sig); sig[0]! ^= 1; return { ...record, sig: toBase64Url(sig) }; }, false, "did not verify"],
    ["another key than the stored one", (pc: TappedPc) => signSuiteRecord(generateKeyPair().secretKey, pc.serverId, [1], TAPPED_RECORD_SEQ + 1), true, "other_key"],
    ["the stored seq with other suites", (pc: TappedPc) => signedBy(pc.keys, [2, 1], TAPPED_RECORD_SEQ), true, "same_seq_other_suites"],
    ["a lower seq", (pc: TappedPc) => signedBy(pc.keys, [1], TAPPED_RECORD_SEQ - 1), true, "lower_seq"],
  ] as const)("connects on a record with %s: stored or not, logged, never refused", async (_, record, stored, logged) => {
    const log = warnings();
    let sent: unknown;
    let before: SuiteRecord | undefined;
    const link = await connect({
      record: (pc) => (sent = record(pc)),
      suite: (pc) => ({ best: 1, record: before = signedBy(pc.keys, [1], TAPPED_RECORD_SEQ) }),
    });
    const channel = await link.opened();
    expect(channel.security).toEqual({ suite: 1 });
    expect(link.tap.ended).toBeUndefined();
    expect(withoutIds(link.saved?.suite)).toEqual({ best: 1, record: (stored ? sent : before) as SuiteRecord });
    expect(log().filter((line) => line.includes(logged))).toHaveLength(1);
  });

  // (j)
  it("stores no record keyed by a small-order point with an all-zero signature, and connects", async () => {
    const log = warnings();
    const link = await connect({ record: (pc) => ({ v: 1, server_id: pc.serverId, suites: [1], seq: TAPPED_RECORD_SEQ,
      key: toBase64Url(Uint8Array.from([1, ...new Uint8Array(31)])), sig: toBase64Url(new Uint8Array(64)) }) });
    const channel = await link.opened();
    expect(channel.security).toEqual({ suite: 1 });
    expect(withoutIds(link.saved?.suite)).toEqual({ best: 1 });
    expect(log().filter((line) => line.includes("did not verify"))).toHaveLength(1);
  });

  // (k): each value differs from the phone's digest, and the shape is judged before the comparison
  it.each([
    ["no hello_sha256", (welcome: Record<string, unknown>) => { const { hello_sha256: _, ...rest } = welcome; return rest; }],
    ["a hello_sha256 of 42 characters", (welcome: Record<string, unknown>) => ({ ...welcome, hello_sha256: String(welcome.hello_sha256).slice(0, 42) })],
    ["a hello_sha256 of 43 characters that does not encode back to itself", (welcome: Record<string, unknown>) => {
      const digest = String(welcome.hello_sha256);
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      return { ...welcome, hello_sha256: digest.slice(0, 42) + alphabet[alphabet.indexOf(digest.at(-1)!) + 1] };
    }],
  ])("fails the open as a protocol error when a PC selects the check with %s: not a changed offer, no 4012", async (_, rewrite) => {
    const link = await connect({ editWelcome: rewrite });
    const refusal = await bounded(link.opening.then(() => undefined, (error: unknown) => error), 10_000, "the refused open");
    expect(refusal).toBeInstanceOf(MuxProtocolError);
    expect(refusal).not.toBeInstanceOf(SecurityOfferChangedError);
    expect((refusal as MuxProtocolError).code).toBe("protocol_error");
    const close = await bounded(link.tap.closed, 10_000, "the carrier's close");
    expect(close.by).toBe("phone");
    expect(close.code).not.toBe(4012);
    expect(link.writes).toBe(0);
  });

  it("reads a WELCOME without the check as an older PC: connects on suite 1, names it with a stored best of 2, and keeps best and record", async () => {
    const log = warnings();
    let before: SuiteRecord | undefined;
    const link = await connect({
      editWelcome: asOlderPc,
      suite: (pc) => ({ best: 2, record: before = signedBy(pc.keys, [2, 1], TAPPED_RECORD_SEQ) }),
    });
    const channel = await link.opened();
    expect(channel.server.features).not.toContain(E2EE_SUITE);
    expect(channel.security).toEqual({ suite: 1, notice: "pc_older" });
    expect(withoutIds(link.saved?.suite)).toEqual({ best: 2, record: before! });
    expect(log().filter((line) => line.includes("pc_older"))).toHaveLength(1);
  });

  // Sol M1: the refusal is decided as the final WELCOME is decrypted, so a close handled next cannot turn it into a drop
  it("refuses with 4012 a changed offer whose final WELCOME came while a sign-in's signature was pending, though the relay drops it right after", async () => {
    const signing = deferred<string>();
    const asked = deferred<void>();
    const link = await connect({ editHello: (text) => `${text} `, channel: { signAuth: () => { asked.resolve(); return signing.promise; } },
      holdFinalWelcome: asked.promise, afterFinalWelcome: (tap) => tap.relayCloses() });
    const refusal = await bounded(link.opening.then(() => undefined, (error: unknown) => error), 10_000, "the refused open");
    expect(refusal).toBeInstanceOf(SecurityOfferChangedError);
    expect(link.tap.ended).toEqual({ by: "phone", code: 4012 });
    signing.resolve("A".repeat(86));
  });

  // Astra M3: nothing goes out after a changed offer's final WELCOME, AUTH included, whenever its signature comes
  it("settles a changed offer while the sign-in's signature is pending, and sends nothing once that signature comes", async () => {
    const signing = deferred<string>();
    const continued = deferred<void>();
    const controller = new AbortController();
    let released = false;
    const throwIfAborted = controller.signal.throwIfAborted.bind(controller.signal);
    // the channel asks this right after the signature comes back, before it would send AUTH
    controller.signal.throwIfAborted = () => { throwIfAborted(); if (released) continued.resolve(); };
    const asked = deferred<void>();
    const link = await connect({ editHello: (text) => `${text} `, holdFinalWelcome: asked.promise,
      channel: { signAuth: () => { asked.resolve(); return signing.promise; }, signal: controller.signal } });
    const refusal = await bounded(link.opening.then(() => undefined, (error: unknown) => error), 10_000, "the open refused while the signature is pending");
    expect(refusal).toBeInstanceOf(SecurityOfferChangedError);
    expect(link.tap.ended).toEqual({ by: "phone", code: 4012 });
    const sent = link.tap.phoneRecords;
    released = true;
    signing.resolve("A".repeat(86));
    await bounded(continued.promise, 10_000, "the sign-in going on past its signature");
    expect(link.tap.phoneRecords).toBe(sent);
  });

  // Astra M4: an account sign-in opens on a row made fresh each time; the store keeps the history by the PC's key
  it("keeps a PC's suite history by its key across fresh rows, so an older PC is named on each of them", async () => {
    const log = warnings();
    const keys = generateKeyPair();
    const history = new Map<string, NonNullable<RelayDevice["suite"]>>();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    await (await connect({ keys, history })).opened();
    expect(withoutIds(history.get(key))).toEqual({ best: 1, record: signedBy(keys, [1], TAPPED_RECORD_SEQ) });
    // as a connection on a stronger suite leaves it
    history.set(key, { best: 2, record: signedBy(keys, [2, 1], TAPPED_RECORD_SEQ) });
    for (const row of ["first", "second"]) {
      const channel = await (await connect({ keys, history, editWelcome: asOlderPc })).opened();
      expect([row, channel.security]).toEqual([row, { suite: 1, notice: "pc_older" }]);
      expect(withoutIds(history.get(key))).toEqual({ best: 2, record: signedBy(keys, [2, 1], TAPPED_RECORD_SEQ) });
    }
    expect(log().filter((line) => line.includes("pc_older"))).toHaveLength(2);
  });

  // Sol, second and third pass: the history is advice in time too, so admission never waits for it
  it("opens though the store's suite history never answers a write", async () => {
    const writing = deferred<void>();
    const link = await connect({ suites: {
      update: () => { writing.resolve(); return new Promise<never>(() => {}); },
    } });
    const channel = await link.opened(false);
    expect(channel.security).toEqual({ suite: 1 });
    await bounded(writing.promise, 10_000, "the history's write");
  });

  // the boundary Sol and Astra named: an AUTH_OK that comes with less left than a history read may take
  it("opens on an AUTH_OK that comes just before the admission deadline, though the history never answers", async () => {
    const authOk = deferred<void>();
    const release = deferred<void>();
    jest.useFakeTimers();
    cleanup.push(() => jest.useRealTimers());
    const link = await connect({
      suites: { update: () => new Promise<never>(() => {}) },
      holdAuthOk: { held: () => authOk.resolve(), until: release.promise },
    });
    await authOk.promise;
    // the phone's admission clocks started at the PC's first message at the latest: under a second is left of them
    jest.advanceTimersByTime(ADMISSION_MS - 500);
    release.resolve();
    const channel = await link.opening;
    cleanup.push(() => channel.close());
    expect(channel.security).toEqual({ suite: 1 });
  });

  it("still ends an admission whose AUTH_OK never comes, with a history that never answers", async () => {
    jest.useFakeTimers();
    cleanup.push(() => jest.useRealTimers());
    const authOk = deferred<void>();
    const link = await connect({
      suites: { update: () => new Promise<never>(() => {}) },
      holdAuthOk: { held: () => authOk.resolve(), until: new Promise<never>(() => {}) },
    });
    await authOk.promise;
    jest.advanceTimersByTime(ADMISSION_MS);
    expect(await link.opening.then(() => undefined, (error: unknown) => error)).toBeInstanceOf(RelayAdmissionTimeoutError);
  });

  // Sol, fourth pass: the record change logged is the one the store's write made, not this open's earlier view of it
  it("logs lower_seq from the write that replaced a stored seq 102 with a valid 101, on a fresh row that knew nothing of it", async () => {
    const log = warnings();
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const store = keyedStore();
    store.values.set(key, { best: 1, record: signedBy(keys, [1], 102) });
    const channel = await (await connect({ keys, suites: store.suites, record: () => signedBy(keys, [1], 101) })).opened();
    expect(channel.security).toEqual({ suite: 1 });
    await bounded(store.written(1), 10_000, "the open's write");
    expect(store.values.get(key)?.record?.seq).toBe(101);
    expect(log().filter((line) => line.includes("lower_seq"))).toHaveLength(1);
  });

  // Sol, fourth pass: a write that never answers holds a later open's write for HISTORY_ORDER_MS at most
  it("stores a later open's record though an earlier write of the same key never answers", async () => {
    warnings();
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const store = keyedStore();
    store.hold(new Promise<never>(() => {}));
    (await (await connect({ keys, suites: store.suites, record: () => signedBy(keys, [1], 101) })).opened(false)).close();
    (await (await connect({ keys, suites: store.suites, record: () => signedBy(keys, [1], 102) })).opened()).close();
    await bounded(store.written(1), 10_000, "the later open's write");
    expect(store.values.get(key)?.record?.seq).toBe(102);
  });

  /** A phone's row store over rows kept as on its disk: each call makes fresh objects over the same data, as a restart does. */
  function rowStore(rows: Map<string, RelayDevice>, suites?: RelayDeviceStore["suites"]): RelayDeviceStore {
    return {
      get: async (serverId) => { const row = rows.get(serverId); return row && { ...row }; },
      update: async (serverId, change) => { const row = rows.get(serverId); const next = change(row && { ...row }); rows.set(serverId, { ...next }); return next; },
      list: async () => [...rows.values()].map((row) => ({ ...row })),
      remove: async (serverId) => { rows.delete(serverId); },
      ...(suites ? { suites } : {}),
    };
  }

  /** One PC, one paired phone with its row on "disk", and the key of that PC's suite history. */
  async function onePhone() {
    const fixture = relayFixture();
    cleanup.push(() => fixture.close());
    const device = await relayDevice(fixture);
    const keys = generateKeyPair();
    const serverId = deriveServerId(keys.publicKey);
    const rows = new Map<string, RelayDevice>([[serverId, { server_id: serverId, device_id: device.id, private_key: device.keys.privateKey,
      public_spki: device.publicKey, label: "Phone", server_public_key: exportPublicKey(keys.publicKey), relay: "wss://relay.ovis.example" }]]);
    return { fixture, device, keys, serverId, rows, key: `${serverId} ${exportPublicKey(keys.publicKey)}` };
  }

  // Astra, third pass, sequential: a first write held past the second open lands before it, never over it
  it("keeps the later of two records when the first open's write lands only after the second open", async () => {
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const store = keyedStore();
    const first = deferred<void>();
    store.hold(first.promise);
    (await (await connect({ keys, suites: store.suites, record: () => signedBy(keys, [1], 101) })).opened(false)).close();
    const second = await (await connect({ keys, suites: store.suites, record: () => signedBy(keys, [1], 102) })).opened(false);
    second.close();
    first.resolve();
    // this client's second write goes out behind its first
    await bounded(second.historySaved!, 10_000, "both writes");
    expect(store.values.get(key)?.record?.seq).toBe(102);
  });

  // Astra, third pass, overlapping: an older PC's open that read an empty key does not erase a record checked meanwhile
  it("keeps a record checked by one open when an older PC's open that read before it writes after it", async () => {
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const store = keyedStore();
    const legacyAuthOk = deferred<void>();
    const releaseLegacy = deferred<void>();
    const legacy = await connect({ keys, suites: store.suites, editWelcome: asOlderPc,
      holdAuthOk: { held: () => legacyAuthOk.resolve(), until: releaseLegacy.promise } });
    await bounded(legacyAuthOk.promise, 10_000, "the older PC's AUTH_OK, held");
    (await (await connect({ keys, suites: store.suites })).opened()).close();
    await bounded(store.written(1), 10_000, "the checked open's write");
    expect(withoutIds(store.values.get(key))).toEqual({ best: 1, record: signedBy(keys, [1], TAPPED_RECORD_SEQ) });
    releaseLegacy.resolve();
    (await legacy.opened()).close();
    await bounded(store.written(2), 10_000, "both writes");
    expect(withoutIds(store.values.get(key))).toEqual({ best: 1, record: signedBy(keys, [1], TAPPED_RECORD_SEQ) });
  });

  // Astra, fourth and fifth pass: an observation whose write failed stays on the row, so even a client that started
  // again writes it before a later open could write over it
  it("keeps a record 102 whose write failed once, through a restart, when an older PC's open writes next", async () => {
    const log = warnings();
    const phone = await onePhone();
    const values = new Map([[phone.key, { best: 1, record: signedBy(phone.keys, [1], 101) }]]);
    let keyed = keyedStore(values);
    keyed.failNext();
    const failing = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(phone.rows, keyed.suites), record: () => signedBy(phone.keys, [1], 102) });
    (await failing.opened(false)).close();
    await bounded(keyed.attempted(1), 10_000, "the write the store refuses");
    expect(values.get(phone.key)?.record?.seq).toBe(101);
    expect(phone.rows.get(phone.serverId)?.suite_pending).toHaveLength(1);
    // the client starts again: new objects over the same rows and history, nothing of the first run's
    keyed = keyedStore(values);
    (await (await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(phone.rows, keyed.suites), editWelcome: asOlderPc })).opened()).close();
    expect(values.get(phone.key)?.record?.seq).toBe(102);
    expect(phone.rows.get(phone.serverId)?.suite_pending).toEqual([]);
    expect(log().filter((line) => line.includes("goes with the next write"))).toHaveLength(1);
  });

  // Astra, final: the same live history replays an observation whose write failed, though the next open is on another row
  // Astra, final and confirm: a copy left on a row is older than the record it would replace, however many connections came between
  it.each([[0, "a running clock"], [33, "a running clock"], [33, "a clock that stands still"]] as const)("keeps a record 102 whose write failed once on a fresh row through the same history, and a later 103 when the stale copy is replayed after %p more connections, with %s", async (between, clock) => {
    const log = warnings();
    if (clock === "a clock that stands still") stillClock(Date.now());
    const phone = await onePhone();
    const values = new Map<string, NonNullable<RelayDevice["suite"]>>([[phone.key, { best: 1, record: signedBy(phone.keys, [1], 101) }]]);
    const keyed = keyedStore(values);
    keyed.failNext();
    const firstRows = new Map(phone.rows);
    const freshRows = new Map(phone.rows);
    const open = async (rows: Map<string, RelayDevice>, suites: RelayDeviceStore["suites"], options: Parameters<typeof connect>[0] = {}) =>
      (await (await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(rows, suites), ...options })).opened()).close();
    (await (await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(firstRows, keyed.suites), record: () => signedBy(phone.keys, [1], 102) })).opened(false)).close();
    await bounded(keyed.attempted(1), 10_000, "the write the store refuses");
    await open(freshRows, keyed.suites, { editWelcome: asOlderPc });
    expect(values.get(phone.key)?.record?.seq).toBe(102);
    // the first row still holds its copy of 102
    expect(firstRows.get(phone.serverId)?.suite_pending).toHaveLength(1);
    await open(freshRows, keyed.suites, { record: () => signedBy(phone.keys, [1], 103) });
    for (let index = 0; index < between; index++) await open(freshRows, keyed.suites, { editWelcome: asOlderPc });
    // the history still names only the observation whose copy a row holds, however many connections came between
    expect(firstRows.get(phone.serverId)?.suite_pending).toHaveLength(1);
    expect(values.get(phone.key)?.applied).toEqual(firstRows.get(phone.serverId)?.suite_pending?.map((observation) => observation.id));
    // a client that starts again reopens the first row: its 102 was applied already, so it is only retired
    await open(firstRows, keyedStore(values).suites, { editWelcome: asOlderPc });
    expect(values.get(phone.key)?.record?.seq).toBe(103);
    expect(firstRows.get(phone.serverId)?.suite_pending).toEqual([]);
    expect(values.get(phone.key)?.applied).toBeUndefined();
    // a 102 the PC really sends later is still taken, and said
    await open(freshRows, keyed.suites, { record: () => signedBy(phone.keys, [1], 102) });
    expect(values.get(phone.key)?.record?.seq).toBe(102);
    expect(log().filter((line) => line.includes("lower_seq"))).toHaveLength(1);
  });

  // Astra, confirm 2: admissions are ordered by stamps that only go up, whatever the clock does between them
  it.each([1, 0, -1])("stores a later 102 after 103 on the same row and history, and logs lower_seq, with the clock moved %p ms between them", async (delta) => {
    const log = warnings();
    const at = Date.now();
    const phone = await onePhone();
    const keyed = keyedStore();
    const store = rowStore(phone.rows, keyed.suites);
    stillClock(at);
    (await (await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store, record: () => signedBy(phone.keys, [1], 103) })).opened()).close();
    stillClock(at + delta);
    (await (await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store, record: () => signedBy(phone.keys, [1], 102) })).opened()).close();
    expect(keyed.values.get(phone.key)?.record?.seq).toBe(102);
    expect(log().filter((line) => line.includes("lower_seq"))).toHaveLength(1);
  });

  // Astra, confirm 3: a row written before, opened again after a restart, gives a record that is new now its place
  it.each([[2, 104], [1, 104], [0, 104], [2, 102], [1, 102], [0, 102]] as const)("stores a new record on row A after a restart though row B wrote later, with the clock at T+%p and the record %p", async (delta, seq) => {
    const log = warnings();
    const at = Date.now();
    const phone = await onePhone();
    const values = new Map<string, NonNullable<RelayDevice["suite"]>>();
    const rowsA = new Map(phone.rows);
    const rowsB = new Map(phone.rows);
    const keyed = keyedStore(values);
    const open = async (rows: Map<string, RelayDevice>, suites: RelayDeviceStore["suites"], record: number) =>
      (await (await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(rows, suites), record: () => signedBy(phone.keys, [1], record) })).opened()).close();
    stillClock(at);
    await open(rowsA, keyed.suites, 101);
    stillClock(at + 1);
    await open(rowsB, keyed.suites, 103);
    expect(values.get(phone.key)?.record?.seq).toBe(103);
    // the client starts again, back on row A
    stillClock(at + delta);
    await open(rowsA, keyedStore(values).suites, seq);
    expect(values.get(phone.key)?.record?.seq).toBe(seq);
    expect(log().filter((line) => line.includes("lower_seq"))).toHaveLength(seq === 102 ? 1 : 0);
  });

  // Astra, confirm 4 and 5: a record never applied is not stale after a restart, though its row stamp ties or is below the
  // stored record's
  it.each([["held", 1], ["refused", 1], ["held", 2], ["refused", 2]] as const)("keeps a 104 whose write was %s, admitted on row A at T+1 with row B's 103 at T+%p, when an older PC's open on its row writes next after a restart", async (how, gap) => {
    warnings();
    const at = Date.now();
    const phone = await onePhone();
    const values = new Map<string, NonNullable<RelayDevice["suite"]>>();
    const rowsA = new Map(phone.rows);
    const rowsB = new Map(phone.rows);
    const open = (rows: Map<string, RelayDevice>, suites: RelayDeviceStore["suites"], options: Parameters<typeof connect>[0]) =>
      connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(rows, suites), ...options });
    const first = keyedStore(values);
    stillClock(at);
    (await (await open(rowsA, first.suites, { record: () => signedBy(phone.keys, [1], 101) })).opened()).close();
    stillClock(at + gap);
    (await (await open(rowsB, first.suites, { record: () => signedBy(phone.keys, [1], 103) })).opened()).close();
    // a new run on row A at T+1, at or below row B's stamp; its write does not land
    stillClock(at + 1);
    const second = keyedStore(values);
    if (how === "held") second.hold(new Promise<never>(() => {})); else second.failNext();
    (await (await open(rowsA, second.suites, { record: () => signedBy(phone.keys, [1], 104) })).opened(false)).close();
    await bounded(second.attempted(1), 10_000, "the write that does not land");
    expect(values.get(phone.key)?.record?.seq).toBe(103);
    expect([rowsA.get(phone.serverId)?.suite_pending?.map((observation) => observation.at), rowsB.get(phone.serverId)?.suite_stamp]).toEqual([[at + 1], at + gap]);
    // the next run, on row A, with a PC that brings no record
    (await (await open(rowsA, keyedStore(values).suites, { editWelcome: asOlderPc })).opened()).close();
    expect(values.get(phone.key)?.record?.seq).toBe(104);
    expect(rowsA.get(phone.serverId)?.suite_pending).toEqual([]);
  });

  // two records applied at one stamp: a copy of the first, found later, is still known as applied
  it("keeps the later of two records applied at one stamp when a copy of the earlier one is replayed", async () => {
    warnings();
    const at = Date.now();
    const phone = await onePhone();
    const values = new Map<string, NonNullable<RelayDevice["suite"]>>();
    const [rowsA, rowsB, rowsC] = [new Map(phone.rows), new Map(phone.rows), new Map(phone.rows)];
    const open = (rows: Map<string, RelayDevice>, suites: RelayDeviceStore["suites"], options: Parameters<typeof connect>[0] = {}) =>
      connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(rows, suites), ...options });
    stillClock(at);
    (await (await open(rowsA, keyedStore(values).suites, { record: () => signedBy(phone.keys, [1], 101) })).opened()).close();
    // run 1 at T+1: 103 on row B does not land there, then lands through row C; B keeps its copy
    stillClock(at + 1);
    const run1 = keyedStore(values);
    run1.failNext();
    (await (await open(rowsB, run1.suites, { record: () => signedBy(phone.keys, [1], 103) })).opened(false)).close();
    await bounded(run1.attempted(1), 10_000, "the write the store refuses");
    (await (await open(rowsC, run1.suites, { editWelcome: asOlderPc })).opened()).close();
    expect(values.get(phone.key)?.record?.seq).toBe(103);
    expect(rowsB.get(phone.serverId)?.suite_pending).toHaveLength(1);
    // run 2 at T+1 on row A: 104 at the same stamp, its write refused; run 3 on row A applies it
    const run2 = keyedStore(values);
    run2.failNext();
    (await (await open(rowsA, run2.suites, { record: () => signedBy(phone.keys, [1], 104) })).opened(false)).close();
    await bounded(run2.attempted(1), 10_000, "the write the store refuses");
    (await (await open(rowsA, keyedStore(values).suites, { editWelcome: asOlderPc })).opened()).close();
    expect(values.get(phone.key)?.record?.seq).toBe(104);
    // run 4 on row B: its copy of 103 has the same stamp, and was applied there
    (await (await open(rowsB, keyedStore(values).suites, { editWelcome: asOlderPc })).opened()).close();
    expect(values.get(phone.key)?.record?.seq).toBe(104);
    expect(rowsB.get(phone.serverId)?.suite_pending).toEqual([]);
  });

  // Astra, final: an earlier connection's notice, replayed after a restart, is said as that connection's and told to no one
  it.each([1, -1])("logs an earlier older-PC connection's pc_older when its observation is written after a restart, and tells the new connection only its own, with the clock moved %p ms between them", async (delta) => {
    const log = warnings();
    const at = Date.now();
    stillClock(at);
    const phone = await onePhone();
    const values = new Map([[phone.key, { best: 2 }]]);
    let keyed = keyedStore(values);
    keyed.failNext();
    const earlier = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(phone.rows, keyed.suites), editWelcome: asOlderPc });
    (await earlier.opened(false)).close();
    await bounded(keyed.attempted(1), 10_000, "the write the store refuses");
    expect(earlier.notices).toEqual([]);
    stillClock(at + delta);
    keyed = keyedStore(values);
    const now = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(phone.rows, keyed.suites) });
    (await now.opened()).close();
    expect(now.notices).toEqual(["pc_suite_off"]);
    expect(log().filter((line) => line.includes("an earlier connection") && line.includes("pc_older"))).toHaveLength(1);
    expect(values.get(phone.key)?.best).toBe(1);
  });

  // Astra, confirm 6: a pc_older the history applied is said though the client stopped before its follow-up
  it("logs an earlier older-PC connection's pc_older once after a restart that came between its history write and its row cleanup, and tells the new connection only its own", async () => {
    const log = warnings();
    const phone = await onePhone();
    const values = new Map<string, NonNullable<RelayDevice["suite"]>>([[phone.key, { best: 2 }]]);
    const keyed = keyedStore(values);
    // the first run's row writes: admission goes through, the cleanup after the history write never lands
    const rows = rowStore(phone.rows, keyed.suites);
    const cleanupHeld = deferred<void>();
    let rowWrites = 0;
    const holdingCleanup: RelayDeviceStore = { ...rows, update: (serverId, change) => {
      rowWrites += 1;
      if (rowWrites === 1) return rows.update(serverId, change);
      cleanupHeld.resolve();
      return new Promise<never>(() => {});
    } };
    const earlier = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: holdingCleanup, editWelcome: asOlderPc });
    (await earlier.opened(false)).close();
    await bounded(cleanupHeld.promise, 10_000, "the row cleanup after the history write");
    const copy = phone.rows.get(phone.serverId)?.suite_pending?.[0]?.id;
    if (copy === undefined) throw new Error("The row lost its copy of the observation");
    expect([values.get(phone.key)?.applied, values.get(phone.key)?.untold]).toEqual([[copy], [copy]]);
    expect(earlier.notices).toEqual([]);
    expect(log().filter((line) => line.includes("pc_older"))).toEqual([]);
    // the client starts again, and a checked open on the same row writes next
    const restarted = keyedStore(values);
    const now = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store: rowStore(phone.rows, restarted.suites) });
    (await now.opened()).close();
    // writes: the observations, the retired ids, the pc_older said, the pc_suite_off shown
    await bounded(restarted.written(4), 10_000, "the writes after the follow-up");
    expect(now.notices).toEqual(["pc_suite_off"]);
    expect(log().filter((line) => line.includes("pc_older"))).toEqual([`Ovis: an earlier connection to PC ${phone.serverId} used a weaker security suite (pc_older)`]);
    expect(values.get(phone.key)).toEqual({ best: 1, record: signedBy(phone.keys, [1], TAPPED_RECORD_SEQ) });
    expect(phone.rows.get(phone.serverId)?.suite_pending).toEqual([]);
  });

  // Astra, fifth pass: two observations in one write make one move, so one pc_suite_off, told by its owner alone
  it("tells pc_suite_off once across two listening opens whose observations go in one write", async () => {
    const phone = await onePhone();
    const values = new Map([[phone.key, { best: 2 }]]);
    const keyed = keyedStore(values);
    keyed.failNext();
    const store = rowStore(phone.rows, keyed.suites);
    const first = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store });
    const firstChannel = await first.opened(false);
    await bounded(keyed.attempted(1), 10_000, "the write the store refuses");
    const second = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store });
    await second.opened();
    await bounded(firstChannel.historySaved!, 10_000, "the first open's observation, written with the second's");
    expect([...first.notices, ...second.notices]).toEqual(["pc_suite_off"]);
    expect(values.get(phone.key)?.best).toBe(1);
  });

  // Astra, fourth pass: the notice comes from the write that consumes it, so a slow history neither delays nor loses it
  it("opens at once on a fresh row though the history's write is held, then shows pc_suite_off exactly once", async () => {
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const store = keyedStore();
    store.values.set(key, { best: 2, record: signedBy(keys, [2, 1], TAPPED_RECORD_SEQ) });
    const held = deferred<void>();
    store.hold(held.promise);
    const link = await connect({ keys, suites: store.suites });
    const channel = await link.opened(false);
    expect(link.notices).toEqual([]);
    held.resolve();
    await bounded(channel.historySaved!, 10_000, "the history's write");
    expect(link.notices).toEqual(["pc_suite_off"]);
    expect(channel.security).toEqual({ suite: 1, notice: "pc_suite_off" });
    // shown, so it is gone from the history: the next connection says nothing (writes: the observation, the retired id, this)
    await bounded(store.written(3), 10_000, "the write that marks it shown");
    expect(withoutIds(store.values.get(key))).toEqual({ best: 1, record: signedBy(keys, [1], TAPPED_RECORD_SEQ) });
    const next = await connect({ keys, suites: store.suites });
    await next.opened();
    expect(next.notices).toEqual([]);
  });

  it("keeps pc_suite_off owed while nobody was told, and shows it on the next connection that listens", async () => {
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const store = keyedStore();
    store.values.set(key, { best: 2 });
    await (await connect({ keys, suites: store.suites, listen: false })).opened();
    expect(store.values.get(key)?.unshown).toBe("pc_suite_off");
    const next = await connect({ keys, suites: store.suites });
    await next.opened();
    expect(next.notices).toEqual(["pc_suite_off"]);
    // writes: each connection's observation and its retired id, then this
    await bounded(store.written(5), 10_000, "the write that marks it shown");
    expect(store.values.get(key)?.unshown).toBeUndefined();
  });

  // Sol, fifth pass: one listener that throws costs no other observation of the same write its notice or its log
  it("tells an older PC's second open pc_older though the first one's listener throws in the same write", async () => {
    const log = warnings();
    const phone = await onePhone();
    const keyed = keyedStore(new Map([[phone.key, { best: 2 }]]));
    keyed.failNext();
    const store = rowStore(phone.rows, keyed.suites);
    const first = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store, editWelcome: asOlderPc,
      channel: { onSecurityNotice: () => { throw new Error("listener broke"); } } });
    (await first.opened(false)).close();
    await bounded(keyed.attempted(1), 10_000, "the write the store refuses");
    const second = await connect({ on: phone.fixture, device: phone.device, keys: phone.keys, store, editWelcome: asOlderPc });
    await second.opened();
    expect(second.notices).toEqual(["pc_older"]);
    expect(log().filter((line) => line.includes("pc_older"))).toHaveLength(2);
    expect(log().filter((line) => line.includes("could not be shown"))).toHaveLength(1);
  });

  // Sol, fifth pass: a PC's server keeps the history of another PC in that PC's key file, read again on the next start
  it("keeps the suite history in a relay PC key file across a reload, record and best, and still names an older PC", async () => {
    const log = warnings();
    const fixture = relayFixture();
    cleanup.push(() => fixture.close());
    const keys = generateKeyPair();
    const serverId = deriveServerId(keys.publicKey);
    // a device key this server can save, paired on the PC the test runs
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64url");
    const services = fixture.app.context.services.devices;
    const paired = services.pairRelay(services.startPairing().code, "Relay PC", publicKey);
    if (!paired) throw new Error("Pairing failed");
    const device = { keys: pair, publicKey, id: paired.device.id };
    const path = join(fixture.stateDir, "relay-pc-key.json");
    const offer: RelayOffer = { v: 1, server_id: serverId, server_public_key: exportPublicKey(keys.publicKey), relay: "wss://relay.ovis.example" };
    const record = signedBy(keys, [2, 1], TAPPED_RECORD_SEQ);
    writeFileSync(path, JSON.stringify({ v: 1, offer, device_id: device.id, label: "Relay PC", public_spki: publicKey,
      private_pkcs8: Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64url"), suite: { best: 2, record, applied: ["first"] } }));
    const reconnect = async (expected: string) => {
      const store = await RelayPcKey.load(path, () => true);
      expect([expected, (await store.get(serverId))?.suite]).toEqual([expected, { best: 2, record, applied: ["first"] }]);
      const link = await connect({ on: fixture, device, keys, store, editWelcome: asOlderPc });
      const channel = await link.opened();
      channel.close();
      expect([expected, link.notices]).toEqual([expected, ["pc_older"]]);
    };
    await reconnect("the first start");
    await reconnect("after a reload");
    expect(JSON.parse(readFileSync(path, "utf8")).suite).toEqual({ best: 2, record, applied: ["first"] });
    expect(log().filter((line) => line.includes("pc_older"))).toHaveLength(2);
  });

  // Astra, second pass: where the store answers for the PC's key, a pairing row's own suite is not the source
  it.each([
    ["a valid record and best 2", 2, "pc_older"],
    ["a valid record and best 1", 1, undefined],
  ] as const)("keeps the key's history (%s) over a stale row's best 1 when an older PC answers", async (_, best, notice) => {
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const kept = { best, record: signedBy(keys, best === 2 ? [2, 1] : [1], TAPPED_RECORD_SEQ) };
    const history = new Map([[key, kept]]);
    const channel = await (await connect({ keys, history, suite: () => ({ best: 1 }), editWelcome: asOlderPc })).opened();
    expect(channel.security).toEqual({ suite: 1, ...(notice === undefined ? {} : { notice }) });
    expect(withoutIds(history.get(key))).toEqual(kept);
  });

  // (m): the invariant that lets a WELCOME without the digest mean an older PC
  it("states the digest in a final WELCOME that selects the check, for every combination of what the PC selects", async () => {
    const offers = [[E2EE_SUITE], [E2EE_SUITE, E2EE_REKEY, ACCOUNT_FEATURE], [E2EE_SUITE, ACCOUNT_FEATURE, PAIR_SAS_FEATURE, PAIR_INTENT_PC]];
    const wrong: string[] = [];
    for (const signInOnly of [false, true]) for (const noSasPairing of [false, true]) for (const windowOpen of [false, true]) for (const features of offers) {
      const named = `signInOnly ${signInOnly}, noSasPairing ${noSasPairing}, window ${windowOpen ? "open" : "closed"}, offer ${features.join(" ")}`;
      const fixture = relayFixture();
      cleanup.push(() => fixture.close());
      const approvals = fixture.app.context.services.relay.approvals;
      if (windowOpen) approvals.openWindow();
      const connection = await relayConnection(fixture, { signInOnly, noSasPairing });
      if (windowOpen) approvals.closeWindow();
      const final = deferred<MuxFrame>();
      connection.onFrame = (frame) => { if (frame.type === FrameType.WELCOME && !frame.payload.provisional) final.resolve(frame); };
      await connection.hello(features);
      const welcome = await bounded(final.promise, 10_000, `the final WELCOME with ${named}`);
      const payload = welcome.type === FrameType.WELCOME ? welcome.payload : undefined;
      if (!payload?.features.includes(E2EE_SUITE) || payload.hello_sha256 !== helloDigest(connection.daemon)
        || helloDigest(connection.daemon) !== helloDigest(connection.channel)) wrong.push(named);
      connection.stop();
    }
    expect(wrong).toEqual([]);
  }, 30_000);
});

/**
 * A client and the PC's end of a Noise handshake, joined in memory, with the client's hello handed to the PC as `deliver`
 * makes it: as byte-backed text, as binary, with its bytes changed. What the PC sends, and the code it closes with, are kept.
 */
async function pcFedHello(deliver: (hello: string) => TransportMessage) {
  const keys = generateKeyPair();
  const sentByPc: (string | ArrayBuffer)[] = [];
  const pcClosed = deferred<number>();
  let hello: string | undefined;
  const client: Transport = {
    onmessage: null, onclose: null, onerror: null,
    send: (data) => {
      const first = hello === undefined && typeof data === "string";
      if (first) hello = data;
      pc.onmessage?.(first ? deliver(data) : { data, isBinary: typeof data !== "string" });
    },
    close: () => {},
  };
  const pc: Transport = {
    onmessage: null, onclose: null, onerror: null,
    send: (data) => { sentByPc.push(data); client.onmessage?.({ data, isBinary: typeof data !== "string" }); },
    close: (code = 1000, reason = "") => { pcClosed.resolve(code); pc.onclose?.(code, reason); },
  };
  const opening = openDaemonSecureChannel(pc, { daemonKeyPair: keys });
  const settled = opening.then(() => undefined, (error: unknown) => error);
  const clientChannel = await openClientSecureChannel(client, { daemonPublicKeyB64: exportPublicKey(keys.publicKey) });
  cleanup.push(() => clientChannel.close());
  return { opening, settled, clientChannel, sentByPc, pcClosed: pcClosed.promise, get hello() { return hello ?? ""; },
    /** hands the PC a message as if the client had sent it */
    deliver: (message: TransportMessage) => pc.onmessage?.(message) };
}

const bytesOf = (text: string, before: readonly number[] = []): ArrayBuffer => Uint8Array.from([...before, ...utf8ToBytes(text)]).buffer;

/**
 * A client WebSocket written by hand over TCP, so that a text message can go out in several frames as RFC 6455 allows:
 * the first text it sends, the Noise hello, in `parts` frames, everything else in one. It reads the server's unfragmented
 * frames, answers a ping and a close, and holds what comes before anyone listens.
 */
async function handWrittenSocket(port: number, parts: number) {
  const frames: { readonly fin: boolean; readonly opcode: number; readonly payload: Uint8Array }[] = [];
  const upgraded = deferred<void>();
  const held: (string | ArrayBuffer)[] = [];
  let listener: RelaySocket["onmessage"] = null;
  let state = 0;
  let textSent = false;
  let buffered = new Uint8Array(0);
  let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
  const write = (fin: boolean, opcode: number, payload: Uint8Array): void => {
    frames.push({ fin, opcode, payload: payload.slice() });
    const head = payload.length < 126 ? 2 : payload.length < 65_536 ? 4 : 10;
    const frame = new Uint8Array(head + 4 + payload.length);
    const view = new DataView(frame.buffer);
    frame[0] = (fin ? 0x80 : 0) | opcode;
    if (head === 2) frame[1] = 0x80 | payload.length;
    else if (head === 4) { frame[1] = 0x80 | 126; view.setUint16(2, payload.length); }
    else { frame[1] = 0x80 | 127; view.setBigUint64(2, BigInt(payload.length)); }
    const mask = crypto.getRandomValues(new Uint8Array(4));
    frame.set(mask, head);
    for (let at = 0; at < payload.length; at++) frame[head + 4 + at] = payload[at]! ^ mask[at % 4]!;
    socket?.write(frame);
  };
  const closed = (code: number): void => {
    if (state === 3) return;
    state = 3;
    relay.onclose?.(new CloseEvent("close", { code }));
  };
  const deliver = (data: string | ArrayBuffer): void => {
    if (listener) listener(new MessageEvent("message", { data }));
    else held.push(data);
  };
  const read = (): void => {
    if (state === 0) {
      const text = new TextDecoder("latin1").decode(buffered);
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) return;
      if (!text.startsWith("HTTP/1.1 101")) { upgraded.reject(new Error(text.slice(0, text.indexOf("\r\n")))); return; }
      state = 1;
      buffered = buffered.slice(end + 4);
      upgraded.resolve();
    }
    for (;;) {
      if (buffered.length < 2) return;
      const view = new DataView(buffered.buffer, buffered.byteOffset, buffered.byteLength);
      const opcode = buffered[0]! & 0x0f;
      let length = buffered[1]! & 0x7f;
      let at = 2;
      if (length === 126) { if (buffered.length < 4) return; length = view.getUint16(2); at = 4; }
      else if (length === 127) { if (buffered.length < 10) return; length = Number(view.getBigUint64(2)); at = 10; }
      if (buffered.length < at + length) return;
      const payload = buffered.slice(at, at + length);
      buffered = buffered.slice(at + length);
      if (opcode === 1) deliver(new TextDecoder().decode(payload));
      else if (opcode === 2) deliver(payload.buffer);
      else if (opcode === 9) write(true, 10, payload);
      else if (opcode === 8) {
        const code = payload.length >= 2 ? new DataView(payload.buffer).getUint16(0) : 1005;
        if (state === 1) write(true, 8, payload.slice(0, 2));
        closed(code);
        socket?.end();
      }
    }
  };
  const relay: RelaySocket = {
    binaryType: "arraybuffer",
    get readyState() { return state; },
    send: (data) => {
      const payload = typeof data === "string" ? utf8ToBytes(data) : new Uint8Array(data);
      if (typeof data !== "string" || textSent) { write(true, typeof data === "string" ? 1 : 2, payload); return; }
      textSent = true;
      const size = Math.ceil(payload.length / parts);
      for (let part = 0; part < parts; part++) write(part === parts - 1, part === 0 ? 1 : 0, payload.subarray(part * size, (part + 1) * size));
    },
    close: (code = 1000) => {
      if (state !== 1) return;
      state = 2;
      const body = new Uint8Array(2);
      new DataView(body.buffer).setUint16(0, code);
      write(true, 8, body);
    },
    get onmessage() { return listener; },
    set onmessage(handler) {
      listener = handler;
      for (const data of held.splice(0)) handler?.(new MessageEvent("message", { data }));
    },
    onclose: null,
    onerror: null,
  };
  const key = toBase64Url(crypto.getRandomValues(new Uint8Array(16))).replace(/-/g, "+").replace(/_/g, "/") + "==";
  socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
    open: (opened) => { opened.write(`GET /v1/ws?v=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`); },
    data: (_socket, chunk) => {
      const next = new Uint8Array(buffered.length + chunk.byteLength);
      next.set(buffered);
      next.set(chunk, buffered.length);
      buffered = next;
      read();
    },
    close: () => closed(1006),
    error: () => closed(1006),
  } });
  const opened = socket;
  cleanup.push(() => opened.end());
  await bounded(upgraded.promise, 10_000, "the direct carrier's switch to WebSocket");
  return { socket: relay, frames };
}

describe("E-03 the bytes that are hashed", () => {
  it("hashes the whole text message when the hello comes to the direct endpoint in three frames, and connects", async () => {
    const fixture = relayFixture();
    const identity = loadRelayIdentity(fixture.stateDir);
    const direct = new DirectCarrier({ identity, services: fixture.app.context.services, port: fixture.app.port,
      addresses: () => ["127.0.0.1"], preferredPort: 0, peerAllowed: () => true, suites: () => [2, 1], suiteRecord: (suites) => signedSuiteRecord(fixture.stateDir, identity, suites) });
    await direct.start();
    cleanup.push(() => fixture.close(), () => direct.stop());
    const device = await relayDevice(fixture);
    const offer: RelayOffer = { v: 1, server_id: identity.server_id, server_public_key: identity.public_key, relay: "wss://relay.ovis.example" };
    let saved: RelayDevice | undefined = { server_id: offer.server_id, device_id: device.id, private_key: device.keys.privateKey,
      public_spki: device.publicKey, label: "Phone", server_public_key: offer.server_public_key, relay: offer.relay };
    const store: RelayDeviceStore = {
      get: async () => saved, update: async (_id, change) => (saved = change(saved)),
      list: async () => saved ? [saved] : [], remove: async () => { saved = undefined; },
    };
    const raw = await handWrittenSocket(direct.port!, 3);
    const channel = await bounded(openRelayChannel(offer, { store, socket: () => raw.socket }), 10_000, "the phone's channel over the direct carrier");
    cleanup.push(() => channel.close());
    const hello = raw.frames.slice(0, 3);
    expect(hello.map(({ fin, opcode }) => [fin, opcode])).toEqual([[false, 1], [false, 0], [true, 0]]);
    expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(hello.flatMap(({ payload }) => [...payload]))))).toMatchObject({ type: "e2ee_hello" });
    // the PC selected the check, and the phone found its own digest in it: what the PC hashed is the whole message
    expect(channel.server.features).toContain(E2EE_SUITE);
    await bounded(channel.historySaved!, 10_000, "the suite history's write");
    expect(channel.security).toEqual({ suite: 2 });
    expect(saved?.suite?.record !== undefined && verifySuiteRecord(saved.suite.record, identity.server_id)).toBe(true);
  });

  it("hashes a hello handed to the PC as byte-backed text as it hashes the same hello as a string", async () => {
    const fed = await pcFedHello((hello) => ({ data: bytesOf(hello), isBinary: false }));
    const daemon = await bounded(fed.opening, 10_000, "the PC's protected channel");
    expect(helloDigest(daemon)).toBe(digestOf(fed.hello));
    expect(helloDigest(daemon)).toBe(helloDigest(fed.clientChannel));
  });

  it.each([
    ["behind a byte order mark", (hello: string) => bytesOf(hello, [0xef, 0xbb, 0xbf])],
    ["with one byte that is not UTF-8", (hello: string) => { const bytes = new Uint8Array(bytesOf(hello)); bytes[9] = 0xff; return bytes.buffer; }],
  ])("refuses a byte-backed hello %s as broken: no ready", async (_, bytes) => {
    const fed = await pcFedHello((hello) => ({ data: bytes(hello), isBinary: false }));
    expect(await bounded(fed.pcClosed, 10_000, "the PC's close")).toBe(PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE);
    expect(await bounded(fed.settled, 10_000, "the PC's refused handshake")).toBeInstanceOf(Error);
    expect(fed.sentByPc).toEqual([]);
  });

  // Sol and Astra minor: a repeat of the hello is told by its decoded text, so its bytes are held to the same rule
  it("refuses a byte-backed repeat of the hello behind a byte order mark, where a lossy decoding would read it as the same hello", async () => {
    const fed = await pcFedHello((hello) => ({ data: hello, isBinary: false }));
    await bounded(fed.opening, 10_000, "the PC's protected channel");
    expect(fed.sentByPc).toHaveLength(1);
    fed.deliver({ data: bytesOf(fed.hello, [0xef, 0xbb, 0xbf]), isBinary: false });
    expect(await bounded(fed.pcClosed, 10_000, "the PC's close")).toBe(1011);
    expect(fed.sentByPc).toHaveLength(1);
  });

  it("refuses the hello's bytes as a binary message: no ready", async () => {
    const fed = await pcFedHello((hello) => ({ data: bytesOf(hello), isBinary: true }));
    expect(await bounded(fed.settled, 10_000, "the PC's refused handshake")).toBeInstanceOf(Error);
    expect(fed.sentByPc).toEqual([]);
  });
});

/** The hello without its suite 2 offer, as a relay that strips it would pass it on. */
const stripOvis = (text: string): string => { const { ovis: _, ...rest } = JSON.parse(text) as Record<string, unknown>; return JSON.stringify(rest); };
const envelope = (text: string | undefined): Record<string, unknown> => JSON.parse(text ?? "null") as Record<string, unknown>;

describe("E-03 with suite 2 on the wire", () => {
  // (a)
  it("runs suite 2 on first contact, states the digest of the hello the relay carried, and stores best 2 and the record", async () => {
    const log = warnings();
    const link = await connect({ pcSuites: [2, 1] });
    const channel = await link.opened();
    expect(envelope(link.tap.hello)).toHaveProperty("ovis.suites", [2, 1]);
    expect(envelope(link.tap.ready)).toHaveProperty("ovis.suite", 2);
    expect(channel.security).toEqual({ suite: 2 });
    expect(helloDigest(link.daemon)).toBe(digestOf(link.tap.hello));
    expect(withoutIds(link.saved?.suite)).toEqual({ best: 2, record: signedBy(link.pc.keys, [2, 1], TAPPED_RECORD_SEQ) });
    expect(log()).toEqual([]);
  });

  // (b)
  it.each([
    ["nothing stored of its suites", undefined],
    ["best 2 and its record over [2, 1] stored", (pc: TappedPc) => ({ best: 2, record: signedBy(pc.keys, [2, 1], TAPPED_RECORD_SEQ) })],
    ["best 1 stored", () => ({ best: 1 })],
  ] as const)("refuses a hello whose suite 2 offer the relay removed, with %s: a 4012 before any stream, and no store write", async (_, suite) => {
    let sentByPhone: string | undefined;
    const link = await connect({ pcSuites: [2, 1], editHello: (text) => stripOvis(sentByPhone = text), ...(suite ? { suite } : {}) });
    const refusal = await bounded(link.opening.then(() => undefined, (error: unknown) => error), 10_000, "the refused open");
    expect(refusal).toBeInstanceOf(SecurityOfferChangedError);
    expect(await bounded(link.tap.closed, 10_000, "the carrier's close")).toEqual({ by: "phone", code: OFFER_CHANGED_CLOSE });
    // the phone offered suite 2; the PC saw no suite 2 offer, answered classically, and stated the digest of what it saw,
    // which is not the digest of the hello the phone sent: that mismatch is the refusal
    expect(envelope(sentByPhone)).toHaveProperty("ovis.suites", [2, 1]);
    expect(envelope(link.tap.hello)).not.toHaveProperty("ovis");
    expect(envelope(link.tap.ready)).toHaveProperty("protected");
    expect(helloDigest(link.daemon)).toBe(digestOf(link.tap.hello));
    expect(helloDigest(link.daemon)).not.toBe(digestOf(sentByPhone));
    expect(link.read.every((type) => type === FrameType.HELLO || type === FrameType.AUTH)).toBe(true);
    expect(link.writes).toBe(0);
  });

  // (c)
  it("refuses a stripped offer whatever stale state the phone holds: a stored record with a higher seq over [1]", async () => {
    const link = await connect({
      pcSuites: [2, 1], editHello: stripOvis,
      suite: (pc) => ({ best: 1, record: signedBy(pc.keys, [1], TAPPED_RECORD_SEQ + 1) }),
      record: (pc) => signedBy(pc.keys, [2, 1], TAPPED_RECORD_SEQ),
    });
    expect(await bounded(link.opening.then(() => undefined, (error: unknown) => error), 10_000, "the refused open")).toBeInstanceOf(SecurityOfferChangedError);
    expect(await bounded(link.tap.closed, 10_000, "the carrier's close")).toEqual({ by: "phone", code: OFFER_CHANGED_CLOSE });
    expect(link.writes).toBe(0);
  });

  it("refuses a hello whose ovis.suites the relay cut to [1]: the PC answers classically, and the phone closes with 4012", async () => {
    const dropTwo = (text: string): string => { const hello = JSON.parse(text) as { ovis: Record<string, unknown> }; return JSON.stringify({ ...hello, ovis: { ...hello.ovis, suites: [1] } }); };
    const link = await connect({ pcSuites: [2, 1], editHello: dropTwo });
    expect(await bounded(link.opening.then(() => undefined, (error: unknown) => error), 10_000, "the refused open")).toBeInstanceOf(SecurityOfferChangedError);
    expect(await bounded(link.tap.closed, 10_000, "the carrier's close")).toEqual({ by: "phone", code: OFFER_CHANGED_CLOSE });
    expect(envelope(link.tap.ready)).toHaveProperty("protected");
    expect(link.writes).toBe(0);
  });

  // (f)
  it("connects on suite 1 to a PC whose owner turned suite 2 off: pc_suite_off once, best drops to 1, the next connection shows nothing", async () => {
    const log = warnings();
    const keys = generateKeyPair();
    const key = `${deriveServerId(keys.publicKey)} ${exportPublicKey(keys.publicKey)}`;
    const store = keyedStore();
    store.values.set(key, { best: 2, record: signedBy(keys, [2, 1], TAPPED_RECORD_SEQ - 1) });
    const first = await connect({ pcSuites: [1], keys, suites: store.suites });
    const channel = await first.opened();
    expect(envelope(first.tap.hello)).toHaveProperty("ovis");
    expect(envelope(first.tap.ready)).not.toHaveProperty("ovis");
    expect(first.notices).toEqual(["pc_suite_off"]);
    expect(channel.security).toEqual({ suite: 1, notice: "pc_suite_off" });
    // shown, so it is gone from the history (writes: the observation, the retired id, this)
    await bounded(store.written(3), 10_000, "the write that marks it shown");
    expect(withoutIds(store.values.get(key))).toEqual({ best: 1, record: signedBy(keys, [1], TAPPED_RECORD_SEQ) });
    const next = await connect({ pcSuites: [1], keys, suites: store.suites });
    expect((await next.opened()).security).toEqual({ suite: 1 });
    expect(next.notices).toEqual([]);
    expect(log().filter((line) => line.includes("pc_suite_off"))).toHaveLength(1);
  });

  it("reads the PC's suites once per connection, as the hello arrives, for the selection and the record", async () => {
    const readings: (readonly number[])[] = [[2, 1], [1]];
    let reads = 0;
    const link = await connect({ pcSuites: () => readings[reads++]! });
    const channel = await link.opened();
    expect(reads).toBe(1);
    expect(channel.security).toEqual({ suite: 2 });
    expect(link.saved?.suite?.record?.suites).toEqual([2, 1]);
  });

  // (g)
  it("connects on suite 1 with no refusal and no notice when the phone leaves suite 2 out of its hello", async () => {
    const log = warnings();
    const link = await connect({ pcSuites: [2, 1], noHybrid: true, suite: (pc) => ({ best: 2, record: signedBy(pc.keys, [2, 1], TAPPED_RECORD_SEQ) }) });
    const channel = await link.opened();
    expect(envelope(link.tap.hello)).not.toHaveProperty("ovis");
    expect(envelope(link.tap.ready)).toHaveProperty("protected");
    expect(channel.security).toEqual({ suite: 1 });
    expect(link.notices).toEqual([]);
    expect(withoutIds(link.saved?.suite)).toEqual({ best: 2, record: signedBy(link.pc.keys, [2, 1], TAPPED_RECORD_SEQ) });
    expect(log()).toEqual([]);
  });

  // (h)
  it("connects on suite 1 with no refusal when the phone's hello carries a later ovis.v: the PC reads it as absent", async () => {
    const stringify = JSON.stringify;
    // the phone's own hello says v 3, before the wrapper keeps its bytes: as a later client would write it
    const later = spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: [never?, never?]) => {
      const hello = value as { type?: unknown; ovis?: Record<string, unknown> } | null;
      return stringify(hello?.type === "e2ee_hello" && hello.ovis ? { ...hello, ovis: { ...hello.ovis, v: 3 } } : value, ...rest);
    }) as typeof JSON.stringify);
    cleanup.push(() => later.mockRestore());
    const link = await connect({ pcSuites: [2, 1] });
    const channel = await link.opened();
    expect(envelope(link.tap.hello)).toHaveProperty("ovis.v", 3);
    expect(envelope(link.tap.ready)).toHaveProperty("protected");
    expect(channel.security).toEqual({ suite: 1 });
    expect(link.tap.ended).toBeUndefined();
  });

  // (e)
  it("connects on suite 1 with pc_older to a PC rolled back to v0.5.16 on the same identity, and on suite 2 again once it is updated, with no new pairing", async () => {
    const log = warnings();
    const commit = RELAY_COMPAT_TAGS.find(([tag]) => tag === "v0.5.16")![1];
    const tree = await tagTree("v0.5.16", commit, ["server/relay/test-helpers.ts"]);
    cleanup.push(() => tree.remove());
    const old = {
      helpers: await import(join(tree.root, "server/relay/test-helpers.ts")) as { relayFixture(serveOnly: boolean, options: { stateDir: string }): { readonly app: { readonly port: number; readonly context: { readonly services: unknown }; stop(): void | Promise<void> } } },
      session: await import(join(tree.root, "server/relay/session.ts")) as { RelaySession: new (options: Record<string, unknown>) => { receive(data: string | ArrayBuffer): void } },
      e2ee: await import(join(tree.root, "shared/relay-e2ee.ts")) as Pick<typeof import("../../../packages/mux/relay-e2ee.ts"), "openDaemonSecureChannel">,
    };
    // one state directory, so both releases read the same devices.json: the phone is paired once, on the new PC
    const stateDir = mkdtempSync(join(tmpdir(), "ovis-relay-rollback-"));
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const keys = generateKeyPair();
    const serverId = deriveServerId(keys.publicKey);
    const offer: RelayOffer = { v: 1, server_id: serverId, server_public_key: exportPublicKey(keys.publicKey), relay: "wss://relay.ovis.example" };
    const store = memoryDeviceStore();
    const sessionOptions = { serverId, minSupportedClient: "0.4.20", routingOverhead: 0, maxWireMessageBytes: 64 * 1024 };
    // each host is stopped by the test before the next opens the shared directory, and by cleanup if the test fails first
    const stopOnce = (app: { stop(): void | Promise<void> }) => {
      let stopped: Promise<void> | undefined;
      const stop = (): Promise<void> => (stopped ??= Promise.resolve(app.stop()));
      cleanup.push(stop);
      return stop;
    };
    const newPc = () => {
      const fixture = relayFixture(false, { stateDir });
      const services = fixture.app.context.services;
      return { fixture, stop: stopOnce(fixture.app), open: (carrier: ReturnType<typeof relayCarrier>) => relayPc(
        (deliver) => openDaemonSecureChannel(carrier.pc, { daemonKeyPair: keys, suites: () => [2, 1], events: { onmessage: deliver } }),
        (channel) => new RelaySession({ channel, services, port: fixture.app.port, serverVersion: "0.5.17", ...sessionOptions,
          suiteRecord: (suites) => signedBy(keys, suites, TAPPED_RECORD_SEQ) })) };
    };
    const signIn = async (open: (carrier: ReturnType<typeof relayCarrier>) => Promise<unknown>) => {
      const carrier = relayCarrier();
      cleanup.push(() => carrier.close());
      const [channel] = await bounded(Promise.all([openRelayChannel(offer, { store, socket: () => carrier.socket }), open(carrier)]), 10_000, "the sign-in");
      cleanup.push(() => channel.close());
      // what this connection saw of the PC's suites, and any notice it brings, is in the history once this settles
      await bounded(channel.historySaved!, 10_000, "the suite history's write");
      carrier.close();
      return channel;
    };

    const updated = newPc();
    const device = await relayDevice(updated.fixture);
    await store.update(serverId, () => ({ server_id: serverId, device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey,
      label: "Phone", server_public_key: offer.server_public_key, relay: offer.relay }));
    const before = await signIn(updated.open);
    expect(before.security).toEqual({ suite: 2 });
    await updated.stop();

    const rolledBack = old.helpers.relayFixture(false, { stateDir });
    const stopRolledBack = stopOnce(rolledBack.app);
    const oldServices = rolledBack.app.context.services;
    const during = await signIn((carrier) => relayPc(
      (deliver) => old.e2ee.openDaemonSecureChannel(carrier.pc, { daemonKeyPair: keys, events: { onmessage: deliver } }),
      (channel) => new old.session.RelaySession({ channel, services: oldServices, port: rolledBack.app.port, serverVersion: "0.5.16", ...sessionOptions })));
    expect(during.security).toEqual({ suite: 1, notice: "pc_older" });
    expect((await store.get(serverId))?.suite?.best).toBe(2);
    expect(log().filter((line) => line.includes("pc_older"))).toHaveLength(1);
    await stopRolledBack();

    const again = newPc();
    const after = await signIn(again.open);
    expect(after.security).toEqual({ suite: 2 });
    expect(after.device.device_id).toBe(device.id);
    expect([before.device.device_id, during.device.device_id]).toEqual([device.id, device.id]);
  }, 60_000);
});
