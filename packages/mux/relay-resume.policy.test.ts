import { describe, expect, it } from "bun:test";
import { RESUME_STALE_GENERATION, RESUME_UNKNOWN_SESSION } from "../crypto/resume-keys.ts";
import { attemptCut, attemptMissed, attemptReached, nextResumeStep, releaseQueuedKeys, RESUME_ANSWER_MS } from "./relay-resume.ts";
import type { AttemptReport, DirectLaneState, LaneEnd, LaneReport, ResumeStep, SuspensionUse } from "./relay-resume.ts";

const answered: LaneEnd = { kind: "answered" };
const closed: LaneEnd = { kind: "closed" };
const stale: LaneEnd = { kind: "refused", code: RESUME_STALE_GENERATION };
const unknown: LaneEnd = { kind: "refused", code: RESUME_UNKNOWN_SESSION };
const relay = (end: LaneEnd): LaneReport => ({ route: "relay", end });
const direct = (state: DirectLaneState, end: LaneEnd = closed): LaneReport => ({ route: "direct", end, direct: state });
const every = (lanes: LaneReport[], pcOnline = true): AttemptReport => ({ kind: "every", lanes, pcOnline, proven: false });
const recovery = (lanes: LaneReport[]): AttemptReport => ({ kind: "direct", lanes, pcOnline: false, proven: false });

/** The relay kept or dropped what followed its genuine answer, and a direct socket read its `assigned`. */
const missOpened = every([relay(answered), direct("open", stale)]);
/** The relay's answer and no proof, with no direct lane at all. */
const missRelayOnly = every([relay(answered)]);
/** No lane reached the PC: no hint, no direct open, no checked answer. */
const unreached = every([relay(closed), direct("asked")], false);

const facts = { windowOver: false, genLeft: true, mayResume: true };

/** The step before each attempt of a suspension: the first comes before any attempt, then one after each in turn. */
function schedule(attempts: readonly AttemptReport[], given: Partial<typeof facts> = {}): { steps: ResumeStep[]; used: SuspensionUse } {
  let used: SuspensionUse = { misses: 0, recovery: false };
  const steps: ResumeStep[] = [nextResumeStep({ used, ...facts, ...given }).step];
  for (const last of attempts) {
    const next = nextResumeStep({ last, used, ...facts, ...given });
    used = next.used;
    steps.push(next.step);
  }
  return { steps, used };
}

describe("Attempt rule (Sol2 M1): the seven steps over schedules of attempts", () => {
  it("a miss with a direct socket, the recovery attempt, and the hello after it misses", () => {
    expect(schedule([missOpened, recovery([direct("open", answered)])]).steps).toEqual(["every", "direct", "hello"]);
  });

  it("the handover schedule: a miss with no direct socket, a miss in which one opens, the recovery attempt, the hello", () => {
    expect(schedule([missRelayOnly, missOpened, recovery([direct("open", answered)])]).steps).toEqual(["every", "every", "direct", "hello"]);
  });

  it("uses the recovery attempt up when it never reaches the PC", () => {
    expect(schedule([missOpened, recovery([direct("asked")])]).steps).toEqual(["every", "direct", "hello"]);
  });

  it("gives the hello at once when every lane said 4011", () => {
    expect(schedule([every([relay(unknown), direct("open", unknown)])]).steps).toEqual(["every", "hello"]);
  });

  it("gives the hello at once when every lane that reached the PC said 4011, a direct socket that failed or was never opened saying nothing (E-12)", () => {
    expect(schedule([every([direct("failed"), relay(unknown)], false)]).steps).toEqual(["every", "hello"]);
    expect(schedule([every([relay(unknown), direct("asked")], false)]).steps).toEqual(["every", "hello"]);
  });

  it("reads no 4011 into an attempt that reached the PC on no lane, or one whose other reached lane was not refused (E-12)", () => {
    expect(schedule([unreached]).steps).toEqual(["every", "every"]);
    // the direct socket that opened reached the PC and was not refused: no hello, the recovery attempt as before
    expect(schedule([every([relay(unknown), direct("open", closed)])]).steps).toEqual(["every", "direct"]);
  });

  it.each([["the window is over", { windowOver: true }], ["no generation is left", { genLeft: false }], ["mayResume says no", { mayResume: false }]] as const)(
    "gives the hello where the recovery attempt was due when %s", (_why, given) => {
      expect(nextResumeStep({ last: missOpened, used: { misses: 0, recovery: false }, ...facts, ...given }).step).toBe("hello");
    });

  it("counts no miss for an attempt that did not reach the PC, and does not clear the count either", () => {
    expect(schedule([missRelayOnly, unreached, missRelayOnly]).steps).toEqual(["every", "every", "every", "hello"]);
    expect(attemptMissed(unreached)).toBe(false);
  });

  it("reads a valid answer with no proof as a miss that keeps the direct socket it opened", () => {
    const answeredNoHint = every([relay(answered), direct("open", stale)], false);
    expect(attemptReached(answeredNoHint)).toBe(true);
    expect(schedule([answeredNoHint]).steps).toEqual(["every", "direct"]);
  });

  // Sol3 M1: the recovery attempt is the suspension's last attempt
  it("gives the hello after a recovery attempt that never reached the PC, with one miss counted, and not a race on every lane", () => {
    const result = schedule([missOpened, recovery([direct("asked")])]);
    expect(result.steps).toEqual(["every", "direct", "hello"]);
    expect(result.used).toEqual({ misses: 1, recovery: true });
  });

  it("gives the hello after a recovery attempt that reached the PC and missed", () => {
    expect(schedule([missOpened, recovery([direct("open", answered)])]).used).toEqual({ misses: 2, recovery: true });
  });

  // Sol3 M2: a cut direct open counts at the two-miss cutoff only
  it("gives the recovery attempt after two misses of which the last cut a direct open, and the hello after it", () => {
    const cut = every([relay(answered), direct("dialled")]);
    expect(attemptCut(cut)).toBe(true);
    expect(schedule([missRelayOnly, cut, recovery([direct("open", answered)])]).steps).toEqual(["every", "every", "direct", "hello"]);
  });

  it("gives an attempt on every lane after a first miss that cut a direct open", () => {
    expect(schedule([every([relay(answered), direct("dialled")])]).steps).toEqual(["every", "every"]);
  });

  it.each([["a direct candidate that had already failed", direct("failed")], ["no direct candidate", undefined]] as const)(
    "gives the hello after two misses with %s", (_why, lane) => {
      const miss = every([relay(answered), ...lane ? [lane] : []]);
      expect(attemptCut(miss)).toBe(false);
      expect(schedule([miss, miss]).steps).toEqual(["every", "every", "hello"]);
    });

  // Sol4 M1: only the direct carrier's `assigned` is an open
  it.each(["dialled", "asked"] as const)("reads a direct lane still %s at the end of a miss as a cut, not an open", (state) => {
    const miss = every([relay(answered), direct(state)]);
    expect(schedule([miss]).steps).toEqual(["every", "every"]);
    expect(schedule([miss, miss]).steps).toEqual(["every", "every", "direct"]);
  });

  it("gives the hello after two misses whose direct lane failed", () => {
    const miss = every([relay(answered), direct("failed")]);
    expect(schedule([miss, miss]).steps).toEqual(["every", "every", "hello"]);
  });

  // Sol4 m1: reach is read from a checked answer too
  it("counts two misses that each drew a genuine answer over a relay with no pc_online, and recovers when the last cut a direct open", () => {
    const cut = every([relay(answered), direct("dialled")], false);
    const plain = every([relay(answered)], false);
    expect(schedule([cut, cut]).steps).toEqual(["every", "every", "direct"]);
    expect(schedule([plain, plain]).steps).toEqual(["every", "every", "hello"]);
  });

  // the fourth review's note on termination
  it("never reads an attempt with no lane as every lane refused, and gives the hello after a recovery attempt with no lane by step 3", () => {
    expect(schedule([every([], false)]).steps).toEqual(["every", "every"]);
    expect(schedule([missOpened, recovery([])]).steps).toEqual(["every", "direct", "hello"]);
  });

  it("makes the recovery attempt once in a suspension, whatever follows", () => {
    // a second open after the recovery attempt was used up never brings it back
    const used = { misses: 1, recovery: true };
    expect(nextResumeStep({ last: missOpened, used, ...facts }).step).toBe("hello");
  });
});

describe("Release rule (Sol4 M3): keys that waited in the pane for a provisional carrier", () => {
  // an attempt starts at 0 s, its answer is taken at 1 s, `ls` and Enter are typed at 1.1 s
  const deadline = RESUME_ANSWER_MS;
  const proven = { attempt: 3, deadline };
  const list = { attempt: 3, flushed: false };

  it("Queued input at the deadline: goes in the proof's flush before the deadline, and holds at it and after it", () => {
    expect(releaseQueuedKeys({ list, proven, gateOpen: true, now: deadline - 1 })).toBe("go");
    expect(releaseQueuedKeys({ list, proven, gateOpen: true, now: deadline })).toBe("hold");
    expect(releaseQueuedKeys({ list, proven, gateOpen: true, now: deadline + 400 })).toBe("hold");
  });

  it("reads the time of the send, not of the proof: a proof handled at 4.999 s whose flush runs at 5 s holds", () => {
    const atProof = releaseQueuedKeys({ list, proven, gateOpen: true, now: deadline - 1 });
    const atSend = releaseQueuedKeys({ list, proven, gateOpen: true, now: deadline });
    expect([atProof, atSend]).toEqual(["go", "hold"]);
  });

  it("holds for a proof that names another attempt than the list's", () => {
    expect(releaseQueuedKeys({ list, proven: { attempt: 4, deadline }, gateOpen: true, now: 1_200 })).toBe("hold");
  });

  it("Gate closed at the proof (Q28): the keys go to the held draft, and a later open gate sends nothing of the list", () => {
    expect(releaseQueuedKeys({ list, proven, gateOpen: false, now: 4_900 })).toBe("hold");
    // the pong comes back before the deadline: the list had its one flush, so it is not sent then either
    expect(releaseQueuedKeys({ list: { ...list, flushed: true }, proven, gateOpen: true, now: 4_950 })).toBe("hold");
  });
});
