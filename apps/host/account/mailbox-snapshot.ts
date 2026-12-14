/**
 * The account's whole snapshot read (Step 2, S2-24) as the PC's mailbox runs it: which listing it rests on, when it
 * lets the account's rows in, and when it clears the PC's account binding. The mailbox owns every piece of state it
 * reads or writes and hands it over as ports (AccountMailbox.snapshotReadPorts).
 */
import { logAccess } from "../platform/connection-diagnostics.ts";
import type { UsedReport } from "../../../packages/protocol/account-snapshot.ts";
import type { DeviceStore } from "../services/access/devices.ts";
import { readSnapshot, type PageAnswer, type ReadOutcome, type SnapshotPorts } from "./snapshot-read.ts";

/**
 * The account service's word on this PC's listing: `unreachable` when it gave none (so nothing was decided), `readd`
 * when an older binding could name no listing and was cleared for it, `refused` for every other end.
 */
export type ListingVerdict = "confirmed" | "unreachable" | "readd" | "refused";

/** A mailbox answer's word on this PC's listing, with the binding and account it was asked for. */
export interface NamedListing { readonly seq: number; readonly binding: string; readonly account: string; readonly listing: string | null | undefined }

/** What a refusal of the snapshot route said. */
export interface SnapshotRefusal { readonly status: number; readonly code: string | null; readonly accountGone: boolean }

/** The PC's device store as the read uses it: these reads, and its three writes (clear the binding, pin the listing, drop listed removals). */
export type SnapshotReadDevices = Pick<DeviceStore, "accountRowsMoving" | "serviceBinding" | "linkBinding" | "serviceListing" | "waitClock"
  | "awaitsFirstListing" | "clearAccountBinding" | "pinServiceListing" | "dropListedRemoved">;

/** Those members of `store`, and no other, each bound to that one store. */
export function snapshotReadDevices(store: DeviceStore): SnapshotReadDevices {
  return {
    accountRowsMoving: () => store.accountRowsMoving(),
    serviceBinding: () => store.serviceBinding(),
    linkBinding: () => store.linkBinding(),
    serviceListing: () => store.serviceListing(),
    waitClock: () => store.waitClock(),
    awaitsFirstListing: () => store.awaitsFirstListing(),
    clearAccountBinding: (reason, by) => store.clearAccountBinding(reason, by),
    pinServiceListing: (binding, listing) => store.pinServiceListing(binding, listing),
    dropListedRemoved: (list) => store.dropListedRemoved(list),
  };
}

/**
 * What one read needs of its mailbox: the state it reads, and the mailbox's own calls for each thing it writes. Each is
 * looked up live where the read uses it.
 */
export interface SnapshotReadPorts {
  /** The mailbox's device store as it is at this call: each use before the page asks again, as the mailbox did. */
  devices(): SnapshotReadDevices;
  snapshot(): { account(): string | null; ports(): SnapshotPorts | null; used?(): UsedReport } | undefined;
  stopped(): boolean;
  pendingError(): string | null;
  snapshotPage(account: string, cursor: { snapshot: string | null; page: number }, used?: UsedReport): Promise<PageAnswer>;
  /** The refusal `error` is when the snapshot route refused, else null. */
  snapshotRefusal(error: unknown): SnapshotRefusal | null;
  checkListing(binding: string): Promise<ListingVerdict>;
  listingFresh(binding: string): boolean;
  /** A yes for `binding`'s listing, asked at `at`/`wallAt` by `answer`, unless a newer check said otherwise. */
  confirmListing(binding: string, answer: NamedListing, at: number, wallAt: number): void;
  /** The account the read was told no longer exists; null once a read of it commits. */
  markGone(account: string | null): void;
  fail(error: unknown): void;
}

/** `answer`: what this read's own mailbox call named as the PC's listing (a pull's drain, or askListingNamed). */
/** `whole`: the account's rows were read whole, or there were none to read, or the service reads none (step2_off): what unreadKey may rest on. */
/** `switching`: the read right before a move's switch, where a source that no longer exists has nothing left to apply. */
export async function readAccountSnapshot(mailbox: SnapshotReadPorts, answer?: NamedListing, switching = false): Promise<{ outcome: ReadOutcome | null; adds: number; whole: boolean }> {
  const empty = { outcome: null, adds: 0, whole: true };
  if (mailbox.devices().accountRowsMoving()) return { ...empty, whole: false };
  const snapshot = mailbox.snapshot();
  if (!snapshot || mailbox.stopped()) return empty;
  const account = snapshot.account();
  const ports = snapshot.ports();
  if (account === null || ports === null) return empty;
  const used = snapshot.used?.();
  // the binding this read is for: a refusal answers for it alone, never for one made after it to the same account
  const binding = mailbox.devices().serviceBinding();
  // A PC a device's link bound lets the account's rows in under the listing the account named at their first read.
  // Another listing since is another add of this PC, made with no word of it: it leaves, as when it is not listed
  const linked = mailbox.devices().linkBinding();
  // an answer is for the binding and account it was asked for: one that came back to another names nothing
  const named = answer !== undefined && answer.binding === linked && answer.account === account ? answer.listing : undefined;
  const pinned = linked === null ? undefined : mailbox.devices().serviceListing();
  const askedAt = mailbox.devices().waitClock().now();
  const wallAt = Date.now();
  if (pinned !== undefined && typeof named === "string" && named !== pinned) {
    logAccess({ event: "account.listing.replaced" });
    mailbox.devices().clearAccountBinding("unlisted", "account");
    return empty;
  }
  let unlisted = false;
  let gone = false;
  let step2Off = false;
  try {
    const outcome = await readSnapshot(async (cursor) => {
      const page = await mailbox.snapshotPage(account, cursor, used).catch((error: unknown) => {
        const refusal = mailbox.snapshotRefusal(error);
        if (refusal !== null) {
          // A hidden 404 is ambiguous. Only the named refusal can excuse legacy catch-up.
          unlisted = refusal.status === 403 && refusal.code === "not_listed";
          gone = unlisted && refusal.accountGone;
          if (unlisted) logAccess({ event: "account.snapshot.refused", status: 403, reason: "not_listed" });
          step2Off = refusal.status === 404 && refusal.code === "step2_off";
        }
        throw error;
      });
      return page;
    }, { ...ports, scope: () => mailbox.stopped() ? null : ports.scope(),
      // the snapshot is whole and checked, so the service answered this PC: the listing's answer is the newest thing the commit rests on
      // one a link bound lets more in only under the listing its rows were let in under, named by this read's own mailbox
      widen: async () => mailbox.pendingError() === null && (binding !== null ? await mailbox.checkListing(binding) === "confirmed" && mailbox.listingFresh(binding) : (linked === null || (typeof named === "string" && (pinned === undefined || named === pinned)))),
      narrow: (snapshot) => { mailbox.devices().dropListedRemoved(snapshot); },
    });
    if (step2Off && !mailbox.stopped()) ports.step2Off?.();
    const devices = mailbox.devices();
    // A PC stands in its account on the account's listing of it: once the account stops listing it, it leaves. One a
    // device's link just bound is listed by that device after its link: until then, for a bounded time, it is not yet listed
    // An account that no longer exists removed nobody: the PC stays bound to it, rows and all, until its own window,
    // signed in to an account, moves it there (apps/web/src/lib/useOwnWindowPrompts.ts); only a removal makes it leave
    if (gone) mailbox.markGone(account);
    else if (outcome.committed) mailbox.markGone(null);
    if (unlisted && !gone && ((binding !== null && devices.serviceBinding() === binding) || (linked !== null && devices.linkBinding() === linked && !devices.awaitsFirstListing()))) devices.clearAccountBinding("unlisted", "account");
    else if (outcome.committed && linked !== null && devices.linkBinding() === linked) {
      if (typeof named === "string") devices.pinServiceListing(linked, named);
      if (answer) mailbox.confirmListing(linked, answer, askedAt, wallAt);
    }
    return { outcome, adds: 0, whole: outcome.committed || step2Off || (switching && gone) };
  } catch (error) {
    mailbox.fail(error);
    return empty;
  }
}
