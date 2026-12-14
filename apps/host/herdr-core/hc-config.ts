import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** hc's settings file, as `hc help` names it: `~/.config/herdr-core/config.toml`, under XDG_CONFIG_HOME where that is set. */
export function hcConfigPath(env: Record<string, string | undefined>): string {
  const config = env["XDG_CONFIG_HOME"] || join(env["HOME"] || homedir(), ".config");
  return join(config, "herdr-core", "config.toml");
}

const TABLE_LINE = /^\s*\[/;

/** The line of `key`'s top-level setting in `lines` (bare or quoted, before the first table, where top-level keys live), or -1. */
export function topLevelKeyLine(lines: string[], key: string): number {
  const line = new RegExp(`^\\s*(?:${key}|"${key}"|'${key}')\\s*=`);
  const tables = lines.findIndex((text) => TABLE_LINE.test(text));
  return lines.slice(0, tables === -1 ? lines.length : tables).findIndex((text) => line.test(text));
}

/**
 * Writes hc's settings file at `path` as `edit` changes its text, when it does; a file that is not there yet is made.
 * The file is the person's own, read by every hc client of this user (the Herdr app, `hc` in a shell): an edit
 * changes its own key's line only.
 */
export function editHcConfig(link: string, edit: (text: string) => string): void {
  // a settings file linked from elsewhere (dotfiles) is edited where it lives, so the link stays one; a link to
  // nothing is left as it is
  let path = link;
  try { path = realpathSync(link); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try { if (lstatSync(link).isSymbolicLink()) return; }
    catch (missing) { if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing; }
  }
  const read = (): { text: string | null; mode: number } | null => {
    let bytes: Buffer;
    let mode: number;
    try {
      bytes = readFileSync(path);
      mode = statSync(path).mode & 0o777;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    // a file that is not UTF-8 is not one to rewrite: decoded loosely, its bytes would come back changed
    try { return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), mode }; }
    catch { return { text: null, mode }; }
  };
  const before = read();
  if (before?.text === null) return;
  const next = edit(before?.text ?? "");
  if (next === (before?.text ?? "")) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // hc reads the file at any moment: it sees the old one or the new one, never half of it. The new one is this
  // call's own (a name nothing else has, made only if it is not there) and has the old one's mode from its first byte
  const partial = `${path}.ovis-${process.pid}-${randomUUID()}`;
  let published = false;
  try {
    writeFileSync(partial, next, { mode: before?.mode ?? 0o644, flag: "wx" });
    if (before) chmodSync(partial, before.mode);
    // a save the person made since the read wins (its text or its mode): the file is replaced only while it is
    // still as it was read
    const now = read();
    if (now?.text !== before?.text || now?.mode !== before?.mode) return;
    renameSync(partial, path);
    published = true;
  } finally {
    if (!published) rmSync(partial, { force: true });
  }
}

/**
 * The history hc keeps for each terminal, in MB (its `history_mb`, 5 by default): as much as a browser keeps by
 * default, Ghostty's 10 MB, so a pane opened again comes back with what the browser held.
 */
export const HC_HISTORY_MB = 10;

/**
 * `text` with `history_mb = HC_HISTORY_MB` written first (after a byte order mark, in the file's own line ending)
 * where it names no top-level `history_mb` in any form; a value the person set stays as it is, whatever it is, and a
 * file that is not TOML is left alone. hc reads the file as it starts each terminal: terminals started afterwards
 * keep this much, the ones running keep what they started with until hc restarts them.
 */
export function withHistoryMb(text: string): string {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  try {
    if (Object.hasOwn(Bun.TOML.parse(body) as object, "history_mb")) return text;
  } catch { return text; }
  return `${bom}history_mb = ${HC_HISTORY_MB}${body.includes("\r\n") ? "\r\n" : "\n"}${body}`;
}
