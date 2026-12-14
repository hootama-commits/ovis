/**
 * Signed suite records (S1, E-03): the PC signs the list of Noise suites it accepts with an Ed25519 key derived from
 * its X25519 static secret, and a client checks and stores the record. Nothing here refuses a connection: whether the
 * offer was changed on the way is decided by `hello_sha256`, not by the record.
 *
 *   ikm        = the static secret as the clamped scalar of RFC 7748 (bits 0, 1, 2 and 255 cleared, bit 254 set)
 *   suite_seed = HKDF-SHA256(IKM = ikm, salt = "ovis suite-sign v1", info = server_id as 32 hex characters, L = 32)
 *   suite key  = the Ed25519 key pair whose seed is suite_seed (RFC 8032)
 *
 * Clamping first gives one suite key per clamped scalar, whatever the bits clamping ignores are in the stored secret.
 * No export returns the seed or the secret key, and none signs bytes the caller chose.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { signingBytes } from "./account-records.ts";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";

/** Any later derivation from the static secret takes a salt of its own. */
const SUITE_SIGN_SALT = new TextEncoder().encode("ovis suite-sign v1");
const SUITE_RECORD_DOMAIN = "ovis-e2ee-suite/1";
const SUITES_MAX = 8;
const SERVER_ID = /^[0-9a-f]{32}$/;
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const SIG_TEXT = /^[A-Za-z0-9_-]{86}$/;
const RECORD_FIELDS = ["v", "server_id", "suites", "seq", "key", "sig"];

export interface SuiteRecord {
  readonly v: 1;
  readonly server_id: string;
  /** Every suite the PC accepts, strongest first: 1 to 8 positive integers, no repeats. */
  readonly suites: readonly number[];
  /** 1 to 2^53-1, never lower for one identity. */
  readonly seq: number;
  readonly key: string;
  readonly sig: string;
}

/** A plain copy of `suites` read by index (a hole reads as undefined), or undefined when it is not 1 to 8 distinct positive integers. */
function suiteList(suites: unknown): number[] | undefined {
  if (!Array.isArray(suites) || suites.length < 1 || suites.length > SUITES_MAX) return undefined;
  const list: unknown[] = Array.from({ length: suites.length }, (_, index) => suites[index]);
  const valid = list.every((suite) => Number.isSafeInteger(suite) && (suite as number) >= 1) && new Set(list).size === list.length;
  return valid ? list as number[] : undefined;
}
const isSeq = (seq: unknown): seq is number => Number.isSafeInteger(seq) && (seq as number) >= 1;
const isBase64Url = (text: unknown, form: RegExp): text is string =>
  typeof text === "string" && form.test(text) && toBase64Url(fromBase64Url(text)) === text;

function recordBytes(record: Omit<SuiteRecord, "sig">): Uint8Array {
  return signingBytes([String(record.v), record.server_id, record.suites.join(","), String(record.seq), record.key], SUITE_RECORD_DOMAIN);
}

/** The PC's record for `suites` at `seq`; throws on a malformed input before it derives anything. */
export function signSuiteRecord(staticSecret: Uint8Array, serverId: string, suites: readonly number[], seq: number): SuiteRecord {
  if (!(staticSecret instanceof Uint8Array) || staticSecret.length !== 32) throw new TypeError("The static secret is 32 bytes");
  if (typeof serverId !== "string" || !SERVER_ID.test(serverId)) throw new TypeError("server_id is 32 lowercase hex characters");
  const list = suiteList(suites);
  if (!list) throw new TypeError("suites holds 1 to 8 positive integers with no repeats");
  if (!isSeq(seq)) throw new TypeError("seq is an integer from 1 to 2^53-1");
  // a fresh array filled from the stored bytes: Buffer.prototype.slice is a view (wiping it would wipe the caller's
  // secret), and Uint8Array.from would read whatever an overridden iterator yields
  const ikm = new Uint8Array(32);
  ikm.set(staticSecret);
  let seed: Uint8Array | undefined;
  try {
    ikm[0]! &= 248;
    ikm[31]! &= 127;
    ikm[31]! |= 64;
    seed = hkdf(sha256, ikm, SUITE_SIGN_SALT, new TextEncoder().encode(serverId), 32);
    const unsigned = { v: 1 as const, server_id: serverId, suites: list, seq, key: toBase64Url(ed25519.getPublicKey(seed)) };
    return { ...unsigned, sig: toBase64Url(ed25519.sign(recordBytes(unsigned), seed)) };
  } finally {
    ikm.fill(0);
    seed?.fill(0);
  }
}

/**
 * Whether `record` is a well-formed suite record for `serverId` carrying a strict RFC 8032 signature by its own `key`.
 * Strict mode refuses small-order and non-canonical keys, which the library's default (ZIP-215) accepts. The signature
 * says only that this key signed these suites: the key is tied to the PC by the channel it arrived in.
 */
export function verifySuiteRecord(record: unknown, serverId: string): record is SuiteRecord {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return false;
  const fields = record as Record<string, unknown>;
  if (Object.keys(fields).length !== RECORD_FIELDS.length || !RECORD_FIELDS.every((name) => Object.hasOwn(fields, name))) return false;
  const { v, server_id, suites, seq, key, sig } = fields;
  if (v !== 1 || server_id !== serverId || typeof server_id !== "string" || !SERVER_ID.test(server_id)) return false;
  const list = suiteList(suites);
  if (!list || !isSeq(seq) || !isBase64Url(key, KEY_TEXT) || !isBase64Url(sig, SIG_TEXT)) return false;
  return ed25519.verify(fromBase64Url(sig), recordBytes({ v, server_id, suites: list, seq, key }), fromBase64Url(key), { zip215: false });
}

/** Each suite's strength (DESIGN 2.3 "Suites"): weaker and stronger compare these ranks, never the ids. */
const SUITE_RANK: ReadonlyMap<number, number> = new Map([[1, 1], [2, 2]]);
const rank = (suite: number | undefined): number => suite === undefined ? 0 : SUITE_RANK.get(suite) ?? 0;

/** `pc_older`: the PC runs software from before the strip check. `pc_suite_off`: its owner turned the stronger suite off. */
export type SuiteNotice = "pc_older" | "pc_suite_off";

/**
 * What a client shows and keeps once it connected on `suite` to a PC whose strongest suite with it so far is `best`.
 * `stated`: the PC stated the digest of this client's hello and it matched; false for a PC that knows no strip check.
 * On a weaker suite, an older PC is named on every connection and `best` stays, so updating the PC brings the stronger
 * suite back with no new pairing; a PC that saw the whole offer and chose less is named once and `best` drops to it.
 */
export function suiteNotice(best: number | undefined, suite: number, stated: boolean): { best: number; notice?: SuiteNotice } {
  if (best === undefined || rank(suite) >= rank(best)) return { best: suite };
  return stated ? { best: suite, notice: "pc_suite_off" } : { best, notice: "pc_older" };
}

/** Why a stored record changed in a way the stored one would not lead to; each is logged and none refuses. */
export type SuiteRecordChange = "invalid" | "other_key" | "lower_seq" | "same_seq_other_suites";

/**
 * The client's rule for a record from the final `WELCOME` of a channel that reached `AUTH_OK` (DESIGN 2.3, "Client
 * rules for the record"): a record that fails `verifySuiteRecord` keeps the stored one and is logged as `invalid`; a
 * valid one is stored as it is, and logged when its key, `seq` or suites differ from what the stored one leads to.
 */
export function nextSuiteRecord(stored: SuiteRecord | undefined, received: unknown, serverId: string): { record: SuiteRecord | undefined; change?: SuiteRecordChange } {
  // a stored record that no longer verifies (a corrupt store) counts as none, so this never throws
  const prior = stored !== undefined && verifySuiteRecord(stored, serverId) ? stored : undefined;
  if (!verifySuiteRecord(received, serverId)) return { record: prior, change: "invalid" };
  if (!prior) return { record: received };
  if (received.key !== prior.key) return { record: received, change: "other_key" };
  if (received.seq < prior.seq) return { record: received, change: "lower_seq" };
  if (received.seq === prior.seq && received.suites.join(",") !== prior.suites.join(",")) return { record: received, change: "same_seq_other_suites" };
  return { record: received };
}
