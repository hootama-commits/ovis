/** Process lookups the agents share: whether an argv runs an agent, and the Windows process table read once per few seconds. */

import { recentWindowsProcessTable, tryWindowsProcessTable, windowsProcessTable, type ProcessRow } from "../../platform/windows-processes.ts";

/**
 * An agent run natively or as a bun/node script, as process_info names either: `executable`
 * matches its binary or script path (a Windows process comes with backslashes and `.exe`).
 */
export function runsAgent(argv: readonly string[], executable: RegExp): boolean {
  return executable.test(argv[0] ?? "") ||
    (/(^|[\\/])(?:bun|node)(?:\.exe)?$/i.test(argv[0] ?? "") && executable.test(argv[1] ?? ""));
}

const PROCESS_TABLE_MS = 5000;
let processTable: { at: number; rows: Promise<ProcessRow[]> } | null = null;

/**
 * The Windows process table, read at most once per PROCESS_TABLE_MS. The chat polls a pane
 * every 2 s and each read starts a PowerShell (about 1.3 s on a real PC), so the polls of a
 * few seconds share one; a gjc that left its pane can still count as running for that long.
 */
export function recentProcessTable(read: () => Promise<ProcessRow[]> = windowsProcessTable, now = Date.now()): Promise<ProcessRow[]> {
  if (read === windowsProcessTable) {
    return recentWindowsProcessTable(() => tryWindowsProcessTable(), now, true).rows.then((rows) => rows ?? []);
  }
  if (processTable && now - processTable.at < PROCESS_TABLE_MS) return processTable.rows;
  const entry = { at: now, rows: read() };
  processTable = entry;
  // an empty table is a read that failed: the next poll asks again
  void entry.rows.then((rows) => { if (rows.length === 0 && processTable === entry) processTable = null; });
  return entry.rows;
}

/** Forgets the shared snapshot, so the next read asks again. */
export function forgetProcessTable(): void {
  processTable = null;
}
