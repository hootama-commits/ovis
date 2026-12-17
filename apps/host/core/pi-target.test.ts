import { expect, it } from "bun:test";
import type { SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { answerSnapshot, moveReports, paneGoneAt, reportClock, tellReport, type ReportRead } from "../herdr/report-clock.ts";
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
  const look = { found: null, seen: target, paneId: pane, since } as unknown as Parameters<typeof pinPiTarget>[1];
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

it("counts a read the pane no longer keeps, asked after the send arrived, as a loss", () => {
  const { pane, pin } = send();
  for (let count = 0; count < 257; count++) tellReport(pane, read(null));
  expect(() => pin()).toThrow(expect.objectContaining({ code: "pending_target_changed" }));
});

it("takes every pane of herdr's snapshot answer as a read of its report, and a pane missing from it as gone", async () => {
  const { pane, identity, pin } = send();
  pin();
  const shot = (shown: ReportRead["report"]) => async () => ({ panes: [{ pane_id: pane, ...(shown ? { agent_session: shown } : {}) }] }) as unknown as SessionSnapshot;
  await answerSnapshot(shot(report()));
  expect(piPinLost(identity)).toBe(false);
  await answerSnapshot(shot(null));
  expect(piPinLost(identity)).toBe(true);
  const before = reportClock();
  await answerSnapshot(async () => ({ panes: [] }) as unknown as SessionSnapshot);
  expect(paneGoneAt(pane)).toBeGreaterThan(before);
});

it("follows a pane herdr moved under a new ID", () => {
  const { pane, identity, pin } = send();
  pin();
  tellReport(pane, read(report()));
  const moved = crypto.randomUUID();
  moveReports(pane, moved);
  tellReport(moved, read(null));
  expect(piPinLost(identity)).toBe(true);
});
