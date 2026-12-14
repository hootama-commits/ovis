import { afterAll, expect, mock, test } from "bun:test";
import * as chacha from "@noble/ciphers/chacha.js";

// Copied before mocking: Bun swaps a mocked module's exports in place, so these names would point at the wrappers.
const realChacha = { ...chacha };
const { chacha20poly1305 } = realChacha;

// Every AEAD output made while `recording` is on, the same array the caller gets: a rekey must leave each one zeroed.
const seen = { recording: false, outputs: [] as Uint8Array[] };
await mock.module("@noble/ciphers/chacha.js", () => ({
  ...realChacha,
  chacha20poly1305: (...args: Parameters<typeof chacha20poly1305>) => {
    const cipher = chacha20poly1305(...args);
    return {
      ...cipher,
      encrypt: (...input: Parameters<typeof cipher.encrypt>) => {
        const output = cipher.encrypt(...input);
        if (seen.recording) seen.outputs.push(output);
        return output;
      },
      decrypt: (...input: Parameters<typeof cipher.decrypt>) => cipher.decrypt(...input),
    };
  },
}));
const { CipherState } = await import("./vendor/paseo-e2ee/noise/cipher-state.ts");
// The test run shares one module registry: put the real module back for every file that runs after this one.
afterAll(() => mock.module("@noble/ciphers/chacha.js", () => realChacha));

const key = (): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => i + 1);

test("a rekey wipes the AEAD output that held the next key, and keeps its own copy of that key", () => {
  const state = new CipherState();
  state.initializeKey(key());
  seen.outputs = [];
  seen.recording = true;
  try { state.rekey(); }
  finally { seen.recording = false; }
  expect(seen.outputs).toHaveLength(1);
  expect(seen.outputs[0]).toEqual(new Uint8Array(48));
  const nextKey = chacha20poly1305(key(), Uint8Array.of(0, 0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255), new Uint8Array(0))
    .encrypt(new Uint8Array(32)).subarray(0, 32);
  const witness = new CipherState();
  witness.initializeKey(nextKey.slice());
  expect(witness.decryptWithAd(new Uint8Array(0), state.encryptWithAd(new Uint8Array(0), Uint8Array.of(7)))).toEqual(Uint8Array.of(7));
});

test("a key replaced by initializeKey is wiped, as the handshake replaces each temporary key", () => {
  const first = key();
  const second = key().reverse();
  const state = new CipherState();
  state.initializeKey(first);
  state.initializeKey(second);
  expect(first).toEqual(new Uint8Array(32));
  expect(second).not.toEqual(new Uint8Array(32));
});
