// Ovis fork of getpaseo/paseo@1aef1ec6 packages/relay/src/noise/index.ts (Apache-2.0), modified by Ovis: the handshake pattern is data, with the Noise HFS tokens e1 and ekem1 and the NKhfs pattern over ML-KEM-768; split() also returns the resume key; destroy() abandons a handshake, zeroing what a split would; the DH and KEM outputs are wiped on every path.
/**
 * Conforming Noise_NK_25519_ChaChaPoly_SHA256 (Noise Protocol Framework rev 34),
 * and Noise_NKhfs_25519+MLKEM768_ChaChaPoly_SHA256: NK with the `hfs` modifier
 * from "KEM-based Hybrid Forward Secrecy for Noise" (revision 1), ML-KEM-768 as the KEM.
 *
 * The pattern is executed token by token from its definition, so the vector
 * tests exercise the same code path as production. The daemon's static X25519
 * key is the responder's `s`, known to the initiator from pairing.
 *
 *   NK:                NKhfs:
 *     <- s               <- s
 *     ...                ...
 *     -> e, es           -> e, es, e1
 *     <- e, ee           <- e, ee, ekem1
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { CipherState, NoiseProtocolError, NOISE_MAX_MESSAGE_BYTES, NOISE_TAG_BYTES } from "./cipher-state.js";
import { SymmetricState, concat } from "./symmetric-state.js";

export {
  CipherState,
  NoiseProtocolError,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_TAG_BYTES,
} from "./cipher-state.js";

export const NOISE_NK_PROTOCOL_NAME = "Noise_NK_25519_ChaChaPoly_SHA256";
export const NOISE_NKHFS_PROTOCOL_NAME = "Noise_NKhfs_25519+MLKEM768_ChaChaPoly_SHA256";
export const DH_BYTES = 32;
export const KEM_PUBLIC_KEY_BYTES = 1184;
export const KEM_CIPHERTEXT_BYTES = 1088;

export type NoisePatternName = "NK" | "NKhfs";

export interface NoiseKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export interface NoiseInitiatorOptions {
  /** Responder's static public key, trusted out of band. */
  remoteStatic: Uint8Array;
  prologue: Uint8Array;
  /** Test injection only; production generates a fresh ephemeral. */
  ephemeral?: NoiseKeyPair;
  /** Defaults to NK. */
  pattern?: NoisePatternName;
  /** Test injection only: the 64-byte ML-KEM key generation seed for `e1`; production draws a fresh one. */
  kemSeed?: Uint8Array;
}

export interface NoiseResponderOptions {
  localStatic: NoiseKeyPair;
  prologue: Uint8Array;
  /** Test injection only; production generates a fresh ephemeral. */
  ephemeral?: NoiseKeyPair;
  /** Defaults to NK. */
  pattern?: NoisePatternName;
  /** Test injection only: the 32-byte ML-KEM encapsulation randomness for `ekem1`; production draws a fresh one. */
  kemMessage?: Uint8Array;
}

export interface TransportKeys {
  /** Initiator → responder. */
  send: CipherState;
  /** Responder → initiator. */
  receive: CipherState;
  /** Output 3 of the split's HKDF, the same on both sides: the caller owns it and zeroes it. */
  resume: Uint8Array;
}

export interface NoiseHandshake {
  /** Builds the next handshake message this side is due to write. */
  writeMessage(payload: Uint8Array): Uint8Array;
  /** Consumes the next handshake message this side is due to read; returns its payload. */
  readMessage(message: Uint8Array): Uint8Array;
  /** True once both handshake messages have been processed. */
  isComplete(): boolean;
  handshakeHash(): Uint8Array;
  /** Derives transport keys, oriented for this side, and the resume key. Ends the handshake state. */
  split(): TransportKeys;
  /**
   * Abandons the handshake without deriving anything: zeroes this side's ephemeral secrets and the chaining key and
   * clears the handshake cipher, as a split does. Nothing can be split afterwards.
   */
  destroy(): void;
}

type Token = "e" | "es" | "ee" | "e1" | "ekem1";
interface Pattern {
  protocolName: string;
  messages: ReadonlyArray<ReadonlyArray<Token>>;
}
const PATTERNS: Readonly<Record<NoisePatternName, Pattern>> = {
  NK: {
    protocolName: NOISE_NK_PROTOCOL_NAME,
    messages: [
      ["e", "es"],
      ["e", "ee"],
    ],
  },
  NKhfs: {
    protocolName: NOISE_NKHFS_PROTOCOL_NAME,
    messages: [
      ["e", "es", "e1"],
      ["e", "ee", "ekem1"],
    ],
  },
};

export function generateNoiseKeyPair(): NoiseKeyPair {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

export function createNoiseInitiator(options: NoiseInitiatorOptions): NoiseHandshake {
  requireKeyLength(options.remoteStatic, "remote static key");
  return new HandshakeState({
    initiator: true,
    prologue: options.prologue,
    s: null,
    rs: options.remoteStatic,
    ephemeral: options.ephemeral ?? null,
    pattern: PATTERNS[options.pattern ?? "NK"],
    kemSeed: options.kemSeed,
  });
}

export function createNoiseResponder(options: NoiseResponderOptions): NoiseHandshake {
  requireKeyLength(options.localStatic.publicKey, "local static public key");
  requireKeyLength(options.localStatic.secretKey, "local static secret key");
  return new HandshakeState({
    initiator: false,
    prologue: options.prologue,
    s: options.localStatic,
    rs: null,
    ephemeral: options.ephemeral ?? null,
    pattern: PATTERNS[options.pattern ?? "NK"],
    kemMessage: options.kemMessage,
  });
}

class HandshakeState implements NoiseHandshake {
  private readonly symmetric: SymmetricState;
  private readonly messages: ReadonlyArray<ReadonlyArray<Token>>;
  private readonly kemSeed: Uint8Array | undefined;
  private readonly kemMessage: Uint8Array | undefined;
  private readonly initiator: boolean;
  private readonly s: NoiseKeyPair | null;
  private e: NoiseKeyPair | null;
  private rs: Uint8Array | null;
  private re: Uint8Array | null = null;
  /** This side's ML-KEM key pair (`e1`), held from message 1 until message 2 is read. */
  private e1: NoiseKeyPair | null = null;
  /** The peer's ML-KEM public key (`re1`). */
  private re1: Uint8Array | null = null;
  private messageIndex = 0;
  private finished = false;

  constructor(params: {
    initiator: boolean;
    prologue: Uint8Array;
    s: NoiseKeyPair | null;
    rs: Uint8Array | null;
    ephemeral: NoiseKeyPair | null;
    pattern: Pattern;
    kemSeed?: Uint8Array;
    kemMessage?: Uint8Array;
  }) {
    this.symmetric = new SymmetricState(params.pattern.protocolName);
    this.messages = params.pattern.messages;
    this.kemSeed = params.kemSeed;
    this.kemMessage = params.kemMessage;
    this.initiator = params.initiator;
    this.s = params.s;
    this.rs = params.rs;
    this.e = params.ephemeral;
    this.symmetric.mixHash(params.prologue);
    // Pre-message "<- s": the responder's static public key.
    const preMessageStatic = this.initiator ? this.rs : this.s?.publicKey;
    if (!preMessageStatic) throw new NoiseProtocolError("missing responder static key");
    this.symmetric.mixHash(preMessageStatic);
  }

  writeMessage(payload: Uint8Array): Uint8Array {
    const tokens = this.nextTokens(this.initiator);
    const parts: Uint8Array[] = [];
    for (const token of tokens) {
      switch (token) {
        case "e": {
          if (!this.e) this.e = generateNoiseKeyPair();
          parts.push(this.e.publicKey);
          this.symmetric.mixHash(this.e.publicKey);
          break;
        }
        case "es":
          this.mixDh(this.initiator ? this.e : this.s, this.initiator ? this.rs : this.re);
          break;
        case "ee":
          this.mixDh(this.e, this.re);
          break;
        case "e1": {
          const kem = ml_kem768.keygen(this.kemSeed);
          this.e1 = kem;
          parts.push(this.symmetric.encryptAndHash(kem.publicKey));
          break;
        }
        case "ekem1": {
          if (!this.re1) throw new NoiseProtocolError("missing KEM public key");
          let encapsulated: { cipherText: Uint8Array; sharedSecret: Uint8Array };
          try {
            encapsulated = ml_kem768.encapsulate(this.re1, this.kemMessage);
          } catch {
            throw new NoiseProtocolError("invalid KEM public key");
          }
          try {
            parts.push(this.symmetric.encryptAndHash(encapsulated.cipherText));
            this.symmetric.mixKey(encapsulated.sharedSecret);
          } finally {
            encapsulated.sharedSecret.fill(0);
          }
          break;
        }
      }
    }
    parts.push(this.symmetric.encryptAndHash(payload));
    const message = concat(...parts);
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new NoiseProtocolError("handshake message too large");
    }
    this.advance();
    return message;
  }

  readMessage(message: Uint8Array): Uint8Array {
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new NoiseProtocolError("handshake message too large");
    }
    const tokens = this.nextTokens(!this.initiator);
    let offset = 0;
    for (const token of tokens) {
      switch (token) {
        case "e": {
          if (message.byteLength < offset + DH_BYTES) {
            throw new NoiseProtocolError("handshake message truncated");
          }
          this.re = message.slice(offset, offset + DH_BYTES);
          offset += DH_BYTES;
          this.symmetric.mixHash(this.re);
          break;
        }
        case "es":
          this.mixDh(this.initiator ? this.e : this.s, this.initiator ? this.rs : this.re);
          break;
        case "ee":
          this.mixDh(this.e, this.re);
          break;
        case "e1": {
          const field = this.takeEncrypted(message, offset, KEM_PUBLIC_KEY_BYTES);
          offset += field.byteLength;
          this.re1 = this.symmetric.decryptAndHash(field);
          break;
        }
        case "ekem1": {
          if (!this.e1) throw new NoiseProtocolError("missing KEM key pair");
          const field = this.takeEncrypted(message, offset, KEM_CIPHERTEXT_BYTES);
          offset += field.byteLength;
          const cipherText = this.symmetric.decryptAndHash(field);
          // A wrong ciphertext decapsulates to another secret (implicit rejection): the payload then fails to authenticate.
          const shared = ml_kem768.decapsulate(cipherText, this.e1.secretKey);
          try {
            this.symmetric.mixKey(shared);
          } finally {
            shared.fill(0);
          }
          this.e1.secretKey.fill(0);
          this.e1 = null;
          break;
        }
      }
    }
    const payload = this.symmetric.decryptAndHash(message.slice(offset));
    this.advance();
    return payload;
  }

  isComplete(): boolean {
    return this.messageIndex >= this.messages.length;
  }

  handshakeHash(): Uint8Array {
    return this.symmetric.handshakeHash();
  }

  split(): TransportKeys {
    if (!this.isComplete()) throw new NoiseProtocolError("handshake incomplete");
    if (this.finished) throw new NoiseProtocolError("handshake already split");
    this.finished = true;
    const [c1, c2, resume] = this.symmetric.split();
    this.forgetEphemerals();
    return this.initiator ? { send: c1, receive: c2, resume } : { send: c2, receive: c1, resume };
  }

  destroy(): void {
    this.finished = true;
    this.symmetric.clear();
    this.forgetEphemerals();
  }

  private forgetEphemerals(): void {
    this.e?.secretKey.fill(0);
    this.e = null;
    this.e1?.secretKey.fill(0);
    this.e1 = null;
  }

  private nextTokens(expectedWriterIsInitiator: boolean): ReadonlyArray<Token> {
    if (this.isComplete() || this.finished) throw new NoiseProtocolError("handshake complete");
    const writerIsInitiator = this.messageIndex % 2 === 0;
    if (writerIsInitiator !== expectedWriterIsInitiator) {
      throw new NoiseProtocolError("handshake message out of turn");
    }
    return this.messages[this.messageIndex];
  }

  /** The next `EncryptAndHash` field of `length` plaintext bytes: with its tag once a key is set. */
  private takeEncrypted(message: Uint8Array, offset: number, length: number): Uint8Array {
    const end = offset + length + (this.symmetric.cipher.hasKey() ? NOISE_TAG_BYTES : 0);
    if (message.byteLength < end) throw new NoiseProtocolError("handshake message truncated");
    return message.slice(offset, end);
  }

  private advance(): void {
    this.messageIndex += 1;
  }

  private mixDh(local: NoiseKeyPair | null, remote: Uint8Array | null): void {
    if (!local || !remote) throw new NoiseProtocolError("missing DH key");
    let shared: Uint8Array;
    try {
      shared = x25519.getSharedSecret(local.secretKey, remote);
    } catch {
      throw new NoiseProtocolError("invalid DH public key");
    }
    try {
      if (isAllZero(shared)) throw new NoiseProtocolError("invalid DH public key");
      this.symmetric.mixKey(shared);
    } finally {
      shared.fill(0);
    }
  }
}

function requireKeyLength(key: Uint8Array, label: string): void {
  if (key.byteLength !== DH_BYTES) throw new NoiseProtocolError(`${label} must be 32 bytes`);
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (const byte of bytes) acc |= byte;
  return acc === 0;
}
