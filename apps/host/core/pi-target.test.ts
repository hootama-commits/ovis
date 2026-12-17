import { expect, it } from "bun:test";
import type { SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { answerSnapshot, forgetReports, holdMoves, moveReports, releaseMoves, reportClock, reportLogsKept, tellReport, type ReportRead } from "../herdr/report-clock.ts";
import type { PendingIdentity } from "../panes/pending-input.ts";
import { piPinLost, pinPiTarget } from "./pi-target.ts";

const named = "/home/me/.pi/sessions/s.jsonl";
const report = (value = named, extra: Partial<{ agent: string; source: string; kind: string }> = {}) =>
  ({ agent: "pi", source: "herdr:pi", kind: "path", value, ...extra });
const target = { path: named, named, fileIdentity: "1:1", selection: "g1", terminalId: "t" };
/** A read asked now and answered at once, unless `asked` says when it was asked. */
const read = (shown: ReportRead["report"], asked = reportClock()): ReportRead => ({ startedAt: asked, endedAt: reportClock(), report: shown });
/** A send arriving now on a fresh pane, pinned by its own lookup (which confirmed `target`). */
function send(pane = crypto.randomUUID()) {
  const since = reportClock();
  const identity: PendingIdentity = { agent: "pi", terminalId: "t", session: null };
  const look = { found: null, seen: target, paneId: pane, since, moves: holdMoves(since) } as unknown as Parameters<typeof pinPiTarget>[1];
  return { pane, identity, pin: () => pinPiTarget(identity, look) };
}
const later = (identity: PendingIdentity): PendingIdentity => ({ ...identity, piSince: reportClock() });

it("holds a send on a miss asked after a sighting was answered, never one arriving after that loss", () => {
  const { pane, identity, pin } = send();
  expect(pin()).toBe(true);
  tellReport(pane, read(report()));
  expect(piPinLost(identity)).toBe(false);
  tellReport(pane, read(null));
  expect(piPinLost(identity)).toBe(true);
  expect(piPinLost(later(identity))).toBe(false);
});

it("never judges two reads it cannot order: a miss asked before the sighting was answered", () => {
  const { pane, identity, pin } = send();
  pin();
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
])("holds on a report naming %s", (_case, other) => {
  const { pane, identity, pin } = send();
  pin();
  tellReport(pane, read(other));
  expect(piPinLost(identity)).toBe(true);
});

it("never holds on misses when no read ever saw the report (hc, or herdr's Pi integration silent)", () => {
  const { pane, identity, pin } = send();
  pin();
  for (let count = 0; count < 3; count++) tellReport(pane, read(null));
  expect(piPinLost(identity)).toBe(false);
});

it("judges the reads answered before the pin was made, from the send's arrival on, and none asked before it", () => {
  const pane = crypto.randomUUID();
  tellReport(pane, read(report(`${named}.other`)));
  const { identity, pin } = send(pane);
  tellReport(pane, read(report()));
  expect(pin()).toBe(true);
  expect(piPinLost(identity)).toBe(false);
  const next = send(pane);
  tellReport(pane, read(report()));
  tellReport(pane, read(null));
  expect(() => next.pin()).toThrow(expect.objectContaining({ code: "pending_target_changed" }));
});

const shot = (pane: string, shown: ReportRead["report"]) => async () =>
  ({ panes: [{ pane_id: pane, ...(shown ? { agent_session: shown } : {}) }] }) as unknown as SessionSnapshot;
const gone = () => answerSnapshot(async () => ({ panes: [] }) as unknown as SessionSnapshot);

it("takes every pane of herdr's snapshot answer as a read of its report", async () => {
  const { pane, identity, pin } = send();
  pin();
  await answerSnapshot(shot(pane, report()));
  expect(piPinLost(identity)).toBe(false);
  await answerSnapshot(shot(pane, null));
  expect(piPinLost(identity)).toBe(true);
});

it("counts a report the log dropped as unknown for a pin made later, whether herdr showed the pane gone or reads overflowed", async () => {
  const empty = send();
  tellReport(empty.pane, read(report()));
  await gone();
  expect(() => empty.pin()).toThrow(expect.objectContaining({ code: "pending_target_changed" }));
  const late = send(), oldAsked = reportClock();
  tellReport(late.pane, read(report()));
  // a read asked before the send arrived, answered last: dropping it after the report must not hide the report's drop
  tellReport(late.pane, read(null, oldAsked));
  for (let count = 0; count < 256; count++) tellReport(late.pane, read(null));
  expect(() => late.pin()).toThrow(expect.objectContaining({ code: "pending_target_changed" }));
  const misses = send();
  for (let count = 0; count < 257; count++) tellReport(misses.pane, read(null));
  expect(misses.pin()).toBe(true);
});

it("keeps the logs of the panes herdr shows and a bounded few that ended; what follows one that went for good holds", async () => {
  const followed = send();
  followed.pin();
  tellReport(followed.pane, read(report()));
  const panes = Array.from({ length: 80 }, () => crypto.randomUUID());
  for (const pane of panes) tellReport(pane, read(report()));
  await gone();
  expect(reportLogsKept()).toBeLessThanOrEqual(64);
  expect(piPinLost(later(followed.identity))).toBe(true);
  const fresh = send(panes[0]);
  tellReport(fresh.pane, read(report()));
  expect(fresh.pin()).toBe(true);
  expect(piPinLost(fresh.identity)).toBe(false);
});

it("follows a pane herdr moved under a new ID, judging what either ID's reads showed", () => {
  const { pane, identity, pin } = send();
  pin();
  tellReport(pane, read(report()));
  const moved = crypto.randomUUID();
  moveReports(pane, moved);
  tellReport(moved, read(null));
  expect(piPinLost(identity)).toBe(true);
  const other = send(), destination = crypto.randomUUID();
  other.pin();
  tellReport(destination, read(report()));
  const missAsked = reportClock();
  tellReport(other.pane, read(null, missAsked));
  moveReports(other.pane, destination);
  expect(piPinLost(other.identity)).toBe(true);
});

it("follows a pane moved away and back to where it is now, in a bounded walk", () => {
  const { pane, identity, pin } = send();
  const away = crypto.randomUUID();
  moveReports(pane, away);
  moveReports(away, pane);
  expect(pin()).toBe(true);
  tellReport(pane, read(report()));
  tellReport(pane, read(null));
  expect(piPinLost(identity)).toBe(true);
});

it("keeps herdr's moves only in what is in flight across them, and none once that is done", () => {
  const flight = holdMoves(reportClock()), from = crypto.randomUUID();
  for (let move = 0; move < 4096; move++) moveReports(move % 2 ? from + "-b" : from, move % 2 ? from : from + "-b");
  expect(flight.moves).toHaveLength(4096);
  releaseMoves(flight);
  expect(flight.moves).toHaveLength(0);
  moveReports(from, from + "-c");
  expect(flight.moves).toHaveLength(0);
});

it("tells an answer asked before herdr moved its pane by the terminal it names (p -> q, then r -> p)", () => {
  const original = crypto.randomUUID(), away = crypto.randomUUID();
  const resident = send();
  resident.pin();
  tellReport(resident.pane, read(report()), "terminal-r");
  tellReport(original, read(null), "terminal-p");
  // a snapshot asked now, answered after both moves
  const asked = reportClock(), flight = holdMoves(asked);
  moveReports(original, away);
  moveReports(resident.pane, original);
  // what it says of the original ID names the first terminal: the moved pane's, at its new ID, never the resident's
  tellReport(original, read({ ...report(), value: "/elsewhere" }, asked), "terminal-p", flight);
  expect(piPinLost(resident.identity)).toBe(false);
  // naming the resident's own terminal, it is the resident's
  tellReport(original, read(null, asked), "terminal-r", flight);
  expect(piPinLost(resident.identity)).toBe(true);
  releaseMoves(flight);
});

it("rebuilds no log from an answer to a read asked before herdr told the pane closed", () => {
  const before = reportLogsKept();
  for (let pane = 0; pane < 1500; pane++) {
    const id = crypto.randomUUID(), asked = reportClock();
    tellReport(id, read(null));
    forgetReports(id);
    tellReport(id, read(report(), asked), "t-" + id);
  }
  expect(reportLogsKept()).toBe(before);
});
