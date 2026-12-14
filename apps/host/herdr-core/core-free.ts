/**
 * `ovis-server core-free`: whether a server could serve the core hc in this process's environment reaches, as S3's lock
 * on it says (core-lock.ts takeCoreLock), taken and let go of at once. The desktop app asks it before it moves its
 * server to another session (apps/desktop/src/coreSession.ts), so it stops nothing for a session another Ovis serves.
 * Exit 0: free. Exit 3: another Ovis holds it, and its refusal (refusalText) is printed. Exit 1: the core's lock could
 * not be worked out, and why is printed.
 */
import { coreSocket } from "../../../packages/hc/core-socket.ts";
import { coreEndpoint, readServer, refusalText, takeCoreLock } from "./core-lock.ts";

export async function coreFree(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): Promise<number> {
  try {
    const named = coreEndpoint(coreSocket({ env }).path, platform);
    const release = takeCoreLock(named, platform);
    if (release === null) {
      console.log(refusalText(await readServer(named.path), named.path));
      return 3;
    }
    release();
    return 0;
  } catch (error) {
    console.log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) process.exit(await coreFree());
