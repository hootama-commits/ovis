/** A saved Codex thread reopened outside Codex's shared app-server daemon, where no launcher runs (herdr). */
import { meetsMinVersion, parseVersion } from "../../../../packages/protocol/agent-catalog.ts";
import { defaultCodexHome } from "./codex.ts";
import { heldThreadIds } from "./codex-held-threads.ts";
import { UUID } from "./codex-transcript-parser.ts";

/**
 * The first Codex whose CLI takes `--no-daemon`, also after `resume <id>`: 0.155.1 refuses it ("unexpected argument").
 * Checked with `codex resume <id> --no-daemon --help` on the npm releases 0.140.0 to 0.177.4.
 */
const NO_DAEMON_FROM = "0.156.0";

/**
 * `codex resume <id>` as Earlier sessions and a runtime move start it (sessionResume), with `--no-daemon`; null leaves the
 * launch as it is. On Codex's shared app-server daemon (0.157 and later, on Linux, macOS and Windows) the daemon, not the
 * TUI, holds the thread's rollout, so a pane showing one of two saved threads that said the same could not be told apart.
 * Outside it the TUI holds that rollout itself, which binds the pane to it (codexTranscriptPath's `held`). Only:
 * - that exact form with a thread id: any other launch, `--no-daemon` already in it included, is left alone;
 * - a version read at NO_DAEMON_FROM or later: Codex refuses a flag it does not know, and one not read may be such;
 * - Linux and macOS, where Ovis reads which threads a Codex process holds (heldThreadIds; not Windows);
 * - a thread no Codex process of the store holds, as read without fail. The daemon keeps a thread's writer lock for about
 *   a minute after the last TUI showing it quits, and a TUI outside the daemon then stops at "open in another app";
 *   joining the daemon opens the thread.
 */
export async function resumeOutsideDaemon(args: readonly string[], { platform, version, home = defaultCodexHome() }: {
  platform: string; version: () => Promise<string | null>; home?: string;
}): Promise<string[] | null> {
  if (platform !== "linux" && platform !== "darwin") return null;
  if (args.length !== 2 || args[0] !== "resume" || !UUID.test(args[1]!)) return null;
  const read = parseVersion((await version()) ?? "");
  if (read === null || !meetsMinVersion(read, NO_DAEMON_FROM)) return null;
  const held = await heldThreadIds(home).catch(() => null);
  return held === null || held.has(args[1]!.toLowerCase()) ? null : [...args, "--no-daemon"];
}
