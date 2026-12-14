/**
 * The runtime selector's terminal half: herdr's live terminal, an attach run on the PTY host, and whether one can run
 * here (legacy/sidecar.ts). It is its own file, apart from runtime-select.ts, so what only asks herdr a question (the
 * supervisor's liveness probe, through client.ts) does not load the PTY host. With runtime-select.ts, the only non-test
 * files outside legacy/ that import it (apps/host/legacy-herdr.conventions.test.ts).
 */
export { attachableIdentity, herdrTerminalAttach, type HerdrAttach, type HerdrAttachOptions, sidecarAvailable } from "./legacy/sidecar.ts";
