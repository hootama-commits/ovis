import type { SuiteRecord } from "../../../packages/crypto/suite-record.ts";
import type { SecureChannel } from "../../../packages/mux/relay-e2ee.ts";
import type { ResumeTable } from "./resume.ts";
import type { MuxClock, WsStream } from "../../../packages/mux/relay-mux-engine.ts";
import type { SessionError } from "../../../packages/mux/relay-mux.ts";
import type { RequestServices, ServerContext } from "../routes/dispatch.ts";
import type { RelaySocketHandlers } from "./virtual-socket.ts";

export interface RelaySessionOptions {
  readonly channel: SecureChannel;
  readonly services: RequestServices;
  /** The server's listening port, resolved after binding (including port: 0). */
  readonly port: number;
  readonly serverId: string;
  readonly serverVersion: string;
  readonly minSupportedClient: string;
  readonly routingOverhead: number;
  readonly maxWireMessageBytes: number;
  readonly clock?: MuxClock;
  readonly dispatch?: RequestServices["dispatch"];
  /** The core's SocketLike handlers. Without either adapter, WS_OPEN is refused. */
  readonly websocket?: RelaySocketHandlers;
  /** Owns the upgrade and socket lifecycle, including stream disposal. Absent adapters refuse WS_OPEN. */
  readonly onWs?: ((stream: WsStream, exchange: RelayWebSocketRequest) => void) | undefined;
  readonly onClose?: (code: SessionError) => void;
  readonly onAuthenticated?: (deviceId: string) => void;
  readonly onChosen?: () => void;
  readonly relayHints?: () => readonly string[];
  /**
   * This PC's direct carriers (server/relay/direct.ts), told in AUTH_OK to a phone that offered DIRECT_CARRIER;
   * with `tailnet` (it also offered DIRECT_TAILNET) its Tailscale one too.
   */
  readonly directCarriers?: (tailnet: boolean) => readonly string[];
  /**
   * A carrier that came straight to this PC rather than through the relay: devices sign in on it, and
   * nothing pairs (a code or a comparison), so pairing and its guesses stay on the relay.
   */
  readonly signInOnly?: boolean;
  /** Refuse codeless SAS digit-comparison pairing while still allowing six-digit code pairing (direct carriers). */
  readonly noSasPairing?: boolean;
  /**
   * Asked once a pairing on this carrier would make a device new to this PC (a code that holds, or a comparison both
   * people confirmed), before the device is made: true when its relay refuses new client sessions to this PC now
   * (server/relay/link.ts). The session then makes no device and says nothing more: the relay closes the client.
   */
  readonly refuseNewDevice?: () => boolean;
  /** Records per direction under one key once the device's HELLO offered E2EE_REKEY; REKEY_EVERY by default. */
  readonly rekeyEvery?: number;
  /**
   * This PC's signed suite record (suites.ts) over `suites`, the reading the channel took as its hello arrived
   * (relay-e2ee.ts acceptedSuites): made once for a HELLO that offers E2EE_SUITE and sent in the final WELCOME beside
   * `hello_sha256`. Without it, or when it has none to give, the digest still goes and the device stores no record.
   */
  readonly suiteRecord?: (suites: readonly number[]) => SuiteRecord | undefined;
  /**
   * The resumable sessions of this PC (resume.ts). With it and `resumeKey`, a device that offers E2EE_RESUME and signs
   * in with AUTH keeps its session through a lost carrier for the table's window.
   */
  readonly resumeTable?: ResumeTable;
  /** The split's resume key of `channel`'s handshake: the session owns it and zeroes it. */
  readonly resumeKey?: Uint8Array;
}

export interface RelayWebSocketRequest {
  readonly request: Request;
  readonly context: ServerContext;
  upgrade?: Parameters<ServerContext["upgrade"]>[1];
}
