import { closeSync, constants, existsSync, openSync } from "node:fs";
import { join } from "node:path";

import { ownMoveIds } from "./runtime-move-journal.ts";

/** the marker of the one-time move suggestion's answer in the server's state folder: made once, never rewritten or removed */
export const MOVE_ANSWER_FILE = "move-suggestion-answered";

/**
 * Whether this server ever tried a move to herdr-core, read as "a move that was journaled": any journal it kept, the
 * ones set aside after a done move and its switch back included. Read only. A move accepted and then cancelled while it
 * waited, or one that failed before its first journal (runtime-move-run.ts writes it after the lock, the build and the
 * plan's recheck), left none, so such a PC can still be offered the suggestion once.
 */
export function moveTried(stateDir: string, port: number): boolean {
  // the desktop app's import keeps its journals under `import`, whichever port the app listens on
  return ownMoveIds(stateDir, port).size > 0 || ownMoveIds(stateDir, "import").size > 0;
}

export function moveAnswered(stateDir: string): boolean {
  return existsSync(join(stateDir, MOVE_ANSWER_FILE));
}

/**
 * Marks the suggestion answered: the marker is created with O_CREAT|O_EXCL and nothing ever writes or removes it, so
 * no other server on this folder, however stale its view, can take the answer back. Marking again is a no-op; a write
 * that fails throws and leaves the folder as it was.
 */
export function markMoveAnswered(stateDir: string): void {
  const path = join(stateDir, MOVE_ANSWER_FILE);
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" || existsSync(path)) return;
    throw error;
  }
}
