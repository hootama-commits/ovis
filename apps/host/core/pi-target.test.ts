import { expect, it } from "bun:test";
import type { SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { answerSnapshot, forgetReports, holdMoves, moveReports, releaseMoves, reportClock, reportLogsKept, tellReport, type ReportRead } from "../herdr/report-clock.ts";
import type { PendingIdentity } from "../panes/pending-input.ts";
import { hearPane, ownPiSend, piPinLost, pinPiSubmitted } from "./pi-target.ts";

const named = "/home/me/.pi/sessions/s.jsonl";
const report = (value = named, extra: Partial<{ agent: string; source: string; kind: string }> = {}) =>
  ({ agent: "pi", source: "herdr:pi", kind: "path", value, ...extra });
const target = { path: named, named, fileIdentity: "1:1", selection: "g1", terminalId: "t" };
/** A read asked now and answered at once, unless `asked` says when it was asked. */
const read = (shown: ReportRead["report"], asked = reportClock()): ReportRead => ({ startedAt: asked, endedAt: reportClock(), report: shown });
type Submission = Parameters<typeof pinPiSubmitted>[1];
/** A send's submission lookup that arrived now on `pane` and confirmed `seen` (`moved`: herdr moved a pane before it answered). */
function lookup(pane: string, seen: typeof target | null = target): Submission {
  const since = reportClock(), moves = holdMoves(since);
  return { paneId: pane, since, hearing: hearPane(pane, since),
    looked: Promise.resolve({ found: null, seen: seen ?? undefined, paneId: pane, since, moves }) } as unknown as Submission;
}
/** A send arriving now on a fresh pane, pinned by its own lookup (which confirmed `target`). */
function send(pane = crypto.randomUUID()) {
  const identity: PendingIdentity = { agent: "pi", terminalId: "t", session: null };
  const submitted = lookup(pane);
  return { pane, identity, pin: () => pinPiSubmitted(identity, submitted) };
}
const later = (identity: PendingIdentity): PendingIdentity => ({ ...identity, piSince: reportClock() });

it("holds a send on a miss asked after a sighting was answered, never one arriving after that loss", async () => {
  const { pane, identity, pin } = send();
  expect(await pin()).toBe(true);
  tellReport(pane, read(report()));
  expect(piPinLost(identity)).toBe(false);
  tellReport(pane, read(null));
  expect(piPinLost(identity)).toBe(true);
  expect(piPinLost(later(identity))).toBe(false);
});

it("never judges two reads it cannot order: a miss asked before the sighting was answered", async () => {
  const { pane, identity, pin } = send();
  await pin();
  const sightingAsked = reportClock(), missAsked = reportClock();
  tellReport(pane, read(report(), sightingAsked));
  tellReport(pane, read(null, missAsked));
  expect(piPinLost(identity)).toBe(false);
  expect(identity.piSession).toMatchObject({ missedAt: missAsked });
});

it.each([
  ["another file", report(`${named}.other`)],
  ["another source", report(named, { source: "manual" })],
  ["another kind", report(named, { kind: "id" })],
  ["another agent", report(named, { agent: "claude" })],
])("holds on a report naming %s", async (_case, other) => {
  const { pane, identity, pin } = send();
  await pin();
  tellReport(pane, read(other));
  expect(piPinLost(identity)).toBe(true);
});

it("never holds on misses when no read ever saw the report (hc, or herdr's Pi integration silent)", async () => {
  const { pane, identity, pin } = send();
  await pin();
  for (let count = 0; count < 3; count++) tellReport(pane, read(null));
  expect(piPinLost(identity)).toBe(false);
});

it("judges the reads answered before the pin was made, from the send's arrival on, and none asked before it", async () => {
  const pane = crypto.randomUUID();
  tellReport(pane, read(report(`${named}.other`)));
  const { identity, pin } = send(pane);
  tellReport(pane, read(report()));
  expect(await pin()).toBe(true);
  expect(piPinLost(identity)).toBe(false);
  const next = send(pane);
  tellReport(pane, read(report()));
  tellReport(pane, read(null));
  await expect(next.pin()).rejects.toMatchObject({ code: "pending_target_changed" });
});

const shot = (pane: string, shown: ReportRead["report"]) => async () =>
  ({ panes: [{ pane_id: pane, ...(shown ? { agent_session: shown } : {}) }] }) as unknown as SessionSnapshot;
const gone = () => answerSnapshot(async () => ({ panes: [] }) as unknown as SessionSnapshot);

it("takes every pane of herdr's snapshot answer as a read of its report", async () => {
  const { pane, identity, pin } = send();
  await pin();
  await answerSnapshot(shot(pane, report()));
  expect(piPinLost(identity)).toBe(false);
  await answerSnapshot(shot(pane, null));
  expect(piPinLost(identity)).toBe(true);
});

it("judges a pin made later on what its message's owner heard, also a report the pane's log let go (pane gone, or reads overflowed)", async () => {
  const empty = send();
  tellReport(empty.pane, read(report()));
  await gone();
  // herdr names nothing once the pane is back: its owner heard the sighting the ended log let go
  tellReport(empty.pane, read(null));
  await expect(empty.pin()).rejects.toMatchObject({ code: "pending_target_changed" });
  const late = send(), oldAsked = reportClock();
  tellReport(late.pane, read(report()));
  // a read asked before the send arrived, answered last: dropping it after the report must not hide the report's drop
  tellReport(late.pane, read(null, oldAsked));
  for (let count = 0; count < 256; count++) tellReport(late.pane, read(null));
  await expect(late.pin()).rejects.toMatchObject({ code: "pending_target_changed" });
  const misses = send();
  for (let count = 0; count < 257; count++) tellReport(misses.pane, read(null));
  expect(await misses.pin()).toBe(true);
});

it("keeps the logs of the panes herdr shows and a bounded few that ended; what follows one that went for good holds", async () => {
  const followed = send();
  await followed.pin();
  tellReport(followed.pane, read(report()));
  const panes = Array.from({ length: 80 }, () => crypto.randomUUID());
  for (const pane of panes) tellReport(pane, read(report()));
  await gone();
  expect(reportLogsKept()).toBeLessThanOrEqual(64);
  expect(piPinLost(later(followed.identity))).toBe(true);
  const fresh = send(panes[0]);
  tellReport(fresh.pane, read(report()));
  expect(await fresh.pin()).toBe(true);
  expect(piPinLost(fresh.identity)).toBe(false);
});

it("follows a pane herdr moved under a new ID, judging what either ID's reads showed", async () => {
  const { pane, identity, pin } = send();
  await pin();
  tellReport(pane, read(report()));
  const moved = crypto.randomUUID();
  moveReports(pane, moved);
  tellReport(moved, read(null));
  expect(piPinLost(identity)).toBe(true);
  const other = send(), destination = crypto.randomUUID();
  await other.pin();
  tellReport(destination, read(report()));
  const missAsked = reportClock();
  tellReport(other.pane, read(null, missAsked));
  moveReports(other.pane, destination);
  expect(piPinLost(other.identity)).toBe(true);
});

it("makes no pin from a send under way while herdr moved a pane, which it cannot place", async () => {
  const { pane, pin } = send();
  const away = crypto.randomUUID();
  moveReports(pane, away);
  moveReports(away, pane);
  await expect(pin()).rejects.toMatchObject({ code: "pending_target_changed" });
});

it("tells what is in flight that herdr moved a pane, and nothing once it is done", async () => {
  const flight = holdMoves(reportClock()), from = crypto.randomUUID();
  expect(flight.movedAt).toBeUndefined();
  moveReports(from, from + "-b");
  const heard = flight.movedAt;
  expect(heard).toBeGreaterThan(flight.since);
  releaseMoves(flight);
  moveReports(from + "-b", from);
  expect(flight.movedAt).toBe(heard);
});

it("rebuilds no log from an answer to a read asked before herdr told the pane closed", async () => {
  const before = reportLogsKept();
  for (let pane = 0; pane < 1500; pane++) {
    const id = crypto.randomUUID(), asked = reportClock();
    tellReport(id, read(null));
    forgetReports(id);
    tellReport(id, read(report(), asked));
  }
  expect(reportLogsKept()).toBe(before);
});

it("pins a message to the first target any send's lookup of it confirmed, and holds every send that arrived before one that differs", async () => {
  const pane = crypto.randomUUID(), message: PendingIdentity = { agent: "pi", terminalId: "t", session: null };
  const first = lookup(pane), other = lookup(pane, { ...target, selection: "g2" });
  ownPiSend(message, first);
  ownPiSend(message, other);
  const arrivedBefore = reportClock();
  await first.looked;
  await other.looked;
  expect(message.piSession).toMatchObject({ selection: "g1" });
  expect(piPinLost({ ...message, piSince: arrivedBefore })).toBe(true);
  const after: PendingIdentity = { ...message, piSince: reportClock() };
  expect(await pinPiSubmitted(after, lookup(pane))).toBe(true);
  expect(after.piSession).toBe(message.piSession);
});

it("takes no pin from a lookup that confirmed nothing; a pane move while a message's sends are under way is a loss for them", async () => {
  const pane = crypto.randomUUID(), message: PendingIdentity = { agent: "pi", terminalId: "t", session: null };
  const none = lookup(pane, null);
  ownPiSend(message, none);
  await none.looked;
  expect(message.piSession).toBeUndefined();
  // another pane moves before any lookup of the message confirmed a target: its owner heard it all the same
  moveReports(crypto.randomUUID(), crypto.randomUUID());
  const confirmed = lookup(pane);
  ownPiSend(message, confirmed);
  await confirmed.looked;
  expect(message.piSession).toMatchObject({ selection: "g1" });
  expect(piPinLost({ ...message, piSince: none.since })).toBe(true);
  expect(piPinLost({ ...message, piSince: confirmed.since })).toBe(false);
});

it("judges a message's pin on what its owner heard before any lookup confirmed it, also a sighting the pane's log let go", async () => {
  const pane = crypto.randomUUID(), message: PendingIdentity = { agent: "pi", terminalId: "t", session: null };
  const first = lookup(pane, null);
  ownPiSend(message, first);
  await first.looked;
  tellReport(pane, read(report()));
  for (let miss = 0; miss < 300; miss++) tellReport(pane, read(null));
  const retry = lookup(pane);
  ownPiSend(message, retry);
  await retry.looked;
  expect(piPinLost({ ...message, piSince: first.since })).toBe(true);
  // the retry's own read naming nothing, asked after the sighting, holds the retry too
  tellReport(pane, read(null));
  expect(piPinLost({ ...message, piSince: retry.since })).toBe(true);
});

it("judges a message's pin on herdr's reports from its first send, whichever send's lookup made it", async () => {
  const pane = crypto.randomUUID(), message: PendingIdentity = { agent: "pi", terminalId: "t", session: null };
  const original = lookup(pane);
  ownPiSend(message, original);
  tellReport(pane, read(report()));
  const duplicate = lookup(pane);
  tellReport(pane, read(null));
  ownPiSend(message, duplicate);
  await duplicate.looked;
  expect(message.piSession).toMatchObject({ selection: "g1" });
  expect(piPinLost({ ...message, piSince: original.since })).toBe(true);
});

it("pins a message to a target its lookup confirmed in another terminal, so a send in the message's own terminal never goes", async () => {
  const pane = crypto.randomUUID(), message: PendingIdentity = { agent: "pi", terminalId: "t", session: null };
  const elsewhere = lookup(pane, { ...target, terminalId: "other" });
  ownPiSend(message, elsewhere);
  await elsewhere.looked;
  expect(message.piSession).toMatchObject({ terminalId: "other" });
  await expect(pinPiSubmitted({ ...message, piSince: reportClock() }, lookup(pane))).rejects.toMatchObject({ code: "pending_target_changed" });
});
