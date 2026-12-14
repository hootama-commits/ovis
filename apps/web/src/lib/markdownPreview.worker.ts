// Parses a Markdown file for the viewer's Preview off the page (apps/web/src/lib/markdownPreview.ts): an
// input the parser handles slowly stalls this worker, which is ended past its budget, never the tab.
import type { MarkdownBlock } from "../../../../packages/protocol/markdown.ts";
import { previewBlocks } from "./markdownCommonmark.ts";
import { serveOffThread } from "./offThread.ts";

serveOffThread<string, MarkdownBlock[] | null>((text) => ({ result: previewBlocks(text) }));
