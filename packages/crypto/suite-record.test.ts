import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as curves from "@noble/curves/ed25519.js";
import * as hkdfModule from "@noble/hashes/hkdf.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";
import { deriveServerId } from "./relay-server-proof.ts";

// Copied before mocking: Bun swaps a mocked module's exports in place, so these names would point at the wrappers.
const realCurves = { ...curves };
const realHkdf = { ...hkdfModule };
const { ed25519, x25519 } = realCurves;
const { hkdf } = realHkdf;

// The library objects are frozen, so the derivation's inputs are seen through modules that hand every call on unchanged.
const seen = { ikm: [] as { ref: Uint8Array; at: string }[], seed: [] as { ref: Uint8Array; at: string }[], failSign: false };
await mock.module("@noble/hashes/hkdf.js", () => ({
  ...realHkdf,
  hkdf: (hash: Parameters<typeof hkdf>[0], ikm: Uint8Array, salt: Uint8Array | undefined, info: Uint8Array | undefined, length: number) => {
    seen.ikm.push({ ref: ikm, at: bytesToHex(ikm) });
    return hkdf(hash, ikm, salt, info, length);
  },
}));
await mock.module("@noble/curves/ed25519.js", () => ({
  ...realCurves,
  ed25519: {
    ...ed25519,
    getPublicKey: (seed: Uint8Array) => {
      seen.seed.push({ ref: seed, at: bytesToHex(seed) });
      return ed25519.getPublicKey(seed);
    },
    sign: (...args: Parameters<typeof ed25519.sign>) => {
      if (seen.failSign) throw new Error("sign failed");
      return ed25519.sign(...args);
    },
  },
}));
const suiteRecord = await import("./suite-record.ts");
// The test run shares one module registry: put the real modules back for every file that runs after this one.
afterAll(async () => {
  await mock.module("@noble/hashes/hkdf.js", () => realHkdf);
  await mock.module("@noble/curves/ed25519.js", () => realCurves);
});
const { nextSuiteRecord, signSuiteRecord, suiteNotice, verifySuiteRecord } = suiteRecord;
type SuiteRecord = import("./suite-record.ts").SuiteRecord;

// beforeEach, not afterEach: describe bodies below sign records while the file is collected, before any test runs.
beforeEach(() => {
  seen.ikm.length = 0;
  seen.seed.length = 0;
  seen.failSign = false;
});

// DESIGN 2.3, "The signing key": the six known-answer values, computed for the design with @noble 2.4.0.
const SECRET = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
const X25519_PUBLIC = "07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c";
const SERVER_ID = "9d288fe30e28536a70f625376b6a943b";
const IKM = "0002030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f60";
const SUITE_SEED = "d125e233c89f66c2a8b0a35a612899901d8b11772422234770f0a2826334cb18";
const ED25519_PUBLIC = "4c64cfcfc7cf4bb1b959655c6a36adb9be77484d26ed19d1de296ecfc6567191";
const SALT = "ovis suite-sign v1";
const SEQ = 1765324800123;
const OTHER_SECRET = "11".repeat(32);

const utf8 = (text: string) => new TextEncoder().encode(text);
const keyHex = (record: SuiteRecord) => bytesToHex(fromBase64Url(record.key));
const sign = (secret = SECRET, suites: readonly number[] = [2, 1], seq = SEQ) => signSuiteRecord(hexToBytes(secret), SERVER_ID, suites, seq);

/** HKDF-SHA256 by WebCrypto, so the derivation is checked by code that shares nothing with @noble/hashes. */
async function webHkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", ikm as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, info: info as Uint8Array<ArrayBuffer> }, key, 256);
  return bytesToHex(new Uint8Array(bits));
}

/** Little-endian, as X25519 reads a scalar. */
function scalarBytes(value: bigint): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, index) => Number((value >> BigInt(8 * index)) & 0xffn));
}

function u32(length: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, length);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** `text` with the lowest bit of its last character flipped: a padding bit, so the decoded bytes stay the same. */
const flipPadBit = (text: string) => `${text.slice(0, -1)}${BASE64URL[BASE64URL.indexOf(text.at(-1)!) ^ 1]}`;

/** The signing bytes of a `[2, 1]` record at `SEQ`, written out from the design rather than through signingBytes. */
function designSigningBytes(key: string, v = "1"): Uint8Array {
  const field = (text: string) => concat(u32(utf8(text).length), utf8(text));
  return concat(utf8("ovis-e2ee-suite/1"), field(v), field(SERVER_ID), field("2,1"), field(String(SEQ)), field(key));
}

describe("the suite key", () => {
  test("the six known-answer values of the design", async () => {
    expect(bytesToHex(x25519.getPublicKey(hexToBytes(SECRET)))).toBe(X25519_PUBLIC);
    expect(deriveServerId(hexToBytes(X25519_PUBLIC))).toBe(SERVER_ID);
    expect(bytesToHex(x25519.getPublicKey(hexToBytes(IKM)))).toBe(X25519_PUBLIC);
    expect(await webHkdf(hexToBytes(IKM), utf8(SALT), utf8(SERVER_ID))).toBe(SUITE_SEED);
    expect(bytesToHex(ed25519.getPublicKey(hexToBytes(SUITE_SEED)))).toBe(ED25519_PUBLIC);

    const record = sign();
    expect(seen.ikm.map((entry) => entry.at)).toEqual([IKM]);
    expect(seen.seed.map((entry) => entry.at)).toEqual([SUITE_SEED]);
    expect(keyHex(record)).toBe(ED25519_PUBLIC);
  });

  test("one change at a time to the salt, the info or the clamp gives another seed and another key", async () => {
    const variants: Record<string, [ikm: string, salt: Uint8Array, info: Uint8Array]> = {
      "salt v2": [IKM, utf8("ovis suite-sign v2"), utf8(SERVER_ID)],
      "salt without its last byte": [IKM, utf8(SALT.slice(0, -1)), utf8(SERVER_ID)],
      "empty salt": [IKM, new Uint8Array(), utf8(SERVER_ID)],
      "info in uppercase": [IKM, utf8(SALT), utf8(SERVER_ID.toUpperCase())],
      "info as the 16 raw bytes": [IKM, utf8(SALT), hexToBytes(SERVER_ID)],
      "empty info": [IKM, utf8(SALT), new Uint8Array()],
      "the stored bytes, unclamped": [SECRET, utf8(SALT), utf8(SERVER_ID)],
    };
    const keys: Record<string, string> = {};
    for (const [name, [ikm, salt, info]] of Object.entries(variants)) {
      const seed = await webHkdf(hexToBytes(ikm), salt, info);
      expect(seed, name).not.toBe(SUITE_SEED);
      keys[name] = bytesToHex(ed25519.getPublicKey(hexToBytes(seed)));
    }
    // The design names the prototype's unclamped key for this secret, so the clamp is what tells the two apart.
    expect(keys["the stored bytes, unclamped"]!.startsWith("9e40f491")).toBe(true);
    expect(Object.values(keys)).not.toContain(ED25519_PUBLIC);
    expect(new Set(Object.values(keys)).size).toBe(Object.keys(variants).length);
    expect(Object.values(keys)).not.toContain(keyHex(sign()));
  });

  test("two stored secrets that clamp to one scalar give one key", () => {
    expect(keyHex(sign(SECRET))).toBe(ED25519_PUBLIC);
    expect(keyHex(sign(IKM))).toBe(ED25519_PUBLIC);
    const highBits = hexToBytes(SECRET);
    highBits[0]! |= 7;
    highBits[31]! |= 0x80;
    expect(keyHex(sign(bytesToHex(highBits)))).toBe(ED25519_PUBLIC);
  });

  test("2^254 and 8L - 2^254 share an X25519 public key and give two suite keys", () => {
    const order = 2n ** 252n + 27742317777372353535851937790883648493n;
    const low = scalarBytes(2n ** 254n);
    const high = scalarBytes(8n * order - 2n ** 254n);
    expect(bytesToHex(x25519.getPublicKey(low))).toBe(bytesToHex(x25519.getPublicKey(high)));
    expect(keyHex(sign(bytesToHex(low)))).not.toBe(keyHex(sign(bytesToHex(high))));
  });

  test("another identity gives another key", () => {
    const other = hexToBytes(SECRET);
    other[1]! ^= 1;
    expect(keyHex(sign(bytesToHex(other)))).not.toBe(ED25519_PUBLIC);
  });

  test("the caller's secret is unchanged, and the clamped copy and the seed read zero after a signature", () => {
    const secret = hexToBytes(SECRET);
    signSuiteRecord(secret, SERVER_ID, [2, 1], SEQ);
    expect(bytesToHex(secret)).toBe(SECRET);
    expect(seen.ikm).toHaveLength(1);
    expect(seen.seed).toHaveLength(1);
    expect(seen.ikm[0]!.ref).toEqual(new Uint8Array(32));
    expect(seen.seed[0]!.ref).toEqual(new Uint8Array(32));
  });

  test("a Buffer secret, whose slice() is a view, is left unchanged and still signs the known key", () => {
    const secret = Buffer.from(SECRET, "hex");
    expect(keyHex(signSuiteRecord(secret, SERVER_ID, [2, 1], SEQ))).toBe(ED25519_PUBLIC);
    expect(secret.toString("hex")).toBe(SECRET);
    expect(seen.ikm[0]!.ref.buffer).not.toBe(secret.buffer);
    expect(seen.ikm[0]!.ref).toEqual(new Uint8Array(32));
  });

  test("the key comes from the stored secret, whatever the secret's iterator yields", () => {
    const secret = hexToBytes(SECRET);
    Object.defineProperty(secret, Symbol.iterator, { value: function* () { for (let index = 0; index < 32; index++) yield 0x11; } });
    expect(keyHex(signSuiteRecord(secret, SERVER_ID, [2, 1], SEQ))).toBe(ED25519_PUBLIC);
    expect(seen.ikm[0]!.at).toBe(IKM);
  });

  test("the clamped copy and the seed read zero when the signing step throws", () => {
    seen.failSign = true;
    const secret = hexToBytes(SECRET);
    expect(() => signSuiteRecord(secret, SERVER_ID, [2, 1], SEQ)).toThrow("sign failed");
    expect(bytesToHex(secret)).toBe(SECRET);
    expect(seen.ikm[0]!.at).toBe(IKM);
    expect(seen.ikm[0]!.ref).toEqual(new Uint8Array(32));
    expect(seen.seed[0]!.at).toBe(SUITE_SEED);
    expect(seen.seed[0]!.ref).toEqual(new Uint8Array(32));
  });

  test("the suites it signs are the ones it checked, read by index, whatever the list's iterator yields", () => {
    const list = [2, 1];
    Object.defineProperty(list, Symbol.iterator, { value: function* () { yield 4; yield 3; } });
    const record = signSuiteRecord(hexToBytes(SECRET), SERVER_ID, list, SEQ);
    expect(record.suites).toEqual([2, 1]);
    expect(verifySuiteRecord(record, SERVER_ID)).toBe(true);
  });

  test("the module exports nothing that returns a secret or signs bytes the caller chose", () => {
    expect(Object.keys(suiteRecord).sort()).toEqual(["nextSuiteRecord", "signSuiteRecord", "suiteNotice", "verifySuiteRecord"]);
  });
});

describe("signSuiteRecord inputs", () => {
  const secret = hexToBytes(SECRET);
  const refused: [string, () => unknown][] = [
    ["a 31-byte secret", () => signSuiteRecord(secret.slice(1), SERVER_ID, [1], 1)],
    ["a 33-byte secret", () => signSuiteRecord(new Uint8Array(33), SERVER_ID, [1], 1)],
    ["a secret that is not bytes", () => signSuiteRecord([...secret] as unknown as Uint8Array, SERVER_ID, [1], 1)],
    ["an uppercase server_id", () => signSuiteRecord(secret, SERVER_ID.toUpperCase(), [1], 1)],
    ["a 31-character server_id", () => signSuiteRecord(secret, SERVER_ID.slice(1), [1], 1)],
    ["a 33-character server_id", () => signSuiteRecord(secret, `${SERVER_ID}0`, [1], 1)],
    ["a server_id that is not hex", () => signSuiteRecord(secret, `${SERVER_ID.slice(1)}g`, [1], 1)],
    ["no suites", () => signSuiteRecord(secret, SERVER_ID, [], 1)],
    ["nine suites", () => signSuiteRecord(secret, SERVER_ID, [1, 2, 3, 4, 5, 6, 7, 8, 9], 1)],
    ["a repeated suite", () => signSuiteRecord(secret, SERVER_ID, [2, 1, 2], 1)],
    ["suite 0", () => signSuiteRecord(secret, SERVER_ID, [0], 1)],
    ["a negative suite", () => signSuiteRecord(secret, SERVER_ID, [-1], 1)],
    ["a fractional suite", () => signSuiteRecord(secret, SERVER_ID, [1.5], 1)],
    ["a suite as text", () => signSuiteRecord(secret, SERVER_ID, ["1"] as unknown as number[], 1)],
    ["a list with a hole", () => {
      const holed = [2, 3, 1];
      delete holed[1];
      return signSuiteRecord(secret, SERVER_ID, holed, 1);
    }],
    ["seq 0", () => signSuiteRecord(secret, SERVER_ID, [1], 0)],
    ["a negative seq", () => signSuiteRecord(secret, SERVER_ID, [1], -1)],
    ["a fractional seq", () => signSuiteRecord(secret, SERVER_ID, [1], 1.5)],
    ["seq 2^53", () => signSuiteRecord(secret, SERVER_ID, [1], 2 ** 53)],
    ["seq NaN", () => signSuiteRecord(secret, SERVER_ID, [1], Number.NaN)],
  ];
  test.each(refused)("%s is refused before anything is derived", (_, call) => {
    expect(call).toThrow(TypeError);
    expect(seen.ikm).toHaveLength(0);
    expect(seen.seed).toHaveLength(0);
  });

  test("the bounds themselves are accepted", () => {
    expect(verifySuiteRecord(signSuiteRecord(secret, SERVER_ID, [8, 7, 6, 5, 4, 3, 2, 1], Number.MAX_SAFE_INTEGER), SERVER_ID)).toBe(true);
    expect(verifySuiteRecord(signSuiteRecord(secret, SERVER_ID, [1], 1), SERVER_ID)).toBe(true);
  });
});

describe("verifySuiteRecord", () => {
  test("a record verifies over the signing bytes the design gives", () => {
    const record = sign();
    expect(record).toEqual({ v: 1, server_id: SERVER_ID, suites: [2, 1], seq: SEQ, key: record.key, sig: record.sig });
    expect(ed25519.verify(fromBase64Url(record.sig), designSigningBytes(record.key), hexToBytes(ED25519_PUBLIC), { zip215: false })).toBe(true);
    expect(verifySuiteRecord(record, SERVER_ID)).toBe(true);
  });

  test("a key or signature spelled with other padding bits is refused, though it decodes to the same bytes", () => {
    const record = sign();
    // the signature alone respelled: same bytes, so only the canonical check can refuse it
    const sig = flipPadBit(record.sig);
    expect(fromBase64Url(sig)).toEqual(fromBase64Url(record.sig));
    expect(verifySuiteRecord({ ...record, sig }, SERVER_ID)).toBe(false);
    // the key respelled and the record signed again over that spelling: a valid signature, refused for the spelling
    const key = flipPadBit(record.key);
    expect(fromBase64Url(key)).toEqual(fromBase64Url(record.key));
    const resigned = toBase64Url(ed25519.sign(designSigningBytes(key), hexToBytes(SUITE_SEED)));
    expect(ed25519.verify(fromBase64Url(resigned), designSigningBytes(key), fromBase64Url(key), { zip215: false })).toBe(true);
    expect(verifySuiteRecord({ ...record, key, sig: resigned }, SERVER_ID)).toBe(false);
  });

  test("a changed or foreign record is refused", () => {
    const record = sign();
    const flipped = fromBase64Url(record.sig);
    flipped[10]! ^= 1;
    const otherServer = "0".repeat(32);
    const otherKey = sign(OTHER_SECRET);
    const refused: Record<string, unknown> = {
      "other server": { ...record, server_id: otherServer },
      "suites edited": { ...record, suites: [1] },
      "suites reordered": { ...record, suites: [1, 2] },
      "seq edited": { ...record, seq: SEQ + 1 },
      "another key": { ...record, key: otherKey.key },
      "flipped signature": { ...record, sig: toBase64Url(flipped) },
      // signed over its own version, so only the version check can refuse it
      "v 2": { ...record, v: 2, sig: toBase64Url(ed25519.sign(designSigningBytes(record.key, "2"), hexToBytes(SUITE_SEED))) },
      "an extra field": { ...record, extra: 1 },
      "no sig": { v: 1, server_id: SERVER_ID, suites: [2, 1], seq: SEQ, key: record.key },
      "an array": [record],
      "null": null,
    };
    expect(otherKey.key).not.toBe(record.key);
    for (const [name, value] of Object.entries(refused)) expect(verifySuiteRecord(value, SERVER_ID), name).toBe(false);
    expect(verifySuiteRecord(record, otherServer)).toBe(false);
  });

  test("a signature whose S is not reduced is refused", () => {
    const record = sign();
    const sig = fromBase64Url(record.sig);
    const order = 2n ** 252n + 27742317777372353535851937790883648493n;
    const s = sig.slice(32).reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);
    sig.set(scalarBytes(s + order), 32);
    expect(verifySuiteRecord({ ...record, sig: toBase64Url(sig) }, SERVER_ID)).toBe(false);
  });

  // The library's default (ZIP-215) lets the identity point, or a non-canonical encoding of it, verify an all-zero
  // signature over any message; strict RFC 8032 refuses both keys.
  test.each([
    ["the identity point", `01${"00".repeat(31)}`],
    ["the identity point encoded with y = p + 1", `ee${"ff".repeat(30)}7f`],
  ])("a record keyed by %s with an all-zero signature is refused", (_, keyBytes) => {
    const key = toBase64Url(hexToBytes(keyBytes));
    const sig = toBase64Url(new Uint8Array(64));
    expect(ed25519.verify(new Uint8Array(64), designSigningBytes(key), hexToBytes(keyBytes))).toBe(true);
    expect(verifySuiteRecord({ v: 1, server_id: SERVER_ID, suites: [2, 1], seq: SEQ, key, sig }, SERVER_ID)).toBe(false);
  });
});

describe("nextSuiteRecord: stored and logged, never refused", () => {
  const stored = sign(SECRET, [2, 1], SEQ);

  test("the first valid record is stored with nothing to log", () => {
    expect(nextSuiteRecord(undefined, stored, SERVER_ID)).toEqual({ record: stored });
  });

  test("a record that fails the check keeps the stored one and is logged", () => {
    const flipped = fromBase64Url(stored.sig);
    flipped[0]! ^= 1;
    expect(nextSuiteRecord(stored, { ...stored, sig: toBase64Url(flipped) }, SERVER_ID)).toEqual({ record: stored, change: "invalid" });
    expect(nextSuiteRecord(undefined, { malformed: true }, SERVER_ID)).toEqual({ record: undefined, change: "invalid" });
  });

  test("a stored record that no longer verifies counts as none, and nothing throws", () => {
    const corrupt = { ...stored, suites: "2,1" } as unknown as SuiteRecord;
    expect(nextSuiteRecord(corrupt, stored, SERVER_ID)).toEqual({ record: stored });
    expect(nextSuiteRecord(corrupt, { malformed: true }, SERVER_ID)).toEqual({ record: undefined, change: "invalid" });
  });

  test("a higher seq or the same record replaces the stored one in silence", () => {
    const newer = sign(SECRET, [1], SEQ + 1);
    expect(nextSuiteRecord(stored, newer, SERVER_ID)).toEqual({ record: newer });
    expect(nextSuiteRecord(stored, sign(), SERVER_ID)).toEqual({ record: sign() });
  });

  test("another key, a lower seq, or the same seq with other suites replaces the stored one and is logged", () => {
    const otherKey = sign(OTHER_SECRET);
    const lower = sign(SECRET, [2, 1], SEQ - 1);
    const sameSeq = sign(SECRET, [1], SEQ);
    expect(nextSuiteRecord(stored, otherKey, SERVER_ID)).toEqual({ record: otherKey, change: "other_key" });
    expect(nextSuiteRecord(stored, lower, SERVER_ID)).toEqual({ record: lower, change: "lower_seq" });
    expect(nextSuiteRecord(stored, sameSeq, SERVER_ID)).toEqual({ record: sameSeq, change: "same_seq_other_suites" });
  });
});

// DESIGN 2.3, "What the user sees": the notice and the stored best suite after a connection on a suite.
describe("suiteNotice: the downgrade notice, by rank and never by id", () => {
  test("a first connection, an equal or a stronger suite: no notice, and best is the stronger", () => {
    expect(suiteNotice(undefined, 1, false)).toEqual({ best: 1 });
    expect(suiteNotice(undefined, 2, true)).toEqual({ best: 2 });
    expect(suiteNotice(1, 1, true)).toEqual({ best: 1 });
    expect(suiteNotice(2, 2, true)).toEqual({ best: 2 });
    expect(suiteNotice(1, 2, true)).toEqual({ best: 2 });
  });

  test("an older PC on a weaker suite is named and best stays, connection after connection", () => {
    expect(suiteNotice(2, 1, false)).toEqual({ best: 2, notice: "pc_older" });
  });

  test("a PC that stated the digest and chose a weaker suite is named once: best drops to it", () => {
    const first = suiteNotice(2, 1, true);
    expect(first).toEqual({ best: 1, notice: "pc_suite_off" });
    expect(suiteNotice(first.best, 1, true)).toEqual({ best: 1 });
  });

  test("a stored best that names no known suite is weaker than any", () => {
    expect(suiteNotice(9, 1, false)).toEqual({ best: 1 });
  });
});
