import type { MuxClock } from "../../../packages/mux/relay-mux-engine.ts";

export const RELAY_ORIGIN = "https://relay.ovis.invalid";
export const relayClock: MuxClock = {
  now: () => performance.now(),
  setTimeout: (callback, milliseconds) => {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  },
};
