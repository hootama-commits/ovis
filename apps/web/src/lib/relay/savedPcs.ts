import { lazyChunk } from "../lazyChunk.ts";

/**
 * The saved PCs' own module (updateFlow.ts), loaded without the relay shell: a screen that forgets a saved PC takes only
 * what it needs. It is the one module the shell runs, so the versions it keeps are the shell's.
 */
export const loadSavedPcs = lazyChunk(() => import("./updateFlow.ts"));
