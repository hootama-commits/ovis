import type { HerdrIdentity } from "../../../../packages/protocol/machines.ts";
import { capabilities } from "../../runtime/capabilities.ts";
import { rustSidecar } from "../../pty/host.ts";
import { PtySession, type PtySessionOptions } from "../../pty/session.ts";

/** `herdr terminal attach` for one of herdr's terminals, run on the PTY host: herdr's live terminal. herdr-core streams its own (apps/host/herdr-core/attach-session.ts). */
export type HerdrAttach = PtySession;
export type HerdrAttachOptions = PtySessionOptions;
export function herdrTerminalAttach(options: HerdrAttachOptions): HerdrAttach {
  return new PtySession(options);
}

/**
 * A terminal attach runs on the Rust PTY host (apps/host/pty/host.ts) where it passes its check. A runtime
 * without one (Windows, or a PC where the host cannot run) cannot start one, whatever herdr itself can
 * do, so its panes stay mirrored.
 */
export function sidecarAvailable(): boolean {
  return rustSidecar() !== null;
}

/**
 * Where the runtime's live terminal is a stream (`streamed`: on herdr-core, one on the server's own hc
 * connection, apps/host/herdr-core/attach-session.ts), no PTY host is needed.
 */
export function attachableIdentity(identity: HerdrIdentity, sidecar: boolean, streamed = capabilities().attach !== "pty-cli"): HerdrIdentity {
  if (sidecar || streamed || identity.terminal_attach === false) return identity;
  return { ...identity, terminal_attach: false, terminal_mirror: true };
}
