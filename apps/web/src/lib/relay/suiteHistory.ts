/**
 * The PC suite history this browser keeps (RelayDeviceStore.suites): one per PC id and relay key, whichever key opens
 * the PC, in an IndexedDB database of its own (the pairings' `ovis-relay` keeps its version, which the service worker
 * opens too). An update reads, changes and writes the PC's entry in one readwrite transaction, so no other tab's write
 * lands inside it. A database that was cleared only loses the history: the next connection starts it again from what
 * the PC chooses.
 */
import type { RelayDevice, RelayDeviceStore } from "../../../../../packages/mux/relay-device.ts";

type Entry = { readonly server_id: string; readonly key: string; readonly suite: NonNullable<RelayDevice["suite"]> };

function openHistory(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("ovis-pc-suites", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("suites", { keyPath: "server_id" }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export const indexedSuiteHistory: NonNullable<RelayDeviceStore["suites"]> = {
  async update(serverId, serverKey, change) {
    const db = await openHistory();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("suites", "readwrite");
        const store = tx.objectStore("suites");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        const read: IDBRequest<Entry | undefined> = store.get(serverId);
        // the read's callback keeps the transaction open: the write lands in it, before any other
        read.onsuccess = () => {
          try {
            const kept = read.result?.key === serverKey && typeof read.result.suite?.best === "number" ? read.result.suite : undefined;
            const next = change(kept);
            if (next !== undefined) store.put({ server_id: serverId, key: serverKey, suite: next } satisfies Entry);
          } catch (error) {
            tx.abort();
            reject(error);
          }
        };
      });
    } finally { db.close(); }
  },
};
