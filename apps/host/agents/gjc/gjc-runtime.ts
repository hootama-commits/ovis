/** GJC transcript identity is published by its lifecycle extension. */

import nodePath from "node:path";

import { readGjcNativeBinding, validatedGjcNativeTranscript } from "./gjc-native.ts";
import { forgetProcessTable, recentProcessTable, runsAgent } from "../common/agent-processes.ts";
import { paneProcessInfo } from "../../herdr/client.ts";
import { processStartedAtAsync } from "../../platform/process-start.ts";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { descendantArgv, forgetWindowsProcessTable, windowsProcessTable, type ProcessRow } from "../../platform/windows-processes.ts";

const GJC_EXECUTABLE = /(^|[\\/])gjc(?:\.exe|\.[cm]?js)?$/i;

export function isGjcProcess(argv: readonly string[]): boolean {
  return runsAgent(argv, GJC_EXECUTABLE);
}

let freshReads = 0;
let freshTable: { read: () => Promise<ProcessRow[]>; started: number; rows: Promise<ProcessRow[]> } | null = null;

/**
 * A fresh Windows process table for the final PID-reuse check. Concurrent lookups share a read only
 * when it started after their own initial check (`after`), so N GJC panes start one PowerShell, not N.
 */
function freshProcessTable(read: () => Promise<ProcessRow[]>, after: number): Promise<ProcessRow[]> {
  if (freshTable && freshTable.read === read && freshTable.started > after) return freshTable.rows;
  const entry = { read, started: ++freshReads, rows: Promise.resolve().then(read) };
  freshTable = entry;
  const clear = () => { if (freshTable === entry) freshTable = null; };
  void entry.rows.then(clear, clear);
  return entry.rows;
}

/** A gjc process by its number and when it started: a number alone comes back for another process. */
export type GjcProcess = { pid: number; started: number | null };

/**
 * The gjc process below a pane's shell on a Windows PC, or null. herdr names only the shell
 * there (windows-processes.ts), so the PC's process table answers; elsewhere herdr's
 * foreground processes are the answer and the table is never asked. undefined: the table could
 * not be read (a query that timed out answers no rows), which says nothing about gjc.
 */
export async function gjcPidUnderShell(
  shellPid: unknown,
  platform: string = process.platform,
  table: () => Promise<ProcessRow[]> = recentProcessTable,
): Promise<GjcProcess | null | undefined> {
  if (platform !== "win32" || typeof shellPid !== "number") return null;
  const rows = await table();
  if (rows.length === 0) return undefined;
  const seen = new Set<number>([shellPid]);
  let level = [shellPid];
  while (level.length > 0) {
    const next: number[] = [];
    for (const row of rows) {
      if (!level.includes(row.parent) || seen.has(row.pid)) continue;
      // nearest first: the session's own process, not the helper gjc starts below itself
      if (descendantArgv([row], row.parent).some(isGjcProcess)) return { pid: row.pid, started: row.started ?? null };
      seen.add(row.pid);
      next.push(row.pid);
    }
    level = next;
  }
  return null;
}

type LookupToken = { cancelled: boolean };
const lookupsInFlight = new Map<string, Set<LookupToken>>();

export function forgetGjcState(): void {
  for (const lookups of lookupsInFlight.values()) for (const lookup of lookups) lookup.cancelled = true;
  lookupsInFlight.clear();
  forgetProcessTable();
  freshTable = null;
  forgetWindowsProcessTable();
}

export function forgetGjcPane(paneId: string): void {
  const lookups = lookupsInFlight.get(paneId);
  if (!lookups) return;
  for (const lookup of lookups) lookup.cancelled = true;
  lookupsInFlight.delete(paneId);
}

type GjcPaneProcessInfo = { process_info?: { shell_pid?: unknown; foreground_processes?: { pid?: unknown; argv?: unknown }[] } | undefined };
type GjcProcessIdentity = { pid: number; birth: number };

export type GjcTranscriptOptions = {
  platform?: string;
  processInfo?: (paneId: string) => Promise<GjcPaneProcessInfo | null>;
  /** herdr's answer the caller's poll already read for this pane: it stands in for the first read only, the
   * check after the binding is read always asks again */
  known?: GjcPaneProcessInfo["process_info"] | null;
  processBirth?: (pid: number) => number | null | Promise<number | null>;
  readProcessTable?: () => Promise<ProcessRow[]>;
  now?: () => number;
};

function sameBirth(left: number, right: number, platform: string): boolean {
  return platform === "darwin" ? Math.abs(left - right) <= 1000 : left === right;
}

async function foregroundProcesses(
  info: GjcPaneProcessInfo | null,
  platform: string,
  options: GjcTranscriptOptions,
  fresh: boolean,
  freshAfter = -1,
): Promise<GjcProcessIdentity[] | null> {
  const processInfo = info?.process_info;
  if (!processInfo) return null;
  if (platform === "win32") {
    const readTable = options.readProcessTable ?? windowsProcessTable;
    const table = fresh
      ? () => freshProcessTable(readTable, freshAfter)
      : () => recentProcessTable(readTable, (options.now ?? Date.now)());
    const process = await gjcPidUnderShell(processInfo.shell_pid, platform, table);
    if (process === undefined) return null;
    if (process === null) return [];
    if (!Number.isSafeInteger(process.started) || process.started === null || process.started <= 0) return null;
    return [{ pid: process.pid, birth: process.started }];
  }

  const foreground = processInfo.foreground_processes;
  if (!Array.isArray(foreground)) return null;
  const identities = new Map<number, number>();
  // awaited: GJC discovery runs this for every snapshot, and macOS reads a start with `ps` (#1545)
  const birthOf = options.processBirth ?? processStartedAtAsync;
  for (const process of foreground) {
    const argv = Array.isArray(process.argv) ? process.argv.filter((arg): arg is string => typeof arg === "string") : [];
    if (!isGjcProcess(argv)) continue;
    if (typeof process.pid !== "number" || !Number.isSafeInteger(process.pid) || process.pid <= 0) return null;
    const birth = await birthOf(process.pid);
    if (birth === null || !Number.isSafeInteger(birth) || birth <= 0) return null;
    const previous = identities.get(process.pid);
    if (previous !== undefined && !sameBirth(previous, birth, platform)) return null;
    identities.set(process.pid, birth);
  }
  return [...identities].map(([pid, birth]) => ({ pid, birth }));
}

function sameProcess(left: GjcProcessIdentity, right: GjcProcessIdentity, platform: string): boolean {
  return left.pid === right.pid && sameBirth(left.birth, right.birth, platform);
}

function sameNativeVersion(left: NonNullable<ReturnType<typeof readGjcNativeBinding>>, right: NonNullable<ReturnType<typeof readGjcNativeBinding>>): boolean {
  if (left.pid !== right.pid || left.processStartedAt !== right.processStartedAt
    || left.instanceId !== right.instanceId || left.sequence !== right.sequence) return false;
  if (left.session === null || right.session === null) return left.session === right.session;
  return left.session.id === right.session.id && left.session.path === right.session.path && left.session.cwd === right.session.cwd;
}

export function gjcTranscriptForPane(
  paneId: string,
  cwd: string,
  home = userHome(),
  options: GjcTranscriptOptions = {},
): Promise<string | null> {
  return gjcTranscriptFileForPane(paneId, cwd, home, options).then((found) => found?.path ?? null);
}

export function gjcTranscriptFileForPane(
  paneId: string,
  cwd: string,
  home = userHome(),
  options: GjcTranscriptOptions = {},
): Promise<{ path: string; identity: string } | null> {
  const token: LookupToken = { cancelled: false };
  const lookups = lookupsInFlight.get(paneId) ?? new Set<LookupToken>();
  lookups.add(token);
  lookupsInFlight.set(paneId, lookups);
  return lookupNativeTranscript(paneId, cwd, home, options, token).finally(() => {
    lookups.delete(token);
    if (lookups.size === 0 && lookupsInFlight.get(paneId) === lookups) lookupsInFlight.delete(paneId);
  });
}

async function lookupNativeTranscript(
  paneId: string,
  cwd: string,
  home: string,
  options: GjcTranscriptOptions,
  token: LookupToken,
): Promise<{ path: string; identity: string } | null> {
  try {
    if (!nodePath.isAbsolute(cwd) || !nodePath.isAbsolute(home) || token.cancelled) return null;
    const platform = options.platform ?? process.platform;
    const readProcessInfo = options.processInfo ?? ((id: string) => paneProcessInfo(id).then((process_info) => ({ process_info }), () => null));
    const initialInfo = options.known !== undefined ? (options.known === null ? null : { process_info: options.known }) : await readProcessInfo(paneId);
    if (!initialInfo || token.cancelled) return null;
    const initial = await foregroundProcesses(initialInfo, platform, options, false);
    if (!initial || initial.length !== 1 || token.cancelled) return null;
    const freshAfter = freshReads;
    const owner = initial[0]!;

    const binding = readGjcNativeBinding(home, owner.pid, options.now?.());
    if (!binding || !sameBirth(binding.processStartedAt, owner.birth, platform) || !binding.session || token.cancelled) return null;
    const proof = validatedGjcNativeTranscript(binding, cwd, home, platform);
    if (!proof || token.cancelled) return null;

    const finalInfo = await readProcessInfo(paneId);
    if (!finalInfo || token.cancelled) return null;
    const final = await foregroundProcesses(finalInfo, platform, options, true, freshAfter);
    if (!final || final.length !== 1 || !sameProcess(owner, final[0]!, platform) || token.cancelled) return null;

    const current = readGjcNativeBinding(home, owner.pid, options.now?.());
    if (!current || !sameBirth(current.processStartedAt, final[0]!.birth, platform) || !sameNativeVersion(binding, current) || token.cancelled) return null;
    // the same file both times, not only the same path
    const currentProof = validatedGjcNativeTranscript(current, cwd, home, platform);
    if (currentProof?.path !== proof.path || currentProof.identity !== proof.identity || token.cancelled) return null;
    return currentProof;
  } catch {
    return null;
  }
}
