/** What a child process this server starts shares, whatever runs it: the PTY host's sessions and plain pipes alike. */

/** How long a command asked to leave by itself (`leave`) has for it: what the host gives one to end after a hangup (KILL_AFTER). */
export const LEAVE_WITHIN_MS = 2000;

/** Writes a line to a child's stdin. On Windows a pipe write settles later, so a child that already
 * closed its end (EPIPE) rejects the returned promise instead of throwing; swallow both, never crash. */
export function writeLine(sink: import("bun").FileSink, line: string): boolean {
  const quiet = (pending: unknown) => { if (pending instanceof Promise) pending.catch(() => {}); };
  try {
    quiet(sink.write(line)); quiet(sink.flush());
    return true;
  } catch {
    return false;
  }
}

export function terminalEnv(overrides?: Record<string, string>, inherit = true): NodeJS.ProcessEnv {
  const env = { ...(inherit ? process.env : {}), ...overrides };
  delete env["OVIS_TOKEN"];
  return env;
}
