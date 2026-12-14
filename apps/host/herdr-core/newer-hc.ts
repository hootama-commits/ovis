import { dirname, join } from "node:path";
import { selectedHc } from "../../../packages/hc/app-hc.ts";
import { appCore, readAppSession } from "../../../packages/hc/app-session.ts";
import { hcVersion } from "./discovery.ts";

type Env = Record<string, string | undefined>;

const VERSION_TIMEOUT_MS = 10_000;

/**
 * Whether the hc the desktop app's next start of its core runs (its hc-current, packages/hc/app-hc.ts) is newer than
 * `running`, the version the core's hello named: only the desktop app's server (OVIS_DESKTOP_APP, its
 * OVIS_APP_SESSION_FILE in `env`) asks, only of a core positively the app's (appCore for hc in `hcEnv`), whose
 * version was read whole. Any other core's next start is not the app's to promise.
 */
export async function newerHcWaiting(running: string, env: Env, hcEnv: Env): Promise<boolean> {
  const file = env["OVIS_DESKTOP_APP"] === "1" ? env["OVIS_APP_SESSION_FILE"] : undefined;
  if (!file || version(running) === null || appCore(hcEnv, readAppSession(file)).kind !== "app") return false;
  const next = selectedHc(join(dirname(file), "bin"), process.platform === "win32" ? "herdr-core.exe" : "herdr-core");
  const said = next === null ? null : await hcVersion(next, env, VERSION_TIMEOUT_MS);
  const [a, b] = [said === null ? null : version(said), version(running)];
  if (a === null || b === null) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

/** an hc version read whole (0.1.23, as hello and `hc --version` name it), else null */
function version(text: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return match ? match.slice(1).map(Number) : null;
}
