// No published test vector exists for Noise_NKhfs_25519+MLKEM768_ChaChaPoly_SHA256: the Noise HFS document
// (revision 1) gives none, and no other implementation uses this name. So this file checks the fork's token loop
// against a straight-line reading of the Noise and HFS texts, written below from noble's primitives alone,
// and freezes the transcript as a regression value. ML-KEM-768 itself is held to NIST's vectors in
// ml-kem-768.acvp.test.ts; the NK path keeps its two reference vectors in packages/mux/relay-e2ee.spike.test.ts.
import { describe, expect, it } from "bun:test";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  createNoiseInitiator, createNoiseResponder, NOISE_NKHFS_PROTOCOL_NAME, type NoiseKeyPair,
} from "./vendor/paseo-e2ee/noise/index.ts";

const FROZEN_TRANSCRIPT_SHA256 = "1bca6d07f3d4c2a98640b047c618e5d0da9acbc086f2afadcb7bb954ad683335";
const FROZEN_HANDSHAKE_HASH = "645fc7520e5aacaeaa52275086d2b377fc10a3339789e9129b472bdb56313d58";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytes = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((part) => [...part]));
const keyPair = (fill: number): NoiseKeyPair => {
  const secretKey = new Uint8Array(32).fill(fill);
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
};

const pcStatic = keyPair(0x03);
const clientEphemeral = keyPair(0x01);
const pcEphemeral = keyPair(0x02);
const kemSeed = Uint8Array.from({ length: 64 }, (_, i) => i);
const kemMessage = new Uint8Array(32).fill(0x07);
const payload = new Uint8Array([0x02, 0x00]);
const record = new TextEncoder().encode("first record");

/** Suite 2's prologue: "ovis-relay-e2ee/2" || 0x00 || u8(count) || suite ids || u32be(length) || NK message 1. */
function suite2Prologue(suites: number[], nkMessage1: Uint8Array): Uint8Array {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, nkMessage1.byteLength);
  return bytes(new TextEncoder().encode("ovis-relay-e2ee/2"), [0x00, suites.length], suites, length, nkMessage1);
}
const nkMessage1 = createNoiseInitiator({ remoteStatic: pcStatic.publicKey, prologue: new TextEncoder().encode("paseo-relay-e2ee/1"), ephemeral: keyPair(0x04) })
  .writeMessage(new Uint8Array([0x01, 0x00]));
const prologue = suite2Prologue([2, 1], nkMessage1);

function handshake(pcPrologue = prologue) {
  const client = createNoiseInitiator({ remoteStatic: pcStatic.publicKey, prologue, ephemeral: keyPair(0x01), pattern: "NKhfs", kemSeed });
  const pc = createNoiseResponder({ localStatic: pcStatic, prologue: pcPrologue, ephemeral: keyPair(0x02), pattern: "NKhfs", kemMessage });
  const m1 = client.writeMessage(payload);
  const pcPayload = pc.readMessage(m1);
  const m2 = pc.writeMessage(payload);
  return { client, pc, m1, m2, pcPayload };
}

/** Noise rev 34 section 5 and HFS revision 1, one call per step of the two messages, no token loop. */
function straightLine() {
  const name = new TextEncoder().encode(NOISE_NKHFS_PROTOCOL_NAME);
  let h = sha256(name); // longer than 32 bytes, so hashed
  let ck = h;
  let k: Uint8Array | null = null;
  let n = 0;
  const hkdf2 = (ikm: Uint8Array) => {
    const temp = hmac(sha256, ck, ikm);
    const one = hmac(sha256, temp, new Uint8Array([0x01]));
    return [one, hmac(sha256, temp, bytes(one, [0x02]))] as const;
  };
  const nonce = (counter: number) => {
    const out = new Uint8Array(12);
    new DataView(out.buffer).setBigUint64(4, BigInt(counter), true);
    return out;
  };
  const mixHash = (data: Uint8Array) => { h = sha256(bytes(h, data)); };
  const mixKey = (ikm: Uint8Array) => { [ck, k] = hkdf2(ikm); n = 0; };
  const encryptAndHash = (plaintext: Uint8Array) => {
    const ciphertext = chacha20poly1305(k!, nonce(n++), h).encrypt(plaintext);
    mixHash(ciphertext);
    return ciphertext;
  };

  mixHash(prologue);
  mixHash(pcStatic.publicKey); // <- s

  // Message 1: -> e, es, e1, payload
  mixHash(clientEphemeral.publicKey);
  mixKey(x25519.getSharedSecret(clientEphemeral.secretKey, pcStatic.publicKey));
  const kem = ml_kem768.keygen(kemSeed);
  const sealedKemKey = encryptAndHash(kem.publicKey);
  const m1 = bytes(clientEphemeral.publicKey, sealedKemKey, encryptAndHash(payload));

  // Message 2: <- e, ee, ekem1, payload
  mixHash(pcEphemeral.publicKey);
  mixKey(x25519.getSharedSecret(pcEphemeral.secretKey, clientEphemeral.publicKey));
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(kem.publicKey, kemMessage);
  const sealedCipherText = encryptAndHash(cipherText);
  mixKey(sharedSecret);
  const m2 = bytes(pcEphemeral.publicKey, sealedCipherText, encryptAndHash(payload));

  const [clientToPc, pcToClient] = hkdf2(new Uint8Array(0)); // Split()
  return { m1, m2, h, clientToPc, pcToClient };
}

describe("Noise NKhfs with ML-KEM-768 (suite 2), no published vector", () => {
  it("brings both ends to the same handshake hash and to keys that open each other's records", () => {
    const { client, pc, m2, pcPayload } = handshake();
    expect(client.readMessage(m2)).toEqual(payload);
    expect(pcPayload).toEqual(payload);
    expect(hex(client.handshakeHash())).toBe(hex(pc.handshakeHash()));
    const clientKeys = client.split();
    const pcKeys = pc.split();
    expect(pcKeys.receive.decryptWithAd(new Uint8Array(0), clientKeys.send.encryptWithAd(new Uint8Array(0), record))).toEqual(record);
    expect(clientKeys.receive.decryptWithAd(new Uint8Array(0), pcKeys.send.encryptWithAd(new Uint8Array(0), record))).toEqual(record);
  });

  it("writes the transcript, handshake hash and transport keys of the straight-line reading", () => {
    const reference = straightLine();
    const { client, m1, m2 } = handshake();
    client.readMessage(m2);
    expect(hex(m1)).toBe(hex(reference.m1));
    expect(hex(m2)).toBe(hex(reference.m2));
    expect(hex(client.handshakeHash())).toBe(hex(reference.h));
    const { send, receive } = client.split();
    const seal = (key: Uint8Array) => hex(chacha20poly1305(key, new Uint8Array(12), new Uint8Array(0)).encrypt(record));
    expect(hex(send.encryptWithAd(new Uint8Array(0), record))).toBe(seal(reference.clientToPc));
    const fromPc = chacha20poly1305(reference.pcToClient, new Uint8Array(12), new Uint8Array(0)).encrypt(record);
    expect(receive.decryptWithAd(new Uint8Array(0), fromPc)).toEqual(record);
  });

  it("keeps the frozen transcript: sizes 1250 and 1154, and the same bytes as when the pattern landed", () => {
    const { client, m1, m2 } = handshake();
    client.readMessage(m2);
    expect([m1.byteLength, m2.byteLength]).toEqual([1250, 1154]);
    expect(hex(sha256(bytes(m1, m2)))).toBe(FROZEN_TRANSCRIPT_SHA256);
    expect(hex(client.handshakeHash())).toBe(FROZEN_HANDSHAKE_HASH);
  });

  it("refuses message 1 at a PC whose prologue saw another suite list", () => {
    expect(() => handshake(suite2Prologue([2], nkMessage1))).toThrow("authentication failed");
  });

  it("fails the handshake, never yields keys, when the sealed KEM ciphertext is changed on the way", () => {
    const { client, m2 } = handshake();
    m2[40] = m2[40]! ^ 0x01;
    expect(() => client.readMessage(m2)).toThrow("authentication failed");
    expect(client.isComplete()).toBe(false);
  });
});
