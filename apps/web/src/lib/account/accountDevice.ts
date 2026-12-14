/**
 * Signing in to a PC as the account's device (device table T34, T40; Track D's account-joined rows): the row is
 * accountDeviceId(server_id, sign-in key) on that PC, signed with the sign-in key and pinned to the PC's own key.
 * The key never moves: an account-joined row is not relinked, so the store refuses any change to it.
 */
import { accountDeviceId } from "../../../../../packages/crypto/account-records.ts";
import type { RelayOffer } from "../../../../../packages/mux/relay-offer.ts";
import type { RelayDevice, RelayDeviceStore } from "../relay/device.ts";

export function accountDevice(offer: RelayOffer, key: { readonly private_key: CryptoKey; readonly public_spki: string }): RelayDevice {
  return {
    server_id: offer.server_id, server_public_key: offer.server_public_key, relay: offer.relay,
    ...(offer.name === undefined ? {} : { name: offer.name }),
    device_id: accountDeviceId(offer.server_id, key.public_spki), private_key: key.private_key, public_spki: key.public_spki, label: "Device",
  };
}

export class AccountRowImmutableError extends Error {
  constructor() {
    super("An account-joined row keeps its sign-in key");
    this.name = "AccountRowImmutableError";
  }
}

/**
 * What the account rows of this page hold of a PC's suites, by PC, PC key and sign-in key: the suite seen, the
 * observations not in the suite history yet (RelayDevice suite_pending) and the last admission stamp given (suite_stamp),
 * so one that a failed history write left on its row goes with the next open's write, and the next stamp goes past it.
 */
const accountSuites = new Map<string, Pick<RelayDevice, "suite" | "suite_pending" | "suite_stamp">>();

/**
 * `store`, with `device` answered for its PC: every other PC's saved pairing stays as it is. The channel's admission
 * update (relay hints, direct carriers) is kept; a change to the row's key or id is refused (T40). The PC key's suite
 * history is `store`'s (RelayDeviceStore.suites), the same for every sign-in by any key; the row keeps what this page's
 * earlier account opens of the same PC and key left on it (accountSuites), or starts from the saved pairing's suite when
 * that pairing is of the same PC key, which seeds a history that holds nothing yet.
 */
export function withAccountDevice(store: RelayDeviceStore, device: RelayDevice): RelayDeviceStore {
  const kept = `${device.server_id} ${device.server_public_key} ${device.public_spki}`;
  let current: RelayDevice = { ...device, ...accountSuites.get(kept) };
  const seeded = store.get(device.server_id).catch(() => undefined).then((saved) => {
    if (current.suite === undefined && saved?.server_public_key === device.server_public_key && saved.suite !== undefined) current = { ...current, suite: saved.suite };
  });
  return {
    ...(store.suites === undefined ? {} : { suites: store.suites }),
    get: async (serverId) => serverId === device.server_id ? (await seeded, current) : store.get(serverId),
    list: async () => [...(await store.list()).filter((saved) => saved.server_id !== device.server_id), current],
    remove: (serverId) => serverId === device.server_id ? Promise.resolve() : store.remove(serverId),
    update: async (serverId, change, source) => {
      if (serverId !== device.server_id) return store.update(serverId, change, source);
      await seeded;
      const next = change(current);
      if (next.public_spki !== device.public_spki || next.private_key !== device.private_key || next.device_id !== device.device_id || next.server_id !== device.server_id || next.server_public_key !== device.server_public_key) throw new AccountRowImmutableError();
      current = next;
      const { suite, suite_pending, suite_stamp } = next;
      accountSuites.set(kept, { ...(suite === undefined ? {} : { suite }), ...(suite_pending === undefined ? {} : { suite_pending }), ...(suite_stamp === undefined ? {} : { suite_stamp }) });
      return next;
    },
  };
}
