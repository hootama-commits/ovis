import { describe, expect, it } from "bun:test";
import { chacha20, chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { CipherState } from "./vendor/paseo-e2ee/noise/cipher-state.ts";
import { decodeProtectedRecord, encodeProtectedRecord } from "./vendor/paseo-e2ee/protected-records.ts";
import {
  exportPublicKey, generateKeyPair, openClientSecureChannel, openDaemonSecureChannel, PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE,
} from "./vendor/paseo-e2ee/e2ee.ts";
import { pipePair } from "./memory-pipe.test-helpers.ts";

const EMPTY = new Uint8Array(0);
const HEADER_BYTES = 6;
const key = (): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** The ChaChaPoly nonce of Noise: 4 zero bytes, then the 64-bit little-endian counter. */
function nonce(n: bigint): Uint8Array {
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(4, n, true);
  return out;
}

/**
 * REKEY(k) computed without the AEAD: ENCRYPT(k, 2^64-1, empty, 32 zero bytes) XORs the zeros with the ChaCha20
 * keystream from block 1 (block 0 makes the Poly1305 key), so its first 32 bytes are that keystream.
 */
const rekeyed = (k: Uint8Array): Uint8Array => chacha20(k, nonce((1n << 64n) - 1n), new Uint8Array(32), undefined, 1);

function openRaw(record: Uint8Array, k: Uint8Array, n: bigint): Uint8Array | null {
  const length = new DataView(record.buffer, record.byteOffset).getUint16(0);
  expect(record.byteLength).toBe(2 + length);
  try { return chacha20poly1305(k, nonce(n), EMPTY).decrypt(record.subarray(2)).subarray(HEADER_BYTES); }
  catch { return null; }
}

function states(k: Uint8Array, every?: bigint): { send: CipherState; receive: CipherState } {
  const send = new CipherState();
  const receive = new CipherState();
  send.initializeKey(k.slice());
  receive.initializeKey(k.slice());
  if (every !== undefined) {
    send.rekeyEvery(every);
    receive.rekeyEvery(every);
  }
  return { send, receive };
}

describe("Noise rekey (spec 11.3), every 64 records", () => {
  it("changes the key at nonce 64 and 128: the raw AEAD opens each record only under its own key", () => {
    const { send, receive } = states(key(), 64n);
    const records: Uint8Array[] = [];
    for (let i = 0; i < 130; i++) {
      const data = text(`record ${i}`);
      const record = encodeProtectedRecord("binary", data, send);
      records.push(record);
      expect(decodeProtectedRecord(record, receive).data).toEqual(data);
    }
    expect(send.nonce()).toBe(130n);
    expect([send.epoch(), receive.epoch()]).toEqual([2n, 2n]);

    const k0 = key();
    const k1 = rekeyed(k0);
    const k2 = rekeyed(k1);
    expect(k1).not.toEqual(k0);
    expect(openRaw(records[63]!, k0, 63n)).toEqual(text("record 63"));
    expect(openRaw(records[63]!, k1, 63n)).toBeNull();
    expect(openRaw(records[64]!, k1, 64n)).toEqual(text("record 64"));
    expect(openRaw(records[64]!, k0, 64n)).toBeNull();
    expect(openRaw(records[127]!, k1, 127n)).toEqual(text("record 127"));
    expect(openRaw(records[128]!, k2, 128n)).toEqual(text("record 128"));
    expect(openRaw(records[128]!, k1, 128n)).toBeNull();
  });

  it("derives REKEY(k) as the first 32 bytes of the ChaCha20 keystream block the AEAD uses for data under nonce 2^64-1, and zeroes the old key", () => {
    const original = key();
    const state = new CipherState();
    state.initializeKey(original);
    state.rekey();
    expect(original).toEqual(new Uint8Array(32));
    expect(state.epoch()).toBe(1n);
    expect(openRaw(encodeProtectedRecord("binary", text("after"), state), rekeyed(key()), 0n)).toEqual(text("after"));
  });

  it("keeps counting the nonce across a rekey", () => {
    const { send } = states(key());
    for (let i = 0; i < 3; i++) encodeProtectedRecord("binary", text(`r${i}`), send);
    send.rekey();
    expect(send.nonce()).toBe(3n);
    expect(openRaw(encodeProtectedRecord("binary", text("r3"), send), rekeyed(key()), 3n)).toEqual(text("r3"));
  });

  it("rekeys once for a boundary checked twice: a record that fails at nonce 64 leaves the next try at 64 on the same key", () => {
    const { send, receive } = states(key(), 64n);
    for (let i = 0; i < 64; i++) decodeProtectedRecord(encodeProtectedRecord("binary", text(`r${i}`), send), receive);
    const record = encodeProtectedRecord("binary", text("r64"), send);
    const forged = record.slice();
    const last = forged.length - 1;
    forged[last] = (forged[last] ?? 0) ^ 1;
    expect(() => decodeProtectedRecord(forged, receive)).toThrow("authentication failed");
    expect([receive.nonce(), receive.epoch()]).toEqual([64n, 1n]);
    expect(decodeProtectedRecord(record, receive).data).toEqual(text("r64"));
    expect([receive.nonce(), receive.epoch()]).toEqual([65n, 1n]);
  });

  it("refuses an interval its counter has already reached", () => {
    const { send } = states(key());
    for (let i = 0; i < 64; i++) encodeProtectedRecord("binary", text(`r${i}`), send);
    expect(() => send.rekeyEvery(64n)).toThrow("rekey enabled past its first boundary");
    expect(send.epoch()).toBe(0n);
  });

  it("refuses the reserved nonce 2^64-1 for data on both ends, the value REKEY uses", () => {
    const max = (1n << 64n) - 1n;
    const send = new CipherState();
    const receive = new CipherState();
    send.initializeKey(key(), max - 1n);
    receive.initializeKey(key(), max - 1n);
    expect(receive.decryptWithAd(EMPTY, send.encryptWithAd(EMPTY, text("last")))).toEqual(text("last"));
    expect([send.nonce(), receive.nonce()]).toEqual([max, max]);
    expect(() => send.encryptWithAd(EMPTY, text("one more"))).toThrow("nonce exhausted");
    expect(() => receive.decryptWithAd(EMPTY, chacha20poly1305(key(), nonce(max), EMPTY).encrypt(text("forged")))).toThrow("nonce exhausted");
    expect([send.nonce(), receive.nonce()]).toEqual([max, max]);
  });

  it("throws in a strict state with no key, on encrypt and on decrypt, where upstream's state passes the bytes through", () => {
    const loose = new CipherState();
    expect(loose.encryptWithAd(EMPTY, text("clear"))).toEqual(text("clear"));
    const strict = new CipherState();
    strict.strict();
    expect(() => strict.encryptWithAd(EMPTY, text("clear"))).toThrow("no key");
    expect(() => strict.decryptWithAd(EMPTY, text("clear"))).toThrow("no key");
    const cleared = states(key()).send;
    cleared.strict();
    cleared.clear();
    expect(() => cleared.encryptWithAd(EMPTY, text("clear"))).toThrow("no key");
  });
});

async function channelPair() {
  const [clientPipe, daemonPipe] = pipePair();
  const keys = generateKeyPair();
  const received: ArrayBuffer[] = [];
  const opened = Promise.withResolvers<void>();
  const daemon = openDaemonSecureChannel(daemonPipe, { daemonKeyPair: keys, minimumMode: "protected",
    events: { onmessage: (data) => { if (typeof data !== "string") received.push(data); } } });
  const client = await openClientSecureChannel(clientPipe, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), minimumMode: "protected",
    events: { onopen: () => opened.resolve() } });
  await opened.promise;
  return { client, daemon: await daemon, clientPipe, received };
}

describe("SecureChannel.enableRekey", () => {
  it("rekeys both ends at the same records once each turned it on before the first boundary", async () => {
    const { client, daemon, received } = await channelPair();
    client.enableRekey(64);
    daemon.enableRekey(64);
    for (let i = 0; i < 130; i++) await client.send(Uint8Array.of(i).buffer);
    expect(received.map((data) => new Uint8Array(data)[0])).toEqual(Array.from({ length: 130 }, (_, i) => i));
    expect(client.epochs()).toEqual({ send: 2, receive: 0 });
    expect(daemon.epochs()).toEqual({ send: 0, receive: 2 });
  });

  it("throws and closes with the protected setup's code when a counter is already at the interval", async () => {
    const { client, clientPipe } = await channelPair();
    for (let i = 0; i < 64; i++) await client.send(Uint8Array.of(i).buffer);
    expect(() => client.enableRekey(64)).toThrow("rekey enabled past its first boundary");
    expect(clientPipe.closedWith).toBe(PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE);
    expect(client.isOpen()).toBe(false);
    expect(client.epochs()).toEqual({ send: 0, receive: 0 });
  });
});
