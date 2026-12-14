/**
 * A relay client's record of what it learned of each PC's security suites (RelayDeviceStore `suites`): the observation
 * each admission makes, written to the history after admission, and the notices that history decides (../relay-channel.ts).
 * The order is best effort: a failed write, two tabs or a restart can lose a later record or notice (issue #6502).
 */
import { nextSuiteRecord, suiteNotice } from "../../crypto/suite-record.ts";
import type { SuiteNotice } from "../../crypto/suite-record.ts";
import type { RelayDevice, RelayDeviceStore, SuiteObservation } from "../relay-device.ts";

export type SuiteHistory = NonNullable<RelayDeviceStore["suites"]>;

/** What a write found for one observation: the notices it owns and the record's change. */
interface Outcome { readonly notices: readonly SuiteNotice[]; readonly change?: string }
/**
 * This client's writes of one PC key's suite history in one history store: one at a time behind `tail`; `inFlight`, the
 * observations a write has taken from the row and not yet cleared there; `waiting`, what each connection of this client
 * does once its observation is in the history. Kept per history object, so a client that starts again starts afresh.
 */
interface KeyHistory {
  tail: Promise<void>;
  /** observations of this client not in the history yet, beside their row copies: a fresh row of the same PC key replays them too */
  readonly pending: Map<string, SuiteObservation>;
  readonly inFlight: Set<string>;
  readonly waiting: Map<string, (outcome: Outcome) => void>;
  /** applied observations whose only row copy this client has cleared: the history's `applied` no longer needs them */
  readonly retired: Set<string>;
  /** the last admission stamp this client gave an observation of the key (admissionStamp) */
  lastStamp: number;
}
/**
 * How long a write of a PC key's suite history waits for this client's previous one before it goes anyway: one that never
 * answers must not keep every later observation from the store. A write let go late still lands on the value as it is
 * then (RelayDeviceStore.suites update), and what it changes is logged.
 */
export const HISTORY_ORDER_MS = 1_000;
/** The most observations a row keeps waiting for the history (RelayDevice suite_pending); the oldest go first. */
export const SUITE_PENDING_MAX = 16;
/**
 * The most ids the history keeps of observations it applied while a row may still hold their copy (RelayDevice suite
 * `applied`). An id leaves once the writer cleared its copy from the one row it lives on (the row that admitted it), so
 * only writes that failed, or rows that were dropped, leave ids behind; past this many, the oldest go.
 */
export const SUITE_APPLIED_MAX = 64;
/** `previous`, or the end of HISTORY_ORDER_MS, whichever comes first. */
function after(previous: Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, HISTORY_ORDER_MS);
    void previous.then(() => { clearTimeout(timer); resolve(); });
  });
}
const keyHistories = new WeakMap<SuiteHistory, Map<string, KeyHistory>>();
export function keyHistory(history: SuiteHistory, key: string): KeyHistory {
  let byKey = keyHistories.get(history);
  if (!byKey) keyHistories.set(history, byKey = new Map());
  let kept = byKey.get(key);
  if (!kept) byKey.set(key, kept = { tail: Promise.resolve(), pending: new Map(), inFlight: new Set(), waiting: new Map(), retired: new Set(), lastStamp: 0 });
  return kept;
}
/** A store without a history by key keeps it on the PC's row, written through the same one-step update. */
const rowHistories = new WeakMap<RelayDeviceStore, SuiteHistory>();
export function suiteHistory(store: RelayDeviceStore): SuiteHistory {
  if (store.suites) return store.suites;
  let rows = rowHistories.get(store);
  if (!rows) rowHistories.set(store, rows = {
    update: async (serverId, _serverPublicKey, change) => {
      await store.update(serverId, (row) => {
        if (!row) throw new Error("The PC's row is gone");
        const suite = change(row.suite);
        return suite === undefined ? row : { ...row, suite };
      });
    },
  });
  return rows;
}
/** Runs `step` after this client's previous write of the same key (HISTORY_ORDER_MS at most); a step never throws on. */
export function enqueue(kept: KeyHistory, serverId: string, step: () => Promise<void>): void {
  kept.tail = after(kept.tail).then(step).catch((error: unknown) => {
    console.warn(`Ovis: a write of the suite history of PC ${serverId} failed`, error instanceof Error ? error.name : error);
  });
}
/**
 * One observation applied to the history as it is: the move of `best` (Q13), the record's change, which only a checked
 * record of its own makes, and the notices it owns. A pc_suite_off is owned by the observation that made the move, or, when
 * one is owed from before, by the first observation of the write (`claimed`): one owner for each, never a copy.
 *
 * Whether an observation was applied is a fact the history keeps (`applied`), never read from stamps: a copy of one it
 * applied, left on a row, changes nothing when it is found again; any other is applied now by the record's own rule
 * (nextSuiteRecord), so a later authentic lower seq is still taken, and logged. No max-seq shortcut. A pc_older it decides
 * is kept as `untold` until the write's follow-up said it (writeObservations), so a stop in between does not lose it.
 *
 * The suite is the one the observation's connection negotiated (suite 1 for one saved before it said). A client that left
 * suite 2 out (`classical_only`) and ran suite 1 chose the weaker suite itself: no notice, and `best` stays (Q30).
 */
function applyObservation(value: RelayDevice["suite"], observation: SuiteObservation, serverId: string, claimed: boolean) {
  if (value?.applied?.includes(observation.id)) return { suite: value, outcome: { notices: [] }, claimed };
  const negotiated = observation.suite ?? 1;
  const decided: { best: number; notice?: SuiteNotice } = observation.classical_only && negotiated === 1
    ? { best: value?.best ?? negotiated } : suiteNotice(value?.best, negotiated, observation.checked);
  const next = observation.checked ? nextSuiteRecord(value?.record, observation.record, serverId) : { record: value?.record };
  const applied = [...value?.applied ?? [], observation.id].slice(-SUITE_APPLIED_MAX);
  const notices: SuiteNotice[] = [];
  let unshown = value?.unshown;
  let owns = claimed;
  if (decided.notice === "pc_suite_off") { unshown = decided.notice; notices.push(decided.notice); owns = true; }
  else if (unshown !== undefined && !owns) { notices.push(unshown); owns = true; }
  let untold = value?.untold;
  if (decided.notice === "pc_older") { notices.push(decided.notice); untold = [...untold ?? [], observation.id].slice(-SUITE_APPLIED_MAX); }
  const suite: NonNullable<RelayDevice["suite"]> = { best: decided.best, ...(next.record === undefined ? {} : { record: next.record }),
    applied, ...(unshown === undefined ? {} : { unshown }), ...(untold === undefined ? {} : { untold }) };
  return { suite, outcome: { notices, ...(next.change === undefined ? {} : { change: next.change }) }, claimed: owns };
}
/** `value` without `ids` among the observations it names in `field`; undefined when it names none of them there. */
function withoutIds(value: RelayDevice["suite"], ids: readonly string[], field: "applied" | "untold" = "applied"): RelayDevice["suite"] {
  if (!value?.[field]?.some((id) => ids.includes(id))) return undefined;
  const { [field]: named = [], ...rest } = value;
  const left = named.filter((id) => !ids.includes(id));
  return left.length === 0 ? rest : { ...rest, [field]: left };
}
/**
 * The order of this device's admissions to one PC key: the clock, but always past every stamp it gave before, in this run
 * (`kept`) or in an earlier one on this row (the row's `suite_stamp` and its pending observations). Two admissions on a
 * row never share a stamp and a clock set back never puts a later one first.
 */
export function admissionStamp(kept: KeyHistory, row: RelayDevice): number {
  const last = Math.max(kept.lastStamp, row.suite_stamp ?? 0, ...(row.suite_pending ?? []).map((observation) => observation.at));
  kept.lastStamp = Math.max(Date.now(), last + 1);
  return kept.lastStamp;
}
export const logRecordChange = (serverId: string, change: string | undefined): void => {
  if (change === "invalid") console.warn(`Ovis: PC ${serverId} sent a suite record that did not verify; it was not stored`);
  else if (change !== undefined) console.warn(`Ovis: PC ${serverId} sent a suite record that replaced the stored one (${change})`);
};
/**
 * Writes what the PC's row still holds of observations (`suite_pending`, kept there with admission) to the history, in
 * one step on its current value, then clears them from the row and tells each connection of this client its outcome.
 * A write that fails leaves them on the row for the next one, also after a restart. An observation is retired only once
 * the history has applied it: the history names it in `applied` until its copy is gone from the one row that holds it.
 */
export function writeObservations(store: RelayDeviceStore, history: SuiteHistory, serverId: string, serverPublicKey: string): void {
  const kept = keyHistory(history, `${serverId} ${serverPublicKey}`);
  enqueue(kept, serverId, async () => {
    const row = await store.get(serverId);
    // what the row keeps from earlier runs, then this client's own, each once: this run admitted all of its own after the
    // earlier ones, and one row's stamps only go up
    const byStamp = (a: SuiteObservation, b: SuiteObservation): number => a.at - b.at;
    const earlier = (row?.suite_pending ?? []).filter((observation) => !kept.pending.has(observation.id)).sort(byStamp);
    const batch = [...earlier, ...[...kept.pending.values()].sort(byStamp)].filter((observation) => !kept.inFlight.has(observation.id));
    if (batch.length === 0) return;
    const retiring = [...kept.retired];
    for (const observation of batch) kept.inFlight.add(observation.id);
    const outcomes = new Map<string, Outcome>();
    // pc_older an earlier write applied and did not say: a client that stopped in between (RelayDevice suite `untold`)
    let owed: readonly string[] = [];
    try {
      try {
        await history.update(serverId, serverPublicKey, (current) => {
          outcomes.clear();
          const base = current ?? row?.suite;
          owed = base?.untold ?? [];
          let value = withoutIds(base, retiring) ?? base;
          let claimed = false;
          for (const observation of batch) {
            const applied = applyObservation(value, observation, serverId, claimed);
            value = applied.suite;
            claimed = applied.claimed;
            outcomes.set(observation.id, applied.outcome);
          }
          return value;
        });
      } catch (error) {
        console.warn(`Ovis: the suite history of PC ${serverId} was not saved; it goes with the next write`, error instanceof Error ? error.name : error);
        return;
      }
      for (const id of retiring) kept.retired.delete(id);
      const written = new Set(batch.map((observation) => observation.id));
      for (const id of written) kept.pending.delete(id);
      // an observation lives on the one row that admitted it: cleared from there, no copy of it is left anywhere
      const cleared: string[] = [];
      await store.update(serverId, (current) => {
        if (!current) throw new Error("The PC's row is gone");
        const pending = current.suite_pending ?? [];
        cleared.splice(0, cleared.length, ...pending.filter((observation) => written.has(observation.id)).map((observation) => observation.id));
        return { ...current, suite_pending: pending.filter((observation) => !written.has(observation.id)) };
      }).then(async () => {
        if (cleared.length === 0) return;
        for (const id of cleared) kept.retired.add(id);
        await history.update(serverId, serverPublicKey, (current) => withoutIds(current, cleared));
        for (const id of cleared) kept.retired.delete(id);
      }, (error: unknown) => {
        console.warn(`Ovis: the observations written to the suite history of PC ${serverId} stay on its row`, error instanceof Error ? error.name : error);
      }).catch((error: unknown) => {
        // the ids go with this client's next write of the key
        console.warn(`Ovis: the suite history of PC ${serverId} still names observations its rows no longer hold`, error instanceof Error ? error.name : error);
      });
    } finally {
      for (const observation of batch) kept.inFlight.delete(observation.id);
    }
    // each observation on its own: one whose follow-up throws must not cost the others theirs
    for (const observation of batch) {
      const outcome = outcomes.get(observation.id) ?? { notices: [] };
      const done = kept.waiting.get(observation.id);
      kept.waiting.delete(observation.id);
      try {
        if (done) done(outcome);
        // an observation from a connection no longer here (another run of this client): what it found is still said, as
        // that earlier connection's, never told to the connection here now; a pc_suite_off it owned stays owed
        else {
          logRecordChange(serverId, outcome.change);
          for (const notice of outcome.notices) console.warn(`Ovis: an earlier connection to PC ${serverId} used a weaker security suite (${notice})`);
        }
      } catch (error) {
        console.warn(`Ovis: a follow-up of the suite history of PC ${serverId} failed`, error instanceof Error ? error.name : error);
      }
    }
    // said only now, so a stop before this leaves them for the next write: a duplicate at worst, never a loss
    owed.forEach(() => console.warn(`Ovis: an earlier connection to PC ${serverId} used a weaker security suite (pc_older)`));
    const told = [...owed, ...batch.filter((observation) => outcomes.get(observation.id)?.notices.includes("pc_older")).map((observation) => observation.id)];
    if (told.length > 0) {
      await history.update(serverId, serverPublicKey, (current) => withoutIds(current, told, "untold")).catch((error: unknown) => {
        console.warn(`Ovis: the suite history of PC ${serverId} still names a pc_older that was said`, error instanceof Error ? error.name : error);
      });
    }
  });
}
