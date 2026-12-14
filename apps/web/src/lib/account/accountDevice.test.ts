import { beforeEach, expect, it } from "bun:test";
import type { RelayDevice } from "../../../../../packages/mux/relay-device.ts";
import { fakeIndexedDB } from "../indexedDB.fake.ts";
import { indexedDeviceStore } from "../relay/device.ts";
import { indexedSuiteHistory } from "../relay/suiteHistory.ts";
import { accountDevice, withAccountDevice } from "./accountDevice.ts";

/**
 * One suite history per PC key (DESIGN 2.3; RelayDeviceStore.suites), whichever key opens the PC: this browser's pairing
 * or the account's, in this sign-in or the next. Neither key is copied or rewritten.
 */

const offer = { v: 1 as const, server_id: "0123456789abcdef0123456789abcdef", server_public_key: "pc-key", relay: "wss://relay.ovis.sh" };
type Suite = RelayDevice["suite"];

beforeEach(() => { Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: fakeIndexedDB().factory }); });

async function key() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { private_key: pair.privateKey, public_spki: `spki-${crypto.randomUUID()}` };
}

/** What `suites` holds for the PC's key, read the only way the contract has: an update that leaves it as it is. */
async function held(suites = indexedSuiteHistory, serverKey = offer.server_public_key): Promise<Suite> {
  let seen: Suite;
  await suites.update(offer.server_id, serverKey, (current) => { seen = current; return undefined; });
  return seen;
}

it("applies each update to the history as it is then, so two at once both land, and keeps none across PC keys", async () => {
  // applied, untold: the observations this history applied, and those whose pc_older is not said yet (#5878), kept as the change hands them back
  await indexedSuiteHistory.update(offer.server_id, offer.server_public_key, () => ({ best: 2, applied: ["seen-41"] }));
  // two opens at once: one lowers the best, the other notes a record; neither replaces the other
  const record = { v: 1, suites: [1], seq: 3 } as unknown as NonNullable<NonNullable<Suite>["record"]>;
  await Promise.all([
    indexedSuiteHistory.update(offer.server_id, offer.server_public_key, (kept) => ({ ...kept!, best: 1 })),
    indexedSuiteHistory.update(offer.server_id, offer.server_public_key, (kept) => ({ ...kept!, record, applied: [...kept!.applied ?? [], "seen-42"], untold: ["seen-42"] })),
  ]);
  expect(await held()).toEqual({ best: 1, record, applied: ["seen-41", "seen-42"], untold: ["seen-42"] });
  expect(await held(indexedSuiteHistory, "another-key")).toBeUndefined();
});

it("gives every open by the account's key this browser's one history, the one its pairings use, in this sign-in and the next", async () => {
  const first = withAccountDevice(indexedDeviceStore, accountDevice(offer, await key()));
  await first.suites!.update(offer.server_id, offer.server_public_key, () => ({ best: 2, unshown: "pc_suite_off" }));
  // another sign-in, another key: the same history, as this browser's pairings read it
  const next = withAccountDevice(indexedDeviceStore, accountDevice(offer, await key()));
  expect(await held(next.suites!)).toEqual({ best: 2, unshown: "pc_suite_off" });
  expect(await held(indexedDeviceStore.suites!)).toEqual({ best: 2, unshown: "pc_suite_off" });
});

it("keeps an observation a failed history write left on the account row for the next open of the same PC and key, and rewrites no key", async () => {
  const accountKey = await key();
  const first = withAccountDevice(indexedDeviceStore, accountDevice(offer, accountKey));
  const observation = { id: "seen-once", at: 1_700_000_000_000, checked: true };
  await first.update(offer.server_id, (row) => ({ ...row!, suite: { best: 1, applied: ["seen-7"], untold: ["seen-7"] }, suite_pending: [observation], suite_stamp: 1_700_000_000_000 }));
  const next = await withAccountDevice(indexedDeviceStore, accountDevice(offer, accountKey)).get(offer.server_id);
  expect({ suite: next?.suite, pending: next?.suite_pending, stamp: next?.suite_stamp, key: next?.public_spki })
    .toEqual({ suite: { best: 1, applied: ["seen-7"], untold: ["seen-7"] }, pending: [observation], stamp: 1_700_000_000_000, key: accountKey.public_spki });
  // another sign-in key is another row on that PC: it starts with none
  expect((await withAccountDevice(indexedDeviceStore, accountDevice(offer, await key())).get(offer.server_id))?.suite_pending).toBeUndefined();
});
