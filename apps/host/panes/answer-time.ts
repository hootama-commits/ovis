import type { MuxClock } from "../../../packages/mux/relay-mux-engine.ts";

/** A clock of a test's own for an answer's deadline (PromptRequestOptions.clock), moved by hand. */
export type AnswerClock = MuxClock;

/**
 * An answer's deadline, `deadlineMs` from now, and every wait and check of it. With no clock given these are the wall
 * clock's own timers (Bun.sleep, AbortSignal.timeout); a test's clock takes all of them, so none of them races the
 * real clock while the others wait on the test.
 */
export function answerTime(clock: AnswerClock | undefined, deadlineMs: number, request: AbortSignal) {
  const now = (): number => clock ? clock.now() : Date.now();
  const sleep: (ms: number) => Promise<void> = !clock ? Bun.sleep
    : (ms) => ms <= 0 ? Promise.resolve() : new Promise((resolve) => { clock.setTimeout(resolve, ms); });
  const lapsesIn = (ms: number): AbortSignal => {
    if (!clock) return AbortSignal.timeout(ms);
    const lapse = new AbortController();
    clock.setTimeout(() => lapse.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
    return lapse.signal;
  };
  const deadlineAt = now() + deadlineMs;
  return {
    now, sleep, lapsesIn, deadlineAt, deadline: AbortSignal.any([request, lapsesIn(deadlineMs)]),
    until: (at: number): Promise<void> => sleep(Math.max(0, at - now())), left: (): number => Math.max(0, deadlineAt - now()),
  };
}
