// Ovis fork of getpaseo/paseo@1aef1ec6 packages/relay/src/noise/symmetric-state.ts (Apache-2.0), modified by Ovis: split() also returns the third HKDF output, the resume key, clear() zeroes what a split leaves nothing of (also for a handshake that will not finish), mixKey() wipes the chaining key it replaces, and both HKDFs wipe their scratch and, on a throw, their outputs.
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { CipherState } from "./cipher-state.js";

/** Noise spec §5.2 SymmetricState for SHA256 (HASHLEN 32). */

const HASHLEN = 32;
const EMPTY = new Uint8Array(0);

export class SymmetricState {
  readonly cipher = new CipherState();
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string) {
    const name = new TextEncoder().encode(protocolName);
    if (name.byteLength <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN);
      this.h.set(name);
    } else {
      this.h = sha256(name);
    }
    this.ck = this.h.slice();
    this.cipher.initializeKey(null);
  }

  mixKey(inputKeyMaterial: Uint8Array): void {
    const [ck, tempK] = hkdf2(this.ck, inputKeyMaterial);
    this.ck.fill(0);
    this.ck = ck;
    this.cipher.initializeKey(tempK);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(concat(this.h, data));
  }

  handshakeHash(): Uint8Array {
    return this.h.slice();
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  /**
   * Split() with a third HKDF output (spec 4.3, num_outputs 3) beside the two transport keys. Outputs 1 and 2 are
   * exactly upstream's; output 3 is the resume key, which the caller owns and zeroes.
   */
  split(): [CipherState, CipherState, Uint8Array] {
    const [k1, k2, resume] = hkdf3(this.ck, EMPTY);
    const c1 = new CipherState();
    const c2 = new CipherState();
    c1.initializeKey(k1);
    c2.initializeKey(k2);
    this.clear();
    return [c1, c2, resume];
  }

  /** Zeroes the chaining key and clears the handshake cipher: done at a split, or when a handshake is abandoned. */
  clear(): void {
    this.ck.fill(0);
    this.cipher.clear();
  }
}

/**
 * Noise spec 4.3 HKDF with three outputs. The temporary key and the copies of earlier outputs are zeroed however it
 * ends, and so are the outputs made so far when it throws.
 */
function hkdf3(chainingKey: Uint8Array, inputKeyMaterial: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
  const scratch: Uint8Array[] = [];
  const outputs: Uint8Array[] = [];
  const keep = (list: Uint8Array[], bytes: Uint8Array): Uint8Array => {
    list.push(bytes);
    return bytes;
  };
  try {
    const tempKey = keep(scratch, hmac(sha256, chainingKey, inputKeyMaterial));
    const output1 = keep(outputs, hmac(sha256, tempKey, new Uint8Array([0x01])));
    const output2 = keep(outputs, hmac(sha256, tempKey, keep(scratch, concat(output1, new Uint8Array([0x02])))));
    const output3 = keep(outputs, hmac(sha256, tempKey, keep(scratch, concat(output2, new Uint8Array([0x03])))));
    return [output1, output2, output3];
  } catch (error) {
    for (const bytes of outputs) bytes.fill(0);
    throw error;
  } finally {
    for (const bytes of scratch) bytes.fill(0);
  }
}

/** Noise spec §4.3 HKDF with two outputs: HMAC chain with 0x01 and 0x02 info bytes. */
function hkdf2(chainingKey: Uint8Array, inputKeyMaterial: Uint8Array): [Uint8Array, Uint8Array] {
  const tempKey = hmac(sha256, chainingKey, inputKeyMaterial);
  let output1: Uint8Array | undefined;
  let input2: Uint8Array | undefined;
  try {
    const first = hmac(sha256, tempKey, new Uint8Array([0x01]));
    output1 = first;
    const second = concat(first, new Uint8Array([0x02]));
    input2 = second;
    return [first, hmac(sha256, tempKey, second)];
  } catch (error) {
    // Ovis: an output not handed to the caller is wiped with the scratch below
    output1?.fill(0);
    throw error;
  } finally {
    tempKey.fill(0);
    input2?.fill(0);
  }
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
