import { describe, expect, it, spyOn } from "bun:test";
import { randomFillSync } from "node:crypto";
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { pipePair, type Pipe } from "./memory-pipe.test-helpers.ts";
import {
  answerTag, deriveGeneration, deriveMacKeys, deriveResumeRoot, encodeResumeAnswer, encodeResumeRefusal, encodeResumeRequest,
  MAX_RESUME_COUNT, MAX_RESUME_GENERATION, parseResumeAnswer, parseResumeRefusal, parseResumeRequest, requestTag,
  RESUME_STALE_GENERATION, RESUME_UNKNOWN_SESSION, ResumeCandidates, ResumeClient, ResumeTrafficKeys,
  type RandomBytes, type ResumeAcceptance, type ResumeAttempt, type ResumeTake,
} from "./resume-keys.ts";
import { exportPublicKey, generateKeyPair, openClientSecureChannel, openDaemonSecureChannel, type Transport } from "./vendor/paseo-e2ee/e2ee.ts";
import { openKeyedSecureChannel } from "./vendor/paseo-e2ee/secure-channel.ts";
import { createNoiseInitiator, createNoiseResponder, type NoiseHandshake } from "./vendor/paseo-e2ee/noise/index.ts";
import { CipherState } from "./vendor/paseo-e2ee/noise/cipher-state.ts";
import { SymmetricState } from "./vendor/paseo-e2ee/noise/symmetric-state.ts";
import { decodeProtectedRecord, encodeProtectedRecord } from "./vendor/paseo-e2ee/protected-records.ts";
import fixture from "./vendor/paseo-e2ee/noise/fixtures/nk-25519-chachapoly-sha256.json";

// Every frozen value below was computed for this test by an independent implementation (Python's hmac and hashlib,
// RFC 5869 HKDF, and an RFC 7748 X25519 for the Noise split), not by the code under test.

const range = (from: number, length = 32): Uint8Array => Uint8Array.from({ length }, (_, i) => from + i);
const flipped = (bytes: Uint8Array): Uint8Array => {
  const out = bytes.slice();
  out[0] = (out[0] ?? 0) ^ 1;
  return out;
};
const isZero = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);
const hex = bytesToHex;

// every hook and cancellation case holds on the hybrid suite 2 (NKhfs) as on NK: its split hands the resume key over the same way
for (const suite of [1, 2] as const) describe(`the split's third output (suite ${suite})`, () => {
  const hybrid = suite === 2;
  /** The client's handshakes: NK's, and NKhfs's beside it when it offers suite 2. */
  const clientHandshakes = hybrid ? 2 : 1;
  const vector = fixture.vectors[0]!;
  const keyPair = (secret: string) => ({ secretKey: hexToBytes(secret), publicKey: x25519.getPublicKey(hexToBytes(secret)) });

  // the frozen vector is NK's
  if (suite === 1) it("is HKDF output 3 of the final chaining key, the same on both ends, beside upstream's two transport keys", () => {
    const initiator = createNoiseInitiator({ remoteStatic: hexToBytes(vector.init_remote_static), prologue: hexToBytes(vector.init_prologue),
      ephemeral: keyPair(vector.init_ephemeral) });
    const responder = createNoiseResponder({ localStatic: keyPair(vector.resp_static), prologue: hexToBytes(vector.resp_prologue),
      ephemeral: keyPair(vector.resp_ephemeral) });
    responder.readMessage(initiator.writeMessage(hexToBytes(vector.messages[0]!.payload)));
    initiator.readMessage(responder.writeMessage(hexToBytes(vector.messages[1]!.payload)));
    const client = initiator.split();
    const daemon = responder.split();
    expect(hex(client.resume)).toBe("7f06e3090e2747c0ec0cd272859f3f7f947c3ecc11a7e92568e91cb5b53096c8");
    expect(daemon.resume).toEqual(client.resume);
    // Outputs 1 and 2 are untouched: the vector's first transport message still comes out of the initiator's send key.
    const third = vector.messages[2]!;
    expect(hex(client.send.encryptWithAd(new Uint8Array(0), hexToBytes(third.payload)))).toBe(third.ciphertext);
  });

  it("reaches onResumeKey on both ends of a protected channel, and a keyed channel counts each direction from nonce 0", async () => {
    const [clientPipe, daemonPipe] = pipePair();
    const keys = generateKeyPair();
    const taken: { client?: Uint8Array; daemon?: Uint8Array } = {};
    const opened = Promise.withResolvers<void>();
    const daemon = openDaemonSecureChannel(daemonPipe, { daemonKeyPair: keys, minimumMode: "protected", hybrid, onResumeKey: (key) => { taken.daemon = key; } });
    await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected", hybrid,
      onResumeKey: (key) => { taken.client = key; }, events: { onopen: () => opened.resolve() } });
    await opened.promise;
    await daemon;
    expect(taken.client?.byteLength).toBe(32);
    expect(taken.daemon).toEqual(taken.client!);
    expect(isZero(taken.client!)).toBe(false);

    const c2h = range(0xa0);
    const h2c = range(0xc0);
    const [clientCarrier, pcCarrier] = pipePair();
    const wire: (string | ArrayBuffer)[] = [];
    const deliver = clientCarrier.send.bind(clientCarrier);
    clientCarrier.send = (data) => { wire.push(data); deliver(data); };
    const atPc: ArrayBuffer[] = [];
    const atClient: ArrayBuffer[] = [];
    const client = openKeyedSecureChannel(clientCarrier, { role: "client", sendKey: c2h.slice(), receiveKey: h2c.slice(), binaryCiphertext: true,
      events: { onmessage: (data) => { if (typeof data !== "string") atClient.push(data); } } });
    const pc = openKeyedSecureChannel(pcCarrier, { role: "daemon", sendKey: h2c.slice(), receiveKey: c2h.slice(), binaryCiphertext: true,
      events: { onmessage: (data) => { if (typeof data !== "string") atPc.push(data); } } });
    client.enableRekey(64);
    pc.enableRekey(64);
    for (let i = 0; i < 70; i++) await client.send(Uint8Array.of(i).buffer);
    await pc.send(Uint8Array.of(200).buffer);
    expect(atPc.map((data) => new Uint8Array(data)[0])).toEqual(Array.from({ length: 70 }, (_, i) => i));
    expect(atClient.map((data) => new Uint8Array(data)[0])).toEqual([200]);
    expect(client.epochs()).toEqual({ send: 1, receive: 0 });
    // The first record on the carrier is record 0 under K_c2h itself.
    const fresh = new CipherState();
    fresh.initializeKey(c2h.slice());
    expect(decodeProtectedRecord(new Uint8Array(wire[0] as ArrayBuffer), fresh).data).toEqual(Uint8Array.of(0));
  });

  /** The three outputs of one Noise split, as the arrays the split made: both transport keys and the resume key. */
  type Split = { send: Uint8Array; receive: Uint8Array; resume: Uint8Array };
  const zeroed = ({ send, receive, resume }: Split): boolean[] => [isZero(resume), isZero(send), isZero(receive)];

  /** Runs `body` while every Noise split is recorded. */
  async function recordingSplits(body: (splits: Split[]) => Promise<void>): Promise<void> {
    const splits: Split[] = [];
    const split = SymmetricState.prototype.split;
    const spy = spyOn(SymmetricState.prototype, "split").mockImplementation(function (this: SymmetricState) {
      const out = split.call(this);
      splits.push({ send: out[0]["k"]!, receive: out[1]["k"]!, resume: out[2] });
      return out;
    });
    try {
      await body(splits);
    } finally {
      spy.mockRestore();
    }
  }

  type Hook = (key: Uint8Array) => undefined;

  async function handshake(hooks: { client?: Hook; daemon?: Hook }) {
    const [clientPipe, daemonPipe] = pipePair();
    const keys = generateKeyPair();
    const daemon = openDaemonSecureChannel(daemonPipe, { daemonKeyPair: keys, minimumMode: "protected", hybrid, ...(hooks.daemon && { onResumeKey: hooks.daemon }) });
    daemon.catch(() => {});
    const client = await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected", hybrid,
      ...(hooks.client && { onResumeKey: hooks.client }) });
    return { client, daemon, clientPipe };
  }

  /**
   * `pipe` as a transport whose sends go through `send` when given, which may settle later, as a bare transport's may.
   * `handled` keeps each promise a message handler returns, so a test can wait until an opener is done with a message.
   */
  function through(pipe: Pipe, send?: (data: string | ArrayBuffer) => Promise<void>): { transport: Transport; handled: Promise<unknown>[] } {
    const handled: Promise<unknown>[] = [];
    const transport: Transport = {
      send: send ?? ((data) => { pipe.send(data); }),
      close: (code, reason) => { pipe.close(code, reason); },
      get onmessage() { return pipe.onmessage; },
      set onmessage(handler) {
        pipe.onmessage = handler && ((message) => {
          const result: unknown = handler(message);
          if (result instanceof Promise) handled.push(result);
        });
      },
      get onclose() { return pipe.onclose; },
      set onclose(handler) { pipe.onclose = handler; },
      get onerror() { return pipe.onerror; },
      set onerror(handler) { pipe.onerror = handler; },
    };
    return { transport, handled };
  }

  /** What one side's Noise handshake holds once it wrote its message: its ephemeral secret and its symmetric state. */
  type Held = { initiator: boolean; ephemeral: Uint8Array; symmetric: SymmetricState };

  /** Runs `body` while every Noise handshake's secrets are recorded as it writes its message. */
  async function recordingHandshakes(body: (held: Held[]) => Promise<void>): Promise<void> {
    const held: Held[] = [];
    const proto = Object.getPrototypeOf(createNoiseResponder({ localStatic: generateKeyPair(), prologue: new Uint8Array(0) })) as NoiseHandshake;
    const write = proto.writeMessage;
    const spy = spyOn(proto, "writeMessage").mockImplementation(function (this: NoiseHandshake, payload: Uint8Array) {
      const out = write.call(this, payload);
      const state = this as unknown as { initiator: boolean; e: { secretKey: Uint8Array }; symmetric: SymmetricState };
      held.push({ initiator: state.initiator, ephemeral: state.e.secretKey, symmetric: state.symmetric });
      return out;
    });
    try {
      await body(held);
    } finally {
      spy.mockRestore();
    }
  }
  const live = ({ ephemeral, symmetric }: Held): boolean[] => [!isZero(ephemeral), !isZero(symmetric["ck"]), symmetric.cipher.hasKey()];

  it("zeroes the resume key at the split when no hook takes it", async () => {
    await recordingSplits(async (splits) => {
      const { client, daemon } = await handshake({});
      await daemon;
      expect(client.isOpen()).toBe(true);
      expect(splits.map(zeroed)).toEqual([[true, false, false], [true, false, false]]);
    });
  });

  it("zeroes the resume key and both transport states when the PC's hook throws, and the PC refuses the hello", async () => {
    await recordingSplits(async (splits) => {
      const { daemon, clientPipe } = await handshake({ daemon: () => { throw new Error("hook failed"); } });
      await expect(daemon).rejects.toThrow("hook failed");
      // The client, with no hook, zeroed its key and keeps its live keys; the PC zeroed all three.
      expect(splits.map(zeroed).sort()).toEqual([[true, false, false], [true, true, true]]);
      clientPipe.close();
    });
  });

  it("zeroes the resume key and both transport states when the client's hook throws, and the client closes 4002", async () => {
    await recordingSplits(async (splits) => {
      const taken: Uint8Array[] = [];
      const { client, clientPipe, daemon } = await handshake({ daemon: (key) => { taken.push(key); }, client: () => { throw new Error("hook failed"); } });
      expect([client.isOpen(), clientPipe.closedWith]).toEqual([false, 4002]);
      // The in-memory pipe closes the PC's end while its ready is being sent, so the PC never splits.
      await expect(daemon).rejects.toThrow("Connection closed during handshake");
      expect([taken, splits.map(zeroed)]).toEqual([[], [[true, true, true]]]);
    });
  });

  it("zeroes the resume key and both transport states when the PC's hook is async, and the PC refuses the hello", async () => {
    await recordingSplits(async (splits) => {
      // A JavaScript caller, or a cast, can pass an async callback; its promise would let the open go on unawaited.
      const later = (async () => {}) as unknown as Hook;
      const { daemon, clientPipe } = await handshake({ daemon: later });
      await expect(daemon).rejects.toThrow("onResumeKey must take the key synchronously");
      expect(splits.map(zeroed).sort()).toEqual([[true, false, false], [true, true, true]]);
      clientPipe.close();
    });
  });

  it("never opens a client whose hook closes it, and clears the transport states it would have used", async () => {
    await recordingSplits(async (splits) => {
      const [clientPipe, daemonPipe] = pipePair();
      const keys = generateKeyPair();
      // The ready waits until the client exists, so its hook can close it.
      const ready = Promise.withResolvers<void>();
      const { transport: daemonEnd } = through(daemonPipe, async (data) => { await ready.promise; daemonPipe.send(data); });
      const daemon = openDaemonSecureChannel(daemonEnd, { daemonKeyPair: keys, minimumMode: "protected", hybrid });
      const events: string[] = [];
      const box: { client?: Awaited<ReturnType<typeof openClientSecureChannel>> } = {};
      box.client = await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected", hybrid,
        onResumeKey: () => { events.push("hook"); box.client!.close(); }, events: { onopen: () => events.push("open") } });
      ready.resolve();
      await expect(daemon).rejects.toThrow("Connection closed during handshake");
      expect(events).toEqual(["hook"]);
      expect([box.client.isOpen(), clientPipe.closedWith]).toEqual([false, 1000]);
      // The client's split, the first: its hook owns the resume key, and both transport states are cleared.
      expect(zeroed(splits[0]!)).toEqual([false, true, true]);
    });
  });

  it("hands the PC no resume key when the transport closed while its ready was being sent, and destroys its handshake", async () => {
    await recordingHandshakes(async (held) => recordingSplits(async (splits) => {
      const [clientPipe, daemonPipe] = pipePair();
      const keys = generateKeyPair();
      // A send that settles only when told, as a bare transport's may, even after the transport closed.
      const release = Promise.withResolvers<void>();
      // Boxed: a promise resolved with a promise would wait for it.
      const readySent = Promise.withResolvers<{ sent: Promise<void> }>();
      const { transport: daemonEnd, handled } = through(daemonPipe, () => {
        readySent.resolve({ sent: release.promise });
        return release.promise;
      });
      const taken: Uint8Array[] = [];
      const opened: string[] = [];
      const daemon = openDaemonSecureChannel(daemonEnd, { daemonKeyPair: keys, minimumMode: "protected", hybrid,
        onResumeKey: (key) => { taken.push(key); }, events: { onopen: () => opened.push("daemon") } });
      daemon.catch(() => {});
      await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected", hybrid });
      const { sent } = await readySent.promise;
      clientPipe.close();
      await expect(daemon).rejects.toThrow("Connection closed during handshake");
      expect(handled).toHaveLength(1);
      // Destroyed at the close itself, before the send settles.
      expect(held.filter((one) => !one.initiator).map(live)).toEqual([[false, false, false]]);
      release.resolve();
      await sent;
      await Promise.all(handled);
      expect([taken, opened, splits.length]).toEqual([[], [], 0]);
      // The PC's ephemeral secret, chaining key and handshake cipher are gone.
      expect(held.filter((one) => !one.initiator).map(live)).toEqual([[false, false, false]]);
    }));
  });

  it("destroys the client's handshake when a bad ready arrives: its ephemeral secret, chaining key and handshake cipher are gone", async () => {
    await recordingHandshakes(async (held) => {
      const [clientPipe, daemonPipe] = pipePair();
      const hellos: string[] = [];
      daemonPipe.onmessage = ({ data }) => { if (typeof data === "string") hellos.push(data); };
      const client = await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(generateKeyPair().publicKey),
        minimumMode: "protected", hybrid });
      const hello = JSON.parse(hellos[0]!) as { protected: { v: number } };
      expect(held.map(live)).toEqual(Array(clientHandshakes).fill([true, true, true]));
      // A ready of the hello's suite whose Noise message is three bytes: reading it fails and the client closes.
      daemonPipe.send(badReady(hello.protected.v));
      expect([client.isOpen(), clientPipe.closedWith !== undefined]).toEqual([false, true]);
      expect(held.map(live)).toEqual(Array(clientHandshakes).fill([false, false, false]));
    });
  });

  /** A ready answering the hello's suite, `protected` for NK and `ovis` for NKhfs, whose Noise message is three bytes. */
  const badReady = (v: number): string => JSON.stringify(hybrid
    ? { type: "e2ee_ready", ovis: { v: 2, suite: 2, m2: "AAAA" } }
    : { type: "e2ee_ready", protected: { v, message: "AAAA" } });

  type ClientEvents = NonNullable<Parameters<typeof openClientSecureChannel>[1]["events"]>;

  /** Runs `body` while every interval armed and cleared is recorded; the real timers are still made and cleared. */
  async function recordingIntervals(body: (intervals: { armed: unknown[]; cleared: unknown[] }) => Promise<void>): Promise<void> {
    const intervals = { armed: [] as unknown[], cleared: [] as unknown[] };
    const arm = globalThis.setInterval;
    const disarm = globalThis.clearInterval;
    const armSpy = spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, ms?: number) => {
      const timer = arm(handler, ms);
      intervals.armed.push(timer);
      return timer;
    }) as unknown as typeof setInterval);
    const disarmSpy = spyOn(globalThis, "clearInterval").mockImplementation(((timer: Parameters<typeof clearInterval>[0]) => {
      intervals.cleared.push(timer);
      disarm(timer);
    }) as unknown as typeof clearInterval);
    try {
      await body(intervals);
    } finally {
      armSpy.mockRestore();
      disarmSpy.mockRestore();
    }
  }

  /**
   * A handshaking client whose PC is the test, on a transport whose close only calls `close`: by default it is
   * recorded and reaches nobody, as a carrier's close may not be reported at once. `badReady` fails the handshake.
   */
  async function clientOnLateClose(events: ClientEvents, close?: () => void) {
    const [clientPipe, daemonPipe] = pipePair();
    const hellos: string[] = [];
    daemonPipe.onmessage = ({ data }) => { if (typeof data === "string") hellos.push(data); };
    const closes: (number | undefined)[] = [];
    const { transport } = through(clientPipe);
    transport.close = close ?? ((code) => { closes.push(code); });
    const client = await openClientSecureChannel(transport, { daemonPublicKeyB64: exportPublicKey(generateKeyPair().publicKey),
      minimumMode: "protected", hybrid, events });
    const { v } = (JSON.parse(hellos[0]!) as { protected: { v: number } }).protected;
    return { client, transport, daemonPipe, closes, badReady: badReady(v) };
  }

  it("E-12: ends a handshaking client at its transport's error: reported once, handshake destroyed, no retry left", async () => {
    await recordingIntervals(async (intervals) => recordingHandshakes(async (held) => {
      const errors: string[] = [];
      const { client, transport } = await clientOnLateClose({ onerror: (error) => { errors.push(error.message); } });
      transport.onerror?.(new Error("socket failed"));
      expect([client.isOpen(), errors]).toEqual([false, ["socket failed"]]);
      expect(held.map(live)).toEqual(Array(clientHandshakes).fill([false, false, false]));
      expect(intervals.armed).toHaveLength(1);
      expect(intervals.cleared).toEqual(intervals.armed);
    }));
  });

  it("E-12: closes a PC channel whose onopen throws: the open rejects, the transport is closed and both transport states are cleared", async () => {
    await recordingSplits(async (splits) => {
      const [clientPipe, daemonPipe] = pipePair();
      const keys = generateKeyPair();
      const daemon = openDaemonSecureChannel(daemonPipe, { daemonKeyPair: keys, minimumMode: "protected", hybrid,
        events: { onopen: () => { throw new Error("onopen failed"); } } });
      daemon.catch(() => {});
      await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected", hybrid });
      await expect(daemon).rejects.toThrow("onopen failed");
      expect(daemonPipe.closedWith).toBeDefined();
      // The PC's split, after the client's: no hook, so its resume key was zeroed at once; both transport states now too.
      expect(splits).toHaveLength(2);
      expect(zeroed(splits[1]!)).toEqual([true, true, true]);
    });
  });

  it("E-12: observes the promise an async PC hook returns, so its rejection is never left unhandled, and refuses the hello", async () => {
    let observed = false;
    const later = (() => {
      // Never settles: only whether the open attached a rejection handler is read.
      const promise = new Promise<void>(() => {});
      const then = promise.then.bind(promise);
      void Object.defineProperty(promise, "then", { value: (...args: Parameters<typeof then>) => { if (args[1]) observed = true; return then(...args); } });
      return promise;
    }) as unknown as Hook;
    const { daemon, clientPipe } = await handshake({ daemon: later });
    await expect(daemon).rejects.toThrow("onResumeKey must take the key synchronously");
    expect(observed).toBe(true);
    clientPipe.close();
  });

  if (suite === 1) it("E-12: a protected channel that fails is closed before its transport's close runs, and tells its close callbacks after it", () => {
    const seen: unknown[] = [];
    const box: { channel?: ReturnType<typeof openKeyedSecureChannel> } = {};
    const transport: Transport = { send: () => {}, close: () => { seen.push(["transport close", box.channel!.isOpen()]); },
      onmessage: null, onclose: null, onerror: null };
    box.channel = openKeyedSecureChannel(transport, { role: "daemon", sendKey: range(0x10), receiveKey: range(0x30), binaryCiphertext: true });
    box.channel.onClose(() => { seen.push(["closed", box.channel!.isOpen()]); });
    // A record that fails authentication.
    transport.onmessage?.({ data: new Uint8Array(64).buffer, isBinary: true });
    expect(seen).toEqual([["transport close", false], ["closed", false]]);
  });

  it("ends a client whose onerror throws on a bad ready: handshake destroyed, close requested, no retry left", async () => {
    await recordingIntervals(async (intervals) => recordingHandshakes(async (held) => {
      const { client, daemonPipe, closes, badReady } = await clientOnLateClose({ onerror: () => { throw new Error("onerror failed"); } });
      expect(() => { daemonPipe.send(badReady); }).toThrow("onerror failed");
      expect([client.isOpen(), closes.length]).toEqual([false, 1]);
      expect(held.map(live)).toEqual(Array(clientHandshakes).fill([false, false, false]));
      expect(intervals.armed).toHaveLength(1);
      expect(intervals.cleared).toEqual(intervals.armed);
    }));
  });

  it("ends a client whose onclose throws on a close it receives: handshake destroyed, no retry left", async () => {
    await recordingIntervals(async (intervals) => recordingHandshakes(async (held) => {
      const { client, daemonPipe } = await clientOnLateClose({ onclose: () => { throw new Error("onclose failed"); } });
      expect(() => { daemonPipe.close(); }).toThrow("onclose failed");
      expect(client.isOpen()).toBe(false);
      expect(held.map(live)).toEqual(Array(clientHandshakes).fill([false, false, false]));
      expect(intervals.armed).toHaveLength(1);
      expect(intervals.cleared).toEqual(intervals.armed);
    }));
  });

  it("ends a client closed before its split even when the transport's close throws: handshake destroyed, no retry left", async () => {
    await recordingIntervals(async (intervals) => recordingHandshakes(async (held) => {
      const { client } = await clientOnLateClose({}, () => { throw new Error("close failed"); });
      expect(() => { client.close(); }).toThrow("close failed");
      expect(client.isOpen()).toBe(false);
      expect(held.map(live)).toEqual(Array(clientHandshakes).fill([false, false, false]));
      expect(intervals.armed).toHaveLength(1);
      expect(intervals.cleared).toEqual(intervals.armed);
    }));
  });

  it("installs nothing when the PC's hook asks its transport to close and the close is reported later: no keys, no open", async () => {
    await recordingSplits(async (splits) => {
      const [clientPipe, daemonPipe] = pipePair();
      const keys = generateKeyPair();
      const { transport: daemonEnd, handled } = through(daemonPipe);
      const requested: (number | undefined)[] = [];
      daemonEnd.close = (code) => { requested.push(code); };
      const opened: string[] = [];
      const daemon = openDaemonSecureChannel(daemonEnd, { daemonKeyPair: keys, minimumMode: "protected", hybrid,
        onResumeKey: () => { daemonEnd.close(); }, events: { onopen: () => opened.push("daemon") } });
      daemon.catch(() => {});
      await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected", hybrid });
      await expect(daemon).rejects.toThrow("handshake ended while its resume key was handed over");
      expect(handled).toHaveLength(1);
      await Promise.all(handled);
      expect([opened, requested]).toEqual([[], [undefined]]);
      // The PC's split, after the client's: its hook owns the resume key, and both transport states are cleared.
      expect(splits).toHaveLength(2);
      expect(zeroed(splits[1]!)).toEqual([false, true, true]);
      // The close is reported only now, with nothing installed for it to clear.
      daemonPipe.close();
    });
  });

  it("installs nothing when the PC's hook closes its transport: no open, and both transport states cleared", async () => {
    await recordingSplits(async (splits) => {
      const [clientPipe, daemonPipe] = pipePair();
      const keys = generateKeyPair();
      const { transport: daemonEnd, handled } = through(daemonPipe);
      const opened: string[] = [];
      const daemon = openDaemonSecureChannel(daemonEnd, { daemonKeyPair: keys, minimumMode: "protected", hybrid,
        onResumeKey: () => { daemonEnd.close(); }, events: { onopen: () => opened.push("daemon") } });
      daemon.catch(() => {});
      await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected", hybrid });
      await expect(daemon).rejects.toThrow("Connection closed during handshake");
      expect(handled).toHaveLength(1);
      await Promise.all(handled);
      expect(opened).toEqual([]);
      // The PC's split, after the client's: its hook owns the resume key, and both transport states are cleared.
      expect(splits).toHaveLength(2);
      expect(zeroed(splits[1]!)).toEqual([false, true, true]);
    });
  });
});

type Output = "secret" | "rid" | "request" | "answer" | "c2h" | "h2c" | "next" | "requestTag" | "answerTag";

interface Inputs {
  ask: Uint8Array;
  bind: Uint8Array;
  gen: number;
  clientNonce: Uint8Array;
  pcNonce: Uint8Array;
  request: [bigint, bigint];
  answer: [bigint, bigint];
  secret?: Uint8Array;
  rid?: Uint8Array;
}

const BASELINE: Inputs = {
  ask: range(0x00), bind: range(0x20), gen: 3, clientNonce: range(0x40), pcNonce: range(0x60), request: [1841n, 977n], answer: [975n, 1850n],
};

const KNOWN: Record<Output, string> = {
  secret: "9a9c3b4676377bc7ee9af6e5a0a5f7f19a293d065a9c2aa4de90c52e777d97b3",
  rid: "81c7247506affe0c41d1c9a9fa11fd83",
  request: "69408e4d91b1984ce065d46142a3d432eb1edefe20a6905bf57eb14107a0a5e6",
  answer: "162c432cc0129fdcd5e46a22b4e82a810975b3869d86a5e77288d2d38e5bea06",
  c2h: "2f96c874c4313ec1299008241e9f17ffec3107c28628df40ad6948a5e51afced",
  h2c: "e0b083f9040f69af71eeb3f019e0f4a835e676cc357e47dabe410d901cc20e45",
  next: "da6b5486671187038e0669f1598bbe5fbdc033bd4b06bb6a75039fd871106fb6",
  requestTag: "65c59515d05f464902c2e6f108d70215a10e67211be8930d3e7c1e39ab48f0c7",
  answerTag: "222fea45f8fd2dce2ad4ac451fbc65b73ec1b451cc61d9a9700ec8d7a08e6cec",
};

/** One input changed at a time, with every output that must change and its value; every other output must not change. */
const VARIANTS: Record<string, [Partial<Inputs>, Partial<Record<Output, string>>]> = {
  ask: [{ ask: flipped(BASELINE.ask) }, {
    secret: "a02a436cd0b4aebd08bbac80eefa900ec85982b9c046b8598815619bd133c2c6", rid: "970a5fa7573405f0dbbfdc1e8d86be83",
    request: "6cd2167ca9d2c0b07f079c4b4bb90c2677e87962d5e3eb796e3efcf625c0e22d", answer: "02303e0833932eb4b37d4169d4d61753e416fd62df66f477c172c603efc34d30",
    c2h: "c8948b9933aee6bb7e62adb13d7b71ad2c9e431fe51604de19e448ea7781bb82", h2c: "d849e6b4ae9a404502ee08b2f8805c47f7ddec09df81780563d50871df4b5651",
    next: "32319948170ad0fcb2965d53543a6b1fe584b21ac329f48e2d89a832ad10e7d1",
    requestTag: "5cbb593e7622fddfa049417207e79c751a8973f8c4439d21be138fcc5e297b14", answerTag: "58950d7bb42c5bb0d0874b08eff5eaebf594e4e9712157257d256053e38fd1e8",
  }],
  bind: [{ bind: flipped(BASELINE.bind) }, {
    secret: "c70c2fd198424df1662d2e9ef88104f152f53329eb9a827d81976e934d494280", rid: "ea6335d02528eb17903e3380c1d7d7a7",
    request: "96bfc83a0317e8f4575a266be66b1d7e3d4ec4e3423d3bbd7278faedfbdb7ef7", answer: "9e1e3ee6fe1936c420ad1608daf8753dcba0fb7f0a81cb68a56520d29b79c26f",
    c2h: "5fb4b536444a0cd3972623f8b0ebdd5dfd1fcb84a361a5489b08c577bdba5a43", h2c: "80e2984b4ba19e83c99f8eedda5add2f6de1ad2010f5d0e8bb9515356dff6188",
    next: "96d3aed3b5b95cc170ddd1bc7a721495720fb8c3500847367af7218ac2138433",
    requestTag: "3bdc08780185ce687acaba0415bffd4ae83ab006a865f68156142f584ba1600b", answerTag: "ba9c1db535d799634a2c364eb364dcb13809f72d038c7b4d932659e563305d80",
  }],
  secret: [{ secret: flipped(hexToBytes(KNOWN.secret)), rid: hexToBytes(KNOWN.rid) }, {
    secret: "9b9c3b4676377bc7ee9af6e5a0a5f7f19a293d065a9c2aa4de90c52e777d97b3",
    request: "94859d2f9cfe9621ff789f8d43d667ae6d6c8127a211393610d5346dab62acd0", answer: "17dc4ad13dc2492829e364bb6f959feec42bccd12eb6b99d85a411387eae7b8c",
    c2h: "7b8281301a7b1fcdd25eecc7a0315a978f7d3e1b0ca8a5924573790606f9b6f4", h2c: "da7a6cecc958b685ff420e358f3da5b2acc3713630e4935ca8254e91a0cd427f",
    next: "0a4930ce78e51b43ff53f91fdf0aa0fd67c6a2aa307a55ec989e17f8320089da",
    requestTag: "de1548ee2c257997c9f3074a5f4c62955cd25f9da352384678bcc91955b6df43", answerTag: "e44c9ed9a7d67bb7f6f219668651c4077682c995080d669b757f3b3352948f4f",
  }],
  rid: [{ secret: hexToBytes(KNOWN.secret), rid: flipped(hexToBytes(KNOWN.rid)) }, {
    rid: "80c7247506affe0c41d1c9a9fa11fd83",
    requestTag: "8005ada82b798b0878db4f6176b9c530ad6dbfce05f432167de6382031a04fe1", answerTag: "ec6a60832bc88d8dcac12cf3b7a87600ead6255ec8c1565a0847072ae617de40",
  }],
  gen: [{ gen: 4 }, {
    c2h: "6aebb4293e826ea29f0331b1362778a42e9192710d7be085ef4574222d3682a0", h2c: "841435ed84cf0ecd83091feb7805752fcd3d3a5dae9140808dd5db82ff660696",
    next: "cb8d438234150665600ba48dc8bfe931f6e8928c52662f62ccc2032ef00e9da1",
    requestTag: "0ce8c724dcd70ad92063d58ae53259beec93ef3c646354249335dac1bebc8b44", answerTag: "5ed6a45dd6206bd7ab031b9ccd1766c4094c233339fc957eb37e43286604d67f",
  }],
  clientNonce: [{ clientNonce: flipped(BASELINE.clientNonce) }, {
    c2h: "b2ce5f2502ffe65c51d4ad6b7a9fdb0aefe7e81533ddfca25d73f0d5d6a039bd", h2c: "ff29e5bb572c99d4b2eb86cde4525134b271778c0ecc726a58d8c549086f4ef8",
    next: "9471051e1eaa3c265e7d25ad2a167bd74f452e7988691d5bd608283846f00163",
    requestTag: "63f419b785115e40ef0c9433259c5c211d979438669b6bbe7506723c9779cac4", answerTag: "c091a8856cd1b051fdadb5b5539d2ddcbf4364159afe24c3631ab268abd122b9",
  }],
  pcNonce: [{ pcNonce: flipped(BASELINE.pcNonce) }, {
    c2h: "e8f0efa1e04d8b3967e62cb9be94a474a5684ef8a0b44c0a7215909ccc735887", h2c: "0f036ca4458caa5d5eee65cc7d622dda43abd84947bc62c852055e2ec115a9c2",
    next: "e4ab4901db0cb8ad618acfe2f7356355d7ca965c0b59aaeef5af77687cbb9ed3",
    answerTag: "10bc17732caf17249c39eb28907818a2dd4eb0e6e6cb8050a2f5a1da14b98aba",
  }],
  requestReceived: [{ request: [1842n, 977n] }, { requestTag: "6d63484eb17c8459fce0dea7d41cee6ee80e2f99f1916afcf53f20ef7e55e8e5" }],
  requestSubmitted: [{ request: [1841n, 978n] }, { requestTag: "c535ade5ce377c2bef0b99220c3bd9b777fca840045679a77b8fa7c5b511e756" }],
  answerReceived: [{ answer: [976n, 1850n] }, { answerTag: "f4c6591acfa0f935672e619b76909f72e564bf01bcde17b80c369ff4d982b15b" }],
  answerSubmitted: [{ answer: [975n, 1851n] }, { answerTag: "a9bfd06082ae3daed0d3c0b0e71d7d9c2f509bd13b0529621dd7334715fe2373" }],
};

function schedule(inputs: Inputs): Record<Output, string> {
  const root = deriveResumeRoot(inputs.ask.slice(), inputs.bind);
  const secret = inputs.secret ?? root.secret;
  const rid = inputs.rid ?? root.rid;
  const macs = deriveMacKeys(secret);
  const keys = deriveGeneration(secret, inputs.gen, inputs.clientNonce, inputs.pcNonce);
  return {
    secret: hex(secret), rid: hex(rid), request: hex(macs.request), answer: hex(macs.answer), c2h: hex(keys.c2h), h2c: hex(keys.h2c), next: hex(keys.next),
    requestTag: hex(requestTag(macs.request, rid, inputs.gen, inputs.clientNonce, ...inputs.request)),
    answerTag: hex(answerTag(macs.answer, rid, inputs.gen, inputs.clientNonce, inputs.pcNonce, ...inputs.answer)),
  };
}

describe("the key schedule", () => {
  it("gives the known answers for every derivation and both tags", () => {
    expect(schedule(BASELINE)).toEqual(KNOWN);
  });

  it.each(Object.keys(VARIANTS))("changes exactly the outputs that read %s", (name) => {
    const [change, changed] = VARIANTS[name]!;
    const expected = { ...KNOWN, ...changed };
    expect(schedule({ ...BASELINE, ...change })).toEqual(expected);
    for (const output of Object.keys(changed) as Output[]) expect(changed[output]).not.toBe(KNOWN[output]);
  });

  it("never uses one key in both directions, and zeroes the split's key it reads", () => {
    const ask = BASELINE.ask.slice();
    deriveResumeRoot(ask, BASELINE.bind);
    expect(isZero(ask)).toBe(true);
    expect(KNOWN.c2h).not.toBe(KNOWN.h2c);
  });

  it("tags the byte layout of each message, and a request tag never stands for an answer tag", () => {
    const kreq = hexToBytes(KNOWN.request);
    const kans = hexToBytes(KNOWN.answer);
    const requestBody = hexToBytes("0081c7247506affe0c41d1c9a9fa11fd8300000003404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f"
      + "000000000000073100000000000003d1");
    const answerBody = hexToBytes("0081c7247506affe0c41d1c9a9fa11fd8300000003404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f"
      + "606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f00000000000003cf000000000000073a");
    expect(hex(hmac(sha256, kreq, concatBytes(utf8ToBytes("ovis-e2ee/resume/1 request"), requestBody)))).toBe(KNOWN.requestTag);
    expect(hex(hmac(sha256, kans, concatBytes(utf8ToBytes("ovis-e2ee/resume/1 answer"), answerBody)))).toBe(KNOWN.answerTag);
    // The labels swapped under one key give other tags.
    expect(hex(hmac(sha256, kreq, concatBytes(utf8ToBytes("ovis-e2ee/resume/1 answer"), requestBody)))).not.toBe(KNOWN.requestTag);
    expect(hex(hmac(sha256, kans, concatBytes(utf8ToBytes("ovis-e2ee/resume/1 request"), answerBody)))).not.toBe(KNOWN.answerTag);
  });
});

const REQUEST = {
  rid: hexToBytes(KNOWN.rid), gen: 3, nonce: BASELINE.clientNonce, received: 1841n, submitted: 977n, tag: hexToBytes(KNOWN.requestTag),
};

describe("the messages", () => {
  const request = JSON.parse(encodeResumeRequest(REQUEST)) as Record<string, unknown>;
  const edited = (change: Record<string, unknown>, drop?: string): string => {
    const copy: Record<string, unknown> = { ...request, ...change };
    if (drop) delete copy[drop];
    return JSON.stringify(copy);
  };
  const strayBits = (text: unknown): string => `${String(text).slice(0, -1)}B`;

  it("writes the request's fields in order, with the lengths of the wire, and reads them back", () => {
    expect(Object.keys(request)).toEqual(["type", "v", "rid", "gen", "nonce", "received", "submitted", "tag"]);
    expect([String(request["rid"]).length, String(request["nonce"]).length, String(request["tag"]).length]).toEqual([22, 43, 43]);
    expect(parseResumeRequest(encodeResumeRequest(REQUEST))).toEqual(REQUEST);
    const answer = { gen: 3, nonce: BASELINE.pcNonce, received: 975n, submitted: 1850n, tag: hexToBytes(KNOWN.answerTag) };
    expect(Object.keys(JSON.parse(encodeResumeAnswer(answer)) as object)).toEqual(["type", "v", "gen", "nonce", "received", "submitted", "tag"]);
    expect(parseResumeAnswer(encodeResumeAnswer(answer))).toEqual(answer);
  });

  it("reads each count as an exact 64-bit integer, never through a floating-point number", () => {
    expect(parseResumeRequest(edited({ received: "18446744073709551615", submitted: "9007199254740993" }))).toMatchObject(
      { received: MAX_RESUME_COUNT, submitted: 9007199254740993n });
    expect(parseResumeRequest(edited({ received: "0" }))?.received).toBe(0n);
    expect(parseResumeRequest(edited({ gen: MAX_RESUME_GENERATION }))?.gen).toBe(MAX_RESUME_GENERATION);
  });

  it.each([
    ["an extra field", edited({ extra: 1 })], ["a missing tag", edited({}, "tag")], ["another type", edited({ type: "e2ee_hello" })],
    ["v 2", edited({ v: 2 })], ["v as text", edited({ v: "1" })],
    ["a padded rid", edited({ rid: `${String(request["rid"])}==` })], ["a rid in base64", edited({ rid: `+${String(request["rid"]).slice(1)}` })],
    ["a short rid", edited({ rid: String(request["rid"]).slice(1) })], ["a rid with stray bits", edited({ rid: strayBits(request["rid"]) })],
    ["a nonce with stray bits", edited({ nonce: strayBits(request["nonce"]) })], ["a long nonce", edited({ nonce: `${String(request["nonce"])}A` })],
    ["a short tag", edited({ tag: String(request["tag"]).slice(2) })],
    ["gen 0", edited({ gen: 0 })], ["gen 2^32", edited({ gen: 2 ** 32 })], ["gen 1.5", edited({ gen: 1.5 })], ["gen as text", edited({ gen: "3" })],
    ["a signed count", edited({ received: "-1" })], ["a plus sign", edited({ received: "+1" })], ["a leading zero", edited({ received: "01" })],
    ["a decimal point", edited({ received: "1.0" })], ["an exponent", edited({ received: "1e3" })], ["a space", edited({ submitted: " 1" })],
    ["an empty count", edited({ submitted: "" })], ["2^64", edited({ received: "18446744073709551616" })], ["a count as a number", edited({ received: 5 })],
    ["not JSON", "{"], ["an array", "[]"], ["null", "null"],
  ])("refuses a request with %s", (_, text) => {
    expect(parseResumeRequest(text)).toBeNull();
  });

  it("reads ordinary JSON spacing, and refuses a member given twice in each of the three messages, even with the same value", () => {
    const answer = encodeResumeAnswer({ gen: 3, nonce: BASELINE.pcNonce, received: 975n, submitted: 1850n, tag: hexToBytes(KNOWN.answerTag) });
    const refusal = encodeResumeRefusal(RESUME_STALE_GENERATION);
    expect(parseResumeRequest(JSON.stringify(request, null, 2))).toEqual(REQUEST);
    const twice = (text: string, member: string): string => text.replace("{", `{${member},`);
    expect(JSON.parse(twice(encodeResumeRequest(REQUEST), "\"gen\":3"))).toMatchObject({ gen: 3 });
    expect(parseResumeRequest(twice(encodeResumeRequest(REQUEST), "\"gen\":3"))).toBeNull();
    expect(parseResumeRequest(twice(encodeResumeRequest(REQUEST), "\"tag\":\"x\""))).toBeNull();
    expect(parseResumeAnswer(twice(answer, "\"received\":\"1\""))).toBeNull();
    expect(parseResumeRefusal(twice(refusal, "\"code\":4011"))).toBeNull();
  });

  it.each([
    ["a gen that rounds to an integer", "gen", "4294967294.99999999999", 4294967295],
    ["a gen with a zero fraction", "gen", "3.0000000000000001", 3],
    ["a gen with an exponent", "gen", "3e0", 3],
    ["v with a fraction", "v", "1.0", 1],
  ])("refuses %s, which JSON.parse reads as an integer", (_, member, token, rounded) => {
    const text = encodeResumeRequest(REQUEST).replace(new RegExp(`"${member}":[0-9]+`), `"${member}":${token}`);
    expect((JSON.parse(text) as Record<string, unknown>)[member]).toBe(rounded);
    expect(parseResumeRequest(text)).toBeNull();
  });

  it("refuses a refusal code written with a fraction", () => {
    expect(parseResumeRefusal(encodeResumeRefusal(RESUME_STALE_GENERATION).replace("4010", "4010.0"))).toBeNull();
  });

  it("refuses an answer that is not exactly one, and a refusal whose code and reason do not belong together", () => {
    const answer = JSON.parse(encodeResumeAnswer({ gen: 3, nonce: BASELINE.pcNonce, received: 975n, submitted: 1850n, tag: hexToBytes(KNOWN.answerTag) })) as Record<string, unknown>;
    expect(parseResumeAnswer(JSON.stringify({ ...answer, rid: request["rid"] }))).toBeNull();
    expect(parseResumeAnswer(JSON.stringify({ ...answer, received: "0975" }))).toBeNull();
    expect(parseResumeAnswer(JSON.stringify({ ...answer, type: "e2ee_resume" }))).toBeNull();
    expect(parseResumeRefusal(encodeResumeRefusal(RESUME_STALE_GENERATION))).toBe(RESUME_STALE_GENERATION);
    expect(JSON.parse(encodeResumeRefusal(RESUME_UNKNOWN_SESSION))).toEqual({ type: "e2ee_resume_refused", v: 1, code: 4011, reason: "unknown_session" });
    expect(parseResumeRefusal(JSON.stringify({ type: "e2ee_resume_refused", v: 1, code: 4010, reason: "unknown_session" }))).toBeNull();
    expect(parseResumeRefusal(JSON.stringify({ type: "e2ee_resume_refused", v: 1, code: 4012, reason: "stale_generation" }))).toBeNull();
  });
});

/** The client's counts and the PC's, consistent with each other. */
const CLIENT = { acknowledged: 15n, received: 10n, submitted: 20n };
const PC = { acknowledged: 8n, received: 18n, submitted: 10n };

/** A random source whose draws are distinct and recorded. */
function source(seed: number) {
  const drawn: Uint8Array[] = [];
  const random = (length: number): Uint8Array => {
    const out = Uint8Array.from({ length }, (_, i) => (seed + 31 * drawn.length + i) & 0xff);
    drawn.push(out.slice());
    return out;
  };
  return { random, drawn };
}

function session() {
  const pcRandom = source(0x80);
  const pc = ResumeCandidates.fromHandshake(range(0x00), range(0x20), pcRandom.random);
  const client = ResumeClient.fromHandshake(range(0x00), range(0x20), source(0x10).random);
  return { pc, client, pcDraws: pcRandom.drawn };
}

function accepted(result: ResumeAcceptance) {
  if (result.kind !== "accepted") throw new Error(`refused with ${result.code}`);
  return result;
}

function resumed(take: ResumeTake): ResumeTrafficKeys {
  if (take.kind !== "resumed") throw new Error(`refused: ${take.reason}`);
  return take.keys;
}

const next = (client: ResumeClient): ResumeAttempt => {
  const attempt = client.attempt();
  if (!attempt) throw new Error("no attempt left");
  return attempt;
};

const held = (secret: { secret: Uint8Array; macs: { request: Uint8Array; answer: Uint8Array } } | null): Uint8Array[] =>
  secret ? [secret.secret, secret.macs.request, secret.macs.answer] : [];

/** The keys a handle carries, derived again from the secret the request verified under and the two messages. */
function expectedKeys(base: Uint8Array, request: string, answer: string): { c2h: Uint8Array; h2c: Uint8Array } {
  const { gen, nonce } = parseResumeRequest(request)!;
  const { c2h, h2c, next } = deriveGeneration(base, gen, nonce, parseResumeAnswer(answer)!.nonce);
  next.fill(0);
  return { c2h, h2c };
}

/** Runs `body` and gives the bytes of every array zeroed meanwhile, as they were just before. */
function zeroedDuring(body: () => void): Set<string> {
  const zeroed = new Set<string>();
  const fill = Uint8Array.prototype.fill;
  const spy = spyOn(Uint8Array.prototype, "fill").mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) {
    if (value === 0) zeroed.add(hex(this));
    return fill.call(this, value, start, end);
  });
  try {
    body();
  } finally {
    spy.mockRestore();
  }
  return zeroed;
}

/** Opens both ends of a carrier on the two key pairs and sends one record each way; each end lists what it read. */
async function talk(clientKeys: ResumeTrafficKeys, pcKeys: ResumeTrafficKeys) {
  const [clientPipe, pcPipe] = pipePair();
  const read: { client: number[]; pc: number[] } = { client: [], pc: [] };
  const first = (data: string | ArrayBuffer): number => (typeof data === "string" ? -1 : new Uint8Array(data)[0] ?? -1);
  const client = clientKeys.open(clientPipe, { role: "client", binaryCiphertext: true,
    events: { onmessage: (data) => { read.client.push(first(data)); } } });
  const pc = pcKeys.open(pcPipe, { role: "daemon", binaryCiphertext: true,
    events: { onmessage: (data) => { read.pc.push(first(data)); } } });
  await client.send(Uint8Array.of(1).buffer);
  await pc.send(Uint8Array.of(2).buffer);
  return { client, pc, clientPipe, pcPipe, read };
}

/**
 * A session whose first resume was accepted and taken: the PC's and the client's key handles, not opened yet, and the
 * keys they carry, derived again.
 */
function resumedOnce() {
  const { pc, client } = session();
  const lane = next(client).lane(CLIENT);
  const base = held(pc["base"])[0]!.slice();
  const accept = accepted(pc.accept(lane.request, PC));
  const expected = expectedKeys(base, lane.request, accept.resume.answer);
  return { pc, client, accept, expected, keys: resumed(lane.take(accept.resume.answer, CLIENT)) };
}

/** A session whose PC random source runs a callback, once, when it is next asked for bytes. */
function sessionWithDrawHook() {
  let hook: (() => void) | null = null;
  const draws = source(0x80);
  const pc = ResumeCandidates.fromHandshake(range(0x00), range(0x20), (length) => {
    const run = hook;
    hook = null;
    run?.();
    return draws.random(length);
  });
  const client = ResumeClient.fromHandshake(range(0x00), range(0x20), source(0x10).random);
  return { pc, client, beforeNextDraw: (run: () => void) => { hook = run; } };
}

/** A transport whose `onclose` setter keeps the callback and then runs `onBind`, and which counts its closes. */
function binding(onBind: () => void) {
  let onclose: Transport["onclose"] = null;
  return {
    onmessage: null as Transport["onmessage"], onerror: null as Transport["onerror"], closes: 0,
    get onclose(): Transport["onclose"] { return onclose; },
    set onclose(callback: Transport["onclose"]) { onclose = callback; onBind(); },
    send: () => {},
    close() { this.closes++; },
  };
}

/** The first record the other end sends under `key`, as a carrier hands it over. */
function firstRecord(key: Uint8Array): { data: ArrayBuffer; isBinary: true } {
  const state = new CipherState();
  state.initializeKey(key.slice());
  const record = encodeProtectedRecord("binary", Uint8Array.of(7), state);
  return { data: record.buffer.slice(record.byteOffset, record.byteOffset + record.byteLength) as ArrayBuffer, isBinary: true };
}

/** The cipher states a protected channel holds now. */
const states = (channel: object): { sender: CipherState; receiver: CipherState } => channel as { sender: CipherState; receiver: CipherState };

/** The key buffers a protected channel's cipher states use now. */
const inUse = (channel: object): Uint8Array[] => [states(channel).sender["k"]!, states(channel).receiver["k"]!];

describe("the PC's candidates and the client's step", () => {
  it("accepts a request on its lane, and both ends get the same two keys, one per direction", async () => {
    const { pc, client } = session();
    expect(pc.rid).toEqual(client.rid);
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    expect([accept.under, accept.resume.gen, pc.accepted]).toEqual(["base", 1, 1]);
    const keys = resumed(lane.take(accept.resume.answer, CLIENT));
    const carrier = await talk(keys, accept.resume.keys);
    expect(carrier.read).toEqual({ client: [2], pc: [1] });
    const [send, receive] = inUse(carrier.client);
    expect(send).not.toEqual(receive);
    expect(pc.confirm(accept.resume)).toBe(true);
  });

  it("never confirms a retired carrier: both candidates and accepted stay, and a newer request still settles", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    resumed(lane.take(accept.resume.answer, CLIENT));
    const base = held(pc["base"]);
    const pending = held(pc["pending"]);
    const values = [...base, ...pending].map(hex);
    accept.resume.retire();
    expect(pc.confirm(accept.resume)).toBe(false);
    expect([...held(pc["base"]), ...held(pc["pending"])]).toEqual([...base, ...pending]);
    expect([...base, ...pending].map(hex)).toEqual(values);
    expect(pc.accepted).toBe(1);
    expect(accepted(pc.accept(next(client).lane(CLIENT).request, PC)).under).toBe("pending");
  });

  it("reply lost: the client's next attempt is tagged under the base, and the PC settles on it", async () => {
    const { pc, client } = session();
    const first = next(client).lane(CLIENT);
    accepted(pc.accept(first.request, PC));
    const second = next(client).lane(CLIENT);
    const retry = accepted(pc.accept(second.request, PC));
    expect([retry.under, pc.accepted]).toEqual(["base", 2]);
    const keys = resumed(second.take(retry.resume.answer, CLIENT));
    expect((await talk(keys, retry.resume.keys)).read).toEqual({ client: [2], pc: [1] });
    expect(pc.confirm(retry.resume)).toBe(true);
    expect(() => first.take(retry.resume.answer, CLIENT)).toThrow("not the current resume attempt");
  });

  it("confirmation lost: the client ratcheted, its next attempt is tagged under the pending candidate, and the PC settles on that", async () => {
    const { pc, client } = session();
    const first = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(first.request, PC));
    resumed(first.take(accept.resume.answer, CLIENT));
    const second = next(client).lane(CLIENT);
    const retry = accepted(pc.accept(second.request, PC));
    expect([retry.under, pc.accepted]).toEqual(["pending", 2]);
    expect((await talk(resumed(second.take(retry.resume.answer, CLIENT)), retry.resume.keys)).read).toEqual({ client: [2], pc: [1] });
    expect(pc.confirm(retry.resume)).toBe(true);
  });

  it("answers 4010 to an authenticated old request while its secret is held, and 4011 once that secret is erased, changing nothing either way", () => {
    const { pc, client } = session();
    const older = next(client).lane(CLIENT);
    const newer = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(newer.request, PC));
    for (const text of [newer.request, older.request]) {
      expect(pc.accept(text, PC)).toEqual({ kind: "refused", code: RESUME_STALE_GENERATION, text: encodeResumeRefusal(RESUME_STALE_GENERATION), ended: false });
      expect(pc.accepted).toBe(2);
      expect(accept.resume.repeat(newer.request)).toBe(accept.resume.answer);
    }
    resumed(newer.take(accept.resume.answer, CLIENT));
    expect(pc.confirm(accept.resume)).toBe(true);
    for (const text of [newer.request, older.request]) {
      expect(pc.accept(text, PC)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION, ended: false });
      expect(pc.accepted).toBe(2);
    }
    expect(accepted(pc.accept(next(client).lane(CLIENT).request, PC)).under).toBe("base");
  });

  it("answers 4011 to a bad tag far above accepted, another session's id, a malformed text and any request after the end", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const forged = parseResumeRequest(lane.request)!;
    const other = ResumeClient.fromHandshake(flipped(range(0x00)), range(0x20));
    for (const text of [encodeResumeRequest({ ...forged, gen: 1000 }), next(other).lane(CLIENT).request, "{}", lane.request.replace("e2ee_resume", "e2ee_hello")]) {
      expect(pc.accept(text, PC)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION, ended: false });
    }
    expect(pc.accepted).toBe(0);
    pc.end();
    expect(pc.accept(lane.request, PC)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION });
  });

  it("ends the session on a valid tag with impossible counts", () => {
    const { pc, client } = session();
    const lane = next(client).lane({ received: PC.submitted + 1n, submitted: CLIENT.submitted });
    expect(pc.accept(lane.request, PC)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION, ended: true });
    expect(pc.ended).toBe(true);
    expect(pc.accept(next(client).lane(CLIENT).request, PC)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION });
  });

  it("repeats the cached answer for the same request bytes with no nonce, no derivation and no transition", () => {
    const { pc, client, pcDraws } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    const base = held(pc["base"]);
    const pending = held(pc["pending"]);
    expect(accept.resume.repeat(lane.request)).toBe(accept.resume.answer);
    expect(accept.resume.repeat(lane.request.replace("\"gen\":1", "\"gen\":2"))).toBeNull();
    expect([pcDraws.length, pc.accepted]).toEqual([1, 1]);
    expect(held(pc["base"])).toEqual(base);
    expect(held(pc["pending"])).toEqual(pending);
    // Given the answer twice, the client installs once.
    resumed(lane.take(accept.resume.answer, CLIENT));
    expect(() => lane.take(accept.resume.answer, CLIENT)).toThrow("resume attempt already took an answer");
    pc.confirm(accept.resume);
    expect(accept.resume.repeat(lane.request)).toBeNull();
  });

  it("takes an answer only on its own lane: a copied answer fails the lane's nonce and changes nothing", () => {
    const { pc, client } = session();
    const attempt = next(client);
    const relay = attempt.lane(CLIENT);
    const direct = attempt.lane(CLIENT);
    const accept = accepted(pc.accept(relay.request, PC));
    expect(pc.accept(direct.request, PC)).toMatchObject({ code: RESUME_STALE_GENERATION });
    expect(direct.take(accept.resume.answer, CLIENT)).toEqual({ kind: "refused", reason: "tag" });
    // A request tag offered as the answer's tag is refused the same way.
    const asAnswer = encodeResumeAnswer({ ...parseResumeAnswer(accept.resume.answer)!, tag: parseResumeRequest(relay.request)!.tag });
    expect(relay.take(asAnswer, CLIENT)).toEqual({ kind: "refused", reason: "tag" });
    expect(relay.take(accept.resume.answer, { ...CLIENT, acknowledged: PC.received + 1n })).toEqual({ kind: "refused", reason: "counts" });
    resumed(relay.take(accept.resume.answer, CLIENT));
    expect(() => direct.take(accept.resume.answer, CLIENT)).toThrow("resume attempt already took an answer");
    expect(() => attempt.lane(CLIENT)).toThrow("resume attempt already took an answer");
  });

  it("opens a key handle once, and a wipe after a rekey lets the channel go, then closes it and zeroes the keys it used", async () => {
    const { accept, keys } = resumedOnce();
    const carrier = await talk(keys, accept.resume.keys);
    const [again] = pipePair();
    expect(() => keys.open(again, { role: "client", binaryCiphertext: true })).toThrow("resume keys already installed or wiped");
    expect(() => accept.resume.keys.open(again, { role: "daemon", binaryCiphertext: true })).toThrow("resume keys already installed or wiped");
    carrier.client.enableRekey(64);
    carrier.pc.enableRekey(64);
    for (let i = 0; i < 70; i++) await carrier.client.send(Uint8Array.of(i).buffer);
    expect(carrier.client.epochs().send).toBe(1);
    const keysInUse = inUse(carrier.client);
    expect(keysInUse.some(isZero)).toBe(false);
    // The handle lets the channel go before closing it: wiping again from a close callback closes nothing twice.
    let closes = 0;
    const close = carrier.clientPipe.close.bind(carrier.clientPipe);
    carrier.clientPipe.close = (code, reason) => { closes++; close(code, reason); };
    carrier.client.onClose(() => keys.wipe());
    keys.wipe();
    expect(closes).toBe(1);
    expect(keysInUse.every(isZero)).toBe(true);
    expect([carrier.client.isOpen(), carrier.clientPipe.closedWith]).toEqual([false, 1000]);
    await expect(carrier.client.send(Uint8Array.of(0).buffer)).rejects.toThrow("Channel not open");
  });

  it("zeroes a key handle never opened when its carrier is given up, and never opens it afterwards", () => {
    const { keys, expected } = resumedOnce();
    const zeroed = zeroedDuring(() => keys.wipe());
    expect([zeroed.has(hex(expected.c2h)), zeroed.has(hex(expected.h2c))]).toEqual([true, true]);
    expect(() => keys.open(pipePair()[0], { role: "client", binaryCiphertext: true })).toThrow("resume keys already installed or wiped");
  });

  it("keeps its keys and its channel slot in fields nothing outside can read or set", () => {
    const { keys } = resumedOnce();
    expect(Object.keys(keys)).toEqual([]);
    expect(Object.getOwnPropertyNames(keys)).toEqual([]);
    expect((keys as unknown as Record<string, unknown>)["c2h"]).toBeUndefined();
  });

  it("reads the options before it takes the keys: a getter that throws leaves the handle whole", async () => {
    const { accept, keys } = resumedOnce();
    const options = { binaryCiphertext: true, get role(): "client" { throw new Error("no role"); } };
    expect(() => keys.open(pipePair()[0], options)).toThrow("no role");
    expect((await talk(keys, accept.resume.keys)).read).toEqual({ client: [2], pc: [1] });
  });

  it("reads the raw opener's options before it binds anything, and leaves the caller's keys alone when one throws", () => {
    const [transport] = pipePair();
    const sendKey = range(0xa0);
    const receiveKey = range(0xc0);
    expect(() => openKeyedSecureChannel(transport, { role: "client", sendKey, receiveKey, binaryCiphertext: true,
      get events(): never { throw new Error("no events"); } })).toThrow("no events");
    expect([isZero(sendKey), isZero(receiveKey), transport.onmessage]).toEqual([false, false, null]);
  });

  it("makes key handles only from a resume: no caller's arrays become one", () => {
    const forge = ResumeTrafficKeys as unknown as new (mint: symbol, c2h: Uint8Array, h2c: Uint8Array) => ResumeTrafficKeys;
    expect(() => new forge(Symbol("resume traffic keys"), range(0xa0), range(0xc0))).toThrow("resume traffic keys are made only by a resume");
  });

  it("zeroes both keys and leaves no channel when the transport refuses a callback, and the handle stays spent", () => {
    const { keys, expected } = resumedOnce();
    const delivered: unknown[] = [];
    const refusing = binding(() => { throw new Error("no close callback here"); });
    const zeroed = zeroedDuring(() => expect(() => keys.open(refusing, { role: "client", binaryCiphertext: true,
      events: { onmessage: (data) => { delivered.push(data); } } })).toThrow("no close callback here"));
    expect([zeroed.has(hex(expected.c2h)), zeroed.has(hex(expected.h2c))]).toEqual([true, true]);
    // The callback bound before the refusal belongs to a closed channel: a record the PC really sent delivers nothing.
    void refusing.onmessage?.(firstRecord(expected.h2c));
    expect(delivered).toEqual([]);
    expect(() => keys.open(pipePair()[0], { role: "client", binaryCiphertext: true })).toThrow("resume keys already installed or wiped");
  });

  it.each([
    ["ends the session", (pc: ResumeCandidates, newer: string) => { void newer; pc.end(); }],
    ["accepts a newer request", (pc: ResumeCandidates, newer: string) => { accepted(pc.accept(newer, PC)); }],
  ])("closes a channel whose carrier was retired while it bound its transport, by a setter that %s", (_, retire) => {
    const { pc, client, accept, expected } = resumedOnce();
    const newer = next(client).lane(CLIENT).request;
    const delivered: unknown[] = [];
    const transport = binding(() => retire(pc, newer));
    const zeroed = zeroedDuring(() => expect(() => accept.resume.keys.open(transport, { role: "daemon", binaryCiphertext: true,
      events: { onmessage: (data) => { delivered.push(data); } } })).toThrow("resume carrier retired while its channel opened"));
    expect([zeroed.has(hex(expected.c2h)), zeroed.has(hex(expected.h2c))]).toEqual([true, true]);
    expect(transport.closes).toBe(1);
    void transport.onmessage?.(firstRecord(expected.c2h));
    expect(delivered).toEqual([]);
  });

  it("stops an accept when closing the previous carrier ends the session, and leaves nothing of it", async () => {
    // the previous carrier is unconfirmed: a confirmed one was handed off and is not the candidates' to close
    const { pc, client, accept, keys } = resumedOnce();
    const carrier = await talk(keys, accept.resume.keys);
    const base = held(pc["base"]);
    carrier.pc.onClose(() => pc.end());
    const result = pc.accept(next(client).lane(CLIENT).request, PC);
    expect(result).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION, ended: true });
    expect([pc["base"], pc["pending"], pc["carrier"], pc.ended]).toEqual([null, null, null, true]);
    expect([...base, pc.rid].every(isZero)).toBe(true);
    expect(carrier.pc.isOpen()).toBe(false);
  });

  it("judges a request again when the random source ends the session during the draw", () => {
    const { pc, client, beforeNextDraw } = sessionWithDrawHook();
    const lane = next(client).lane(CLIENT);
    beforeNextDraw(() => pc.end());
    expect(pc.accept(lane.request, PC)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION, ended: true });
    expect([pc["base"], pc["pending"], pc["carrier"], pc.ended, pc.accepted]).toEqual([null, null, null, true, 0]);
  });

  it("judges a request again when the random source accepts a newer one during the draw", () => {
    const { pc, client, beforeNextDraw } = sessionWithDrawHook();
    const older = next(client).lane(CLIENT).request;
    const newer = next(client).lane(CLIENT).request;
    const seen: { inner?: ResumeAcceptance } = {};
    beforeNextDraw(() => { seen.inner = pc.accept(newer, PC); });
    expect(pc.accept(older, PC)).toMatchObject({ kind: "refused", code: RESUME_STALE_GENERATION });
    const inner = accepted(seen.inner!);
    expect([pc.accepted, pc["carrier"]]).toEqual([2, inner.resume]);
  });

  it("ends the session when the nonce draw throws: the active carrier is retired and both candidates are wiped", () => {
    const { pc, client, beforeNextDraw } = sessionWithDrawHook();
    const first = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(first.request, PC));
    const pcChannel = accept.resume.keys.open(pipePair()[1], { role: "daemon", binaryCiphertext: true });
    const arrays = [...held(pc["base"]), ...held(pc["pending"]), ...inUse(pcChannel)];
    beforeNextDraw(() => { throw new Error("no entropy"); });
    expect(() => pc.accept(next(client).lane(CLIENT).request, PC)).toThrow("no entropy");
    expect([pc.ended, pcChannel.isOpen(), accept.resume.repeat(first.request)]).toEqual([true, false, null]);
    expect(arrays.every(isZero)).toBe(true);
  });

  it("decides on the counts as they were when accept was called, even when the draw changes the caller's object", () => {
    const { pc, client, beforeNextDraw } = sessionWithDrawHook();
    const lane = next(client).lane(CLIENT);
    const own = { ...PC };
    // Read again after the draw, these counts would make the request impossible and the answer different.
    beforeNextDraw(() => { own.acknowledged = CLIENT.received + 5n; own.received = 99n; own.submitted = 99n; });
    const accept = accepted(pc.accept(lane.request, own));
    expect(parseResumeAnswer(accept.resume.answer)).toMatchObject({ received: PC.received, submitted: PC.submitted });
  });

  it("reads each count once: an accessor that would end the session on a second read never runs twice", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const reads = { acknowledged: 0, received: 0, submitted: 0 };
    const own = {
      get acknowledged() { reads.acknowledged++; return PC.acknowledged; },
      get received() { if (++reads.received > 1) pc.end(); return PC.received; },
      get submitted() { reads.submitted++; return PC.submitted; },
    };
    expect(accepted(pc.accept(lane.request, own)).under).toBe("base");
    expect(reads).toEqual({ acknowledged: 1, received: 1, submitted: 1 });
    expect([pc.ended, isZero(pc.rid)]).toEqual([false, false]);
  });

  it("refuses, and stays ended, when a count accessor ends the session as accept reads it", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const own = { ...PC, get received() { pc.end(); return PC.received; } };
    expect(pc.accept(lane.request, own)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION, ended: true });
    expect([pc.ended, pc["base"], pc["pending"]]).toEqual([true, null, null]);
  });

  it("drops undecrypted a record the transport hands over while binding, once a setter retired the carrier", () => {
    const { pc, accept, expected } = resumedOnce();
    const delivered: unknown[] = [];
    let drainQueued = (): void => {};
    const transport = binding(() => {
      pc.end();
      drainQueued();
    });
    drainQueued = () => { void transport.onmessage?.(firstRecord(expected.c2h)); };
    expect(() => accept.resume.keys.open(transport, { role: "daemon", binaryCiphertext: true,
      events: { onmessage: (data) => { delivered.push(data); } } })).toThrow("resume carrier retired while its channel opened");
    expect(delivered).toEqual([]);
  });

  it("stops an accept that a newer one, made while closing the previous carrier, superseded", async () => {
    // the previous carrier is unconfirmed: a confirmed one was handed off and is not the candidates' to close
    const { pc, client, accept, keys } = resumedOnce();
    const carrier = await talk(keys, accept.resume.keys);
    const older = next(client).lane(CLIENT).request;
    const newer = next(client).lane(CLIENT).request;
    const seen: { inner?: ResumeAcceptance } = {};
    carrier.pc.onClose(() => { seen.inner = pc.accept(newer, PC); });
    expect(pc.accept(older, PC)).toMatchObject({ kind: "refused", code: RESUME_STALE_GENERATION, ended: false });
    const inner = accepted(seen.inner!);
    expect(inner.under).toBe("base");
    expect([pc.accepted, pc["carrier"]]).toEqual([3, inner.resume]);
  });

  it("ends the session before closing its carrier, so a close callback that throws leaves nothing behind", async () => {
    const { pc, accept, keys } = resumedOnce();
    const carrier = await talk(keys, accept.resume.keys);
    const arrays = [...held(pc["base"]), ...held(pc["pending"]), pc.rid];
    carrier.pc.onClose(() => { throw new Error("close failed"); });
    expect(() => pc.end()).toThrow("close failed");
    expect(carrier.pcPipe.closedWith).toBe(1000);
    expect([pc["base"], pc["pending"], pc["carrier"], pc.ended]).toEqual([null, null, null, true]);
    expect(arrays.every(isZero)).toBe(true);
    expect(pc.accept("{}", PC)).toMatchObject({ kind: "refused", code: RESUME_UNKNOWN_SESSION });
  });

  it("returns no keys and installs nothing when a count getter ends the client and returns a valid count", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    const secret = held(client["held"]);
    const own = { ...CLIENT, get received() { client.end(); return CLIENT.received; } };
    expect(lane.take(accept.resume.answer, own)).toEqual({ kind: "refused", reason: "ended" });
    expect([client["held"], client.attempt()]).toEqual([null, null]);
    expect(secret.every(isZero)).toBe(true);
  });

  it("returns no second handle when a count getter takes the same answer first", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    const seen: { inner?: ResumeTake } = {};
    const own = { ...CLIENT, get received() { seen.inner ??= lane.take(accept.resume.answer, CLIENT); return CLIENT.received; } };
    expect(lane.take(accept.resume.answer, own)).toEqual({ kind: "refused", reason: "superseded" });
    expect(seen.inner?.kind).toBe("resumed");
    // One ratchet: the client holds exactly the PC's pending candidate.
    expect(held(client["held"])).toEqual(held(pc["pending"]));
  });

  it("ends the client when reading a count throws", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    const secret = held(client["held"]);
    const own = { ...CLIENT, get submitted(): bigint { throw new Error("no count"); } };
    expect(() => lane.take(accept.resume.answer, own)).toThrow("no count");
    expect([client["held"], client.attempt()]).toEqual([null, null]);
    expect(secret.every(isZero)).toBe(true);
  });

  it("signs and sends the same counts when a getter changes on its second read, and the PC accepts", () => {
    const { pc, client } = session();
    let reads = 0;
    const counts = { get received() { return reads++ === 0 ? CLIENT.received : CLIENT.received + 1n; }, submitted: CLIENT.submitted };
    const lane = next(client).lane(counts);
    expect(accepted(pc.accept(lane.request, PC)).under).toBe("base");
    expect(reads).toBe(1);
  });

  it("takes the counts from a class whose getters live on its prototype", () => {
    class Counts {
      get received(): bigint { return CLIENT.received; }
      get submitted(): bigint { return CLIENT.submitted; }
    }
    const { pc, client } = session();
    expect(accepted(pc.accept(next(client).lane(new Counts()).request, PC)).under).toBe("base");
  });

  it("keeps each lane's own nonce when the random source reuses one buffer, and only the accepted lane takes", () => {
    const scratch = new Uint8Array(32);
    let draws = 0;
    const reused = (length: number): Uint8Array => {
      expect(length).toBe(32);
      return scratch.fill(++draws);
    };
    const pc = ResumeCandidates.fromHandshake(range(0x00), range(0x20), source(0x80).random);
    const client = ResumeClient.fromHandshake(range(0x00), range(0x20), reused);
    const attempt = next(client);
    const first = attempt.lane(CLIENT);
    const second = attempt.lane(CLIENT);
    const accept = accepted(pc.accept(first.request, PC));
    expect(second.take(accept.resume.answer, CLIENT)).toEqual({ kind: "refused", reason: "tag" });
    expect(first.take(accept.resume.answer, CLIENT).kind).toBe("resumed");
  });

  it("keeps each lane's own nonce when the random source refills one Node Buffer, whose slice is a view", () => {
    const buffered = (): RandomBytes => {
      const scratch = Buffer.alloc(32);
      return (length) => {
        expect(length).toBe(32);
        return randomFillSync(scratch);
      };
    };
    const pc = ResumeCandidates.fromHandshake(range(0x00), range(0x20), buffered());
    const client = ResumeClient.fromHandshake(range(0x00), range(0x20), buffered());
    const attempt = next(client);
    const first = attempt.lane(CLIENT);
    const second = attempt.lane(CLIENT);
    expect(parseResumeRequest(first.request)!.nonce).not.toEqual(parseResumeRequest(second.request)!.nonce);
    const accept = accepted(pc.accept(first.request, PC));
    // The other lane refuses by its own nonce's tag and leaves the attempt unspent for the lane it belongs to.
    expect(second.take(accept.resume.answer, CLIENT)).toEqual({ kind: "refused", reason: "tag" });
    resumed(first.take(accept.resume.answer, CLIENT));
  });

  it("builds no request for an attempt that the random source replaced while drawing its nonce", () => {
    let hook: (() => void) | null = null;
    const draws = source(0x10);
    const client = ResumeClient.fromHandshake(range(0x00), range(0x20), (length) => {
      const run = hook;
      hook = null;
      run?.();
      return draws.random(length);
    });
    const attempt = next(client);
    hook = () => { client.attempt(); };
    expect(() => attempt.lane(CLIENT)).toThrow("not the current resume attempt");
  });

  it("never wraps the generation", () => {
    const { client } = session();
    client["lastGen"] = MAX_RESUME_GENERATION - 1;
    expect(next(client).gen).toBe(MAX_RESUME_GENERATION);
    expect(client.attempt()).toBeNull();
  });
});

describe("wipes", () => {
  it("zeroes the base at a confirmation and keeps the carrier's keys in use", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    const base = held(pc["base"]);
    const pending = held(pc["pending"]);
    const pcChannel = accept.resume.keys.open(pipePair()[1], { role: "daemon", binaryCiphertext: true });
    const carrierKeys = inUse(pcChannel);
    resumed(lane.take(accept.resume.answer, CLIENT));
    pc.confirm(accept.resume);
    expect(base.every(isZero)).toBe(true);
    expect(pending.some(isZero)).toBe(false);
    expect(held(pc["base"])).toEqual(pending);
    expect([pcChannel.isOpen(), carrierKeys.some(isZero)]).toEqual([true, false]);
  });

  it("zeroes the pending candidate and the retired carrier's keys at a newer request under the base", () => {
    const { pc, client } = session();
    const accept = accepted(pc.accept(next(client).lane(CLIENT).request, PC));
    const base = held(pc["base"]);
    const pending = held(pc["pending"]);
    const pcChannel = accept.resume.keys.open(pipePair()[1], { role: "daemon", binaryCiphertext: true });
    const carrierKeys = inUse(pcChannel);
    accepted(pc.accept(next(client).lane(CLIENT).request, PC));
    expect([...pending, ...carrierKeys].every(isZero)).toBe(true);
    expect(pcChannel.isOpen()).toBe(false);
    expect(base.some(isZero)).toBe(false);
  });

  it("zeroes the base and the retired carrier's keys at a newer request under the pending candidate", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    const base = held(pc["base"]);
    const pending = held(pc["pending"]);
    const carrierKeys = inUse(accept.resume.keys.open(pipePair()[1], { role: "daemon", binaryCiphertext: true }));
    resumed(lane.take(accept.resume.answer, CLIENT));
    accepted(pc.accept(next(client).lane(CLIENT).request, PC));
    expect([...base, ...carrierKeys].every(isZero)).toBe(true);
    expect(held(pc["base"])).toEqual(pending);
  });

  it("zeroes both candidates, every MAC key, the carrier's keys and the id at the end, the deadline's way out among them", () => {
    const { pc, client } = session();
    const accept = accepted(pc.accept(next(client).lane(CLIENT).request, PC));
    const carrierKeys = inUse(accept.resume.keys.open(pipePair()[1], { role: "daemon", binaryCiphertext: true }));
    const arrays = [...held(pc["base"]), ...held(pc["pending"]), ...carrierKeys, pc.rid];
    pc.end();
    expect(arrays.every(isZero)).toBe(true);
    expect(pc.ended).toBe(true);
  });

  it("hands a confirmed carrier off: end() after the handoff zeroes the secret, its MAC keys and the id, and leaves the live channel open until its owner retires it", async () => {
    const { pc, accept, keys } = resumedOnce();
    const carrier = await talk(keys, accept.resume.keys);
    expect(pc.confirm(accept.resume)).toBe(true);
    expect(pc["carrier"]).toBeNull();
    const secrets = [...held(pc["base"]), pc.rid];
    const live = inUse(carrier.pc);
    pc.end();
    expect(secrets.every(isZero)).toBe(true);
    expect([pc.ended, carrier.pc.isOpen(), live.some(isZero)]).toEqual([true, true, false]);
    accept.resume.retire();
    expect([carrier.pc.isOpen(), live.every(isZero)]).toEqual([false, true]);
  });

  it("before any handoff, end() still wipes the handle it holds: the unconfirmed carrier's channel closes and its keys read zero", async () => {
    const { pc, accept, keys } = resumedOnce();
    const carrier = await talk(keys, accept.resume.keys);
    const live = inUse(carrier.pc);
    pc.end();
    expect([carrier.pc.isOpen(), live.every(isZero), accept.resume.retired]).toEqual([false, true, true]);
  });

  it("zeroes what an accept derived when it throws half way, and ends the session", () => {
    const { pc, client, pcDraws } = session();
    const lane = next(client).lane(CLIENT);
    const request = parseResumeRequest(lane.request)!;
    const base = held(pc["base"]);
    const baseSecret = base[0]!.slice();
    // The PC's own count past 2^64-1 makes the answer fail after the keys and the new candidate were derived.
    const zeroed = zeroedDuring(() => expect(() => pc.accept(lane.request, { ...PC, submitted: 1n << 64n })).toThrow("count out of range"));
    const derived = deriveGeneration(baseSecret, 1, request.nonce, pcDraws[0]!);
    const macs = deriveMacKeys(derived.next.slice());
    for (const bytes of [derived.c2h, derived.h2c, derived.next, macs.request, macs.answer]) expect(zeroed.has(hex(bytes))).toBe(true);
    expect([...base, pc.rid].every(isZero)).toBe(true);
    expect(pc.ended).toBe(true);
  });

  it("zeroes the client's old secret when it takes an answer, its keys when the carrier is given up, and keeps the ratcheted secret", () => {
    const { pc, client } = session();
    const lane = next(client).lane(CLIENT);
    const accept = accepted(pc.accept(lane.request, PC));
    const old = held(client["held"]);
    const keys = resumed(lane.take(accept.resume.answer, CLIENT));
    expect(old.every(isZero)).toBe(true);
    const ratcheted = held(client["held"]);
    expect(ratcheted).toEqual(held(pc["pending"]));
    // A close and the deadline gate give up a provisional carrier the same way.
    const arrays = inUse(keys.open(pipePair()[0], { role: "client", binaryCiphertext: true }));
    keys.wipe();
    expect(arrays.every(isZero)).toBe(true);
    expect(ratcheted.some(isZero)).toBe(false);
    expect(accepted(pc.accept(next(client).lane(CLIENT).request, PC)).under).toBe("pending");
    client.end();
    expect([...ratcheted, client.rid].every(isZero)).toBe(true);
    expect(client.attempt()).toBeNull();
  });
});

describe("no key and nonce pair repeats", () => {
  it("across three resumes, a repeated request and answer, both loss schedules, a given-up carrier and a copied answer", async () => {
    const { pc, client } = session();
    const used = new Set<string>();
    let records = 0;
    const keysSeen = new Set<string>();
    /** Opens each end's keyed channel, as each end installs its keys, and logs the key and the nonce its cipher state sends under. */
    const carrier = (clientKeys: ResumeTrafficKeys, pcKeys: ResumeTrafficKeys) => {
      const sender = (keys: ResumeTrafficKeys, role: "client" | "daemon") => {
        const channel = keys.open(pipePair()[0], { role, binaryCiphertext: true });
        const { sender: state } = states(channel);
        const id = hex(state["k"]!);
        keysSeen.add(id);
        return async (count: number) => {
          for (let i = 0; i < count; i++) {
            used.add(`${id}:${state.nonce()}`);
            records++;
            await channel.send(`record ${records}`);
          }
        };
      };
      return { client: sender(clientKeys, "client"), pc: sender(pcKeys, "daemon") };
    };
    const resume = (lanes = 1) => {
      const attempt = next(client);
      const all = Array.from({ length: lanes }, () => attempt.lane(CLIENT));
      const accept = accepted(pc.accept(all[0]!.request, PC));
      for (const other of all.slice(1)) {
        expect(pc.accept(other.request, PC)).toMatchObject({ code: RESUME_STALE_GENERATION });
        expect(other.take(accept.resume.answer, CLIENT)).toEqual({ kind: "refused", reason: "tag" });
      }
      return { lane: all[0]!, accept };
    };

    // Three resumes, each confirmed; the first with its request repeated and its answer delivered twice.
    for (let i = 0; i < 3; i++) {
      const { lane, accept } = resume(i === 2 ? 2 : 1);
      if (i === 0) expect(accept.resume.repeat(lane.request)).toBe(accept.resume.answer);
      const ends = carrier(resumed(lane.take(accept.resume.answer, CLIENT)), accept.resume.keys);
      if (i === 0) expect(() => lane.take(accept.resume.answer, CLIENT)).toThrow("resume attempt already took an answer");
      await ends.client(1);
      expect(pc.confirm(accept.resume)).toBe(true);
      await ends.pc(3);
      await ends.client(2);
    }
    // Reply lost: the PC's carrier is retired unused; the next attempt resumes under the base.
    resume().accept.resume.retire();
    {
      const { lane, accept } = resume();
      expect(accept.under).toBe("base");
      const ends = carrier(resumed(lane.take(accept.resume.answer, CLIENT)), accept.resume.keys);
      await ends.client(1);
      // Confirmation lost: the client's receipt never arrives, and the PC retires the carrier.
      accept.resume.retire();
    }
    {
      const { lane, accept } = resume();
      expect(accept.under).toBe("pending");
      const keys = resumed(lane.take(accept.resume.answer, CLIENT));
      const ends = carrier(keys, accept.resume.keys);
      await ends.client(1);
      expect(pc.confirm(accept.resume)).toBe(true);
      await ends.pc(1);
      // The PC's proof is lost: the client gives the provisional carrier up.
      keys.wipe();
    }
    {
      const { lane, accept } = resume();
      const ends = carrier(resumed(lane.take(accept.resume.answer, CLIENT)), accept.resume.keys);
      await ends.client(1);
      expect(pc.confirm(accept.resume)).toBe(true);
      await ends.pc(2);
    }
    expect(pc.accepted).toBe(7);
    expect(keysSeen.size).toBe(12);
    expect(used.size).toBe(records);
  });
});
