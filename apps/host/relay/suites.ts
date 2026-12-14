/**
 * The Noise suites this PC accepts and the `seq` of the record that lists them: `stateDir/relay/suites.json`, as
 * `{ v: 1, seq, suites }`, written through the same private-state helper as the identity. A reset of the identity deletes
 * the file (service.ts resetIdentity). Unlike `identity.json`, a file that cannot be read or written never stops the
 * relay: the digest of the hello always goes, and the record too whenever a valid `seq` can be issued.
 *
 * `seq` never goes below the highest one this process issued, and a file found below it, or found broken, is said loudly
 * on this PC. What the file alone cannot show is a valid older copy put back while the PC was off: a seq issued before
 * then can come again. Clients only log such a record (nextSuiteRecord `lower_seq`); nothing decides on it.
 *
 * Suite 2 (hybrid X25519 + ML-KEM-768) is on by default. Its kill switch is `OVIS_RELAY_SUITE2=0` in the PC's
 * environment: the PC then accepts suite 1 alone, answers every offer classically and signs a record over [1]. It is
 * read once per connection, as the hello arrives (packages/mux/relay-e2ee.ts `suites`), and that one reading is used
 * for the selection and for the record.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signSuiteRecord } from "../../../packages/crypto/suite-record.ts";
import type { SuiteRecord } from "../../../packages/crypto/suite-record.ts";
import { importSecretKey } from "../../../packages/mux/relay-e2ee.ts";
import { writePrivateState } from "../platform/private-state.ts";
import type { RelayIdentity } from "./identity.ts";

/** Every suite this PC accepts, strongest first: NKhfs (2), then NK (1). */
export const PC_SUITES: readonly number[] = [2, 1];
const CLASSICAL_SUITES: readonly number[] = [1];

/** One reading of the suites this PC accepts now: PC_SUITES, or suite 1 alone while the kill switch is on. */
export function pcSuites(env: Readonly<Record<string, string | undefined>> = process.env): readonly number[] {
  return env["OVIS_RELAY_SUITE2"] === "0" ? CLASSICAL_SUITES : PC_SUITES;
}

export const suitesPath = (stateDir: string): string => join(stateDir, "relay", "suites.json");

/** The highest seq issued for each file in this process: the floor a file put back or broken meanwhile cannot lower. */
const issued = new Map<string, number>();

/** The identity the file's seqs belonged to is gone (service.ts resetIdentity): the next one starts again from the clock. */
export function forgetIssuedSeq(stateDir: string): void {
  issued.delete(suitesPath(stateDir));
}

type Stored = { readonly state: "missing" } | { readonly state: "broken"; readonly why: string }
  | { readonly state: "valid"; readonly seq: number; readonly suites: readonly number[] };

function storedSuites(path: string): Stored {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "broken", why: error instanceof Error ? error.message : String(error) };
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { state: "broken", why: "not an object" };
    const { v, seq, suites } = value as Record<string, unknown>;
    if (v !== 1 || !Number.isSafeInteger(seq) || (seq as number) < 1 || !Array.isArray(suites) || !suites.every((suite) => Number.isSafeInteger(suite))) {
      return { state: "broken", why: "not a v1 suites file" };
    }
    return { state: "valid", seq: seq as number, suites: suites as number[] };
  } catch { return { state: "broken", why: "not JSON" }; }
}

/**
 * The `seq` for a record of `suites` at `now` (ms), or undefined when no valid one is left (past 2^53-1). The stored one
 * when the stored set is the same and nothing went back; otherwise the highest of `now`, one more than the stored seq
 * and one more than the highest issued here, written back.
 */
export function suitesSeq(stateDir: string, suites: readonly number[], now: number): number | undefined {
  const path = suitesPath(stateDir);
  const stored = storedSuites(path);
  const floor = issued.get(path);
  if (stored.state === "broken") {
    console.error(`[relay] ${path} could not be read (${stored.why}): the suite record's seq starts again from the clock, and may be lower than one this PC already signed`);
  }
  const back = stored.state === "valid" && floor !== undefined && stored.seq < floor;
  if (back) console.error(`[relay] ${path} went back from seq ${floor} to ${stored.seq}: the suite record's seq goes on past ${floor}`);
  if (stored.state === "valid" && !back && stored.suites.join(",") === suites.join(",")) {
    issued.set(path, stored.seq);
    return stored.seq;
  }
  const seq = Math.max(now, stored.state === "valid" ? stored.seq + 1 : 0, floor === undefined ? 0 : floor + 1);
  if (!Number.isSafeInteger(seq)) {
    console.error(`[relay] the suite record's seq in ${path} cannot go past ${seq - 1}: this PC sends the digest of the hello without a record`);
    return undefined;
  }
  issued.set(path, seq);
  try {
    if (!writePrivateState(path, { v: 1, seq, suites }).directorySynced && process.platform !== "win32") {
      console.warn(`[relay] ${path} was saved, but its folder was not flushed: after a power loss the PC may sign an older seq again`);
    }
  } catch (error) { console.warn(`[relay] the suite record's seq was not saved: ${error instanceof Error ? error.message : String(error)}`); }
  return seq;
}

/**
 * This PC's suite record over `suites`, the reading its connection took as the hello arrived, signed for one connection
 * whose HELLO offered the strip check; undefined when no seq is left.
 */
export function signedSuiteRecord(stateDir: string, identity: RelayIdentity, suites: readonly number[], now: () => number = Date.now): SuiteRecord | undefined {
  const seq = suitesSeq(stateDir, suites, now());
  if (seq === undefined) return undefined;
  const secret = importSecretKey(identity.secret_key);
  try { return signSuiteRecord(secret, identity.server_id, suites, seq); }
  finally { secret.fill(0); }
}
