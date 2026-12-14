import { fileTask, type FileOperation } from "../../platform/file-pool.ts";
import type { InfoOperation } from "./file-view.ts";
import type { FileTaskHandlers } from "./file-tasks.ts";

async function typeOnly(others: Omit<FileTaskHandlers, "info">): Promise<InfoOperation["result"]> {
  // @ts-expect-error An unknown operation cannot be sent to the pool.
  void fileTask({ op: "missing", path: "notes.txt" });
  // @ts-expect-error File info requires a string path, not a number.
  void fileTask({ op: "info", path: 5 });
  // A caller's own shape for a registered name is not what the pool runs: info takes a path and gives FileInfo | null.
  type Other = FileOperation<"info", { readonly cwd: string }, boolean>;
  // @ts-expect-error The pool takes info's request from its producer, so a cwd is not info's request.
  void fileTask<"info">({ op: "info", cwd: "." } satisfies Other["request"]);
  // @ts-expect-error The pool takes info's result from its producer, so it is not a boolean.
  const flag: Other["result"] = await fileTask({ op: "info", path: "notes.txt" });
  // @ts-expect-error The worker must implement every operation, including info.
  const missing: FileTaskHandlers = others;
  // @ts-expect-error A walk result cannot be sent back for an info request.
  const wrong: FileTaskHandlers = { ...others, info: () => ["notes.txt"] };
  void flag; void missing; void wrong;
  return fileTask({ op: "info", path: "notes.txt" });
}
void typeOnly;
