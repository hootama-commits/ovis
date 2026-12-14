import type { RuntimeFallback } from "../../../packages/protocol/machines.ts";
import { CoreStartFailed, NoHerdrCoreError, type ServedRuntime, setRuntime } from "./runtime.ts";
import type { RuntimeChoice } from "./runtime-choice.ts";

export interface StartedRuntime {
  /** the runtime this server serves: herdr after a fallback */
  choice: RuntimeChoice;
  served: ServedRuntime | null;
  fallback?: RuntimeFallback;
}

/**
 * Starts the runtime chooseRuntime picked. Only a herdr-core that could not be found, started or reached
 * (CoreStartFailed) falls back to herdr, so the server stays up and Settings can say why; any other error stops
 * the server, as does every error when OVIS_RUNTIME named herdr-core (the desktop app serves its own and nothing
 * else).
 */
export async function startChosenRuntime(choice: RuntimeChoice, start: () => Promise<ServedRuntime | null>): Promise<StartedRuntime> {
  setRuntime(choice.runtime);
  try {
    return { choice, served: await start() };
  } catch (err) {
    if (choice.runtime !== "herdr-core" || choice.source === "env" || !(err instanceof CoreStartFailed)) throw err;
    const saved = choice.source === "saved";
    console.error(`The herdr-core ${saved ? "chosen in Settings" : `found on this PC (${choice.reason})`} cannot start (${err.message}); serving herdr.`);
    setRuntime("herdr");
    return { choice: { ...choice, runtime: "herdr" }, served: null, fallback: saved && err instanceof NoHerdrCoreError ? "no_herdr_core" : "herdr_core_failed" };
  }
}
