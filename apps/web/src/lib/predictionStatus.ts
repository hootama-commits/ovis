/**
 * Why the pane in use draws typing ahead of its echo or not (terminalInput/predict.ts), for Settings > Terminal: the mount
 * of the active pane tells it at each change (useTerminalMount.ts onPredictionStatus).
 */
import { useSyncExternalStore } from "react";
import type { PredictStatus } from "./terminalInput/predict.ts";

let current: PredictStatus | null = null;
const listeners = new Set<() => void>();

export const predictionStatus = {
  get: (): PredictStatus | null => current,
  set: (status: PredictStatus | null): void => {
    if (status === current) return;
    current = status;
    for (const listener of [...listeners]) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export function usePredictionStatus(): PredictStatus | null {
  return useSyncExternalStore(predictionStatus.subscribe, predictionStatus.get, predictionStatus.get);
}
