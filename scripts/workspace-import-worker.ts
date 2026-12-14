import { scanWorkspaceBatch } from "./workspace-imports.ts";

self.addEventListener("message", (event: MessageEvent<{ readonly files: readonly string[]; readonly dirOf: ReadonlyMap<string, string> }>) => {
  const { files, dirOf } = event.data;
  self.postMessage(scanWorkspaceBatch(files, dirOf));
}, { once: true });
