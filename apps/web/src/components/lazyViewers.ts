/** The file and diff viewers, loaded when first opened: from the app and from inside the files dialog, one wrapper each. */
import { lazyComponent } from "../lib/lazyChunk.ts";

export const FileViewer = lazyComponent(() => import("./FileViewer.tsx").then((m) => m.FileViewer));
export const RepoDiffViewer = lazyComponent(() => import("./RepoDiffViewer.tsx").then((m) => m.RepoDiffViewer));
