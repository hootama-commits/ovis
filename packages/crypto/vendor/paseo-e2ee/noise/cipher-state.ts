// Ovis fork of getpaseo/paseo@1aef1ec6 packages/relay/src/noise/cipher-state.ts (Apache-2.0), modified by Ovis: rekey(), rekeyEvery(), epoch() and strict() added; rekey() and initializeKey() wipe the key material they replace or derive through.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

/** Noise spec §5.1 CipherState for ChaChaPoly. Nonce is 4 zero bytes then 64-bit little-endian n. */

export const NOISE_TAG_BYTES = 16;
export const NOISE_MAX_MESSAGE_BYTES = 65535;
const MAX_NONCE = (1n << 64n) - 1n;
const EMPTY = new Uint8Array(0);
const REKEY_ZEROS = new Uint8Array(32);

export class NoiseProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoiseProtocolError";
  }
}

export class CipherState {
  private k: Uint8Array | null = null;
  private n = 0n;
  /** Rekeys done so far: the key in use is key number `epoch`. */
  private rekeys = 0n;
  private interval: bigint | null = null;
  private requireKey = false;

  initializeKey(key: Uint8Array | null, nonce = 0n): void {
    if (this.k !== key) this.k?.fill(0);
    this.k = key;
    this.n = nonce;
  }

  hasKey(): boolean {
    return this.k !== null;
  }

  nonce(): bigint {
    return this.n;
  }

  epoch(): bigint {
    return this.rekeys;
  }

  /** From now on encrypt and decrypt throw when there is no key, instead of passing data through. */
  strict(): void {
    this.requireKey = true;
  }

  /**
   * Noise spec 4.2 REKEY for ChaChaPoly: k = the first 32 bytes of ENCRYPT(k, 2^64-1, empty, 32 zero bytes).
   * The old key is zeroed; n is not reset (spec 11.3).
   */
  rekey(): void {
    if (this.k === null) throw new NoiseProtocolError("rekey without a key");
    // The output's first 32 bytes are the next key itself: only the copy kept below may outlive this call.
    const output = chacha20poly1305(this.k, encodeNonce(MAX_NONCE), EMPTY).encrypt(REKEY_ZEROS);
    try {
      const next = new Uint8Array(32);
      next.set(output.subarray(0, 32));
      this.k.fill(0);
      this.k = next;
    } finally {
      output.fill(0);
    }
    this.rekeys += 1n;
  }

  /**
   * From now on, before nonce n is used, rekey until the epoch is floor(n / interval): one rekey at each positive
   * multiple of the interval, and none for a second use of the same n. Set once, before n reaches the interval.
   */
  rekeyEvery(interval: bigint): void {
    if (interval < 1n) throw new NoiseProtocolError("invalid rekey interval");
    if (this.interval !== null) throw new NoiseProtocolError("rekey already enabled");
    if (this.n >= interval) throw new NoiseProtocolError("rekey enabled past its first boundary");
    this.interval = interval;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.k === null) return this.passThrough(plaintext);
    const nonce = this.takeNonce();
    return chacha20poly1305(this.k, nonce, ad).encrypt(plaintext);
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.k === null) return this.passThrough(ciphertext);
    if (this.n === MAX_NONCE) throw new NoiseProtocolError("nonce exhausted");
    this.advanceEpoch();
    let plaintext: Uint8Array;
    try {
      plaintext = chacha20poly1305(this.k, encodeNonce(this.n), ad).decrypt(ciphertext);
    } catch {
      throw new NoiseProtocolError("authentication failed");
    }
    // Only a successful authentication advances the receive counter.
    this.n += 1n;
    return plaintext;
  }

  /** Reserves the next nonce synchronously so concurrent senders never share one. */
  private takeNonce(): Uint8Array {
    if (this.n === MAX_NONCE) throw new NoiseProtocolError("nonce exhausted");
    this.advanceEpoch();
    const nonce = encodeNonce(this.n);
    this.n += 1n;
    return nonce;
  }

  private advanceEpoch(): void {
    if (this.interval === null) return;
    while (this.rekeys < this.n / this.interval) this.rekey();
  }

  private passThrough(data: Uint8Array): Uint8Array {
    if (this.requireKey) throw new NoiseProtocolError("no key");
    return data;
  }

  clear(): void {
    this.k?.fill(0);
    this.k = null;
    this.n = MAX_NONCE;
  }
}

function encodeNonce(n: bigint): Uint8Array {
  const nonce = new Uint8Array(12);
  let value = n;
  for (let i = 4; i < 12; i += 1) {
    nonce[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return nonce;
}
