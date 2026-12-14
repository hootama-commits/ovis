/**
 * Bun-only subpath (`@ovis/sdk/local`) for direct connections to a local herdr-core (`hc`) socket
 * without spawning a subprocess or starting a listener, plus realpath-backed workspace file scoping.
 */
import {
  type Channel,
  type ChannelHandlers,
  HcConnection,
  HcError,
  type HcStreamMethod,
  type HcTransport,
  type HelloInfo,
} from "@ovis/hc/connection.ts";
import { type CoreSocketOptions, coreSocket, plainSession, sessionSocket } from "@ovis/hc/core-socket.ts";
import type { HcMethod, HcMethods } from "@ovis/hc/hc-api.generated.ts";
import { connectCoreSocket } from "@ovis/hc/socket-transport.ts";
import { OvisError, type OvisErrorKind, assertKnownKeys } from "./errors.ts";

export interface LocalHcOptions {
  /** Explicit Unix socket (or Windows named pipe) path; overrides `session` and environment discovery. */
  readonly socketPath?: string | undefined;
  /** Named hc session (resolves via `sessionSocket`). */
  readonly session?: string | undefined;
  /** Optional environment overrides passed to hc socket discovery. */
  readonly env?: Record<string, string | undefined> | undefined;
  /** Request and hello timeout in milliseconds (defaults to `HcConnection` default). */
  readonly timeoutMs?: number | undefined;
  /** Invoked when the underlying hc line terminates. */
  readonly onEnd?: ((kind: string, message: string) => void) | undefined;
  /** Optional custom transport connector (primarily for testing). */
  readonly connect?: ((socketPath: string) => Promise<HcTransport>) | undefined;
}

export interface LocalHcClient extends AsyncDisposable {
  readonly socketPath: string;
  readonly session: string;
  readonly connection: HcConnection;
  hello(): Promise<HelloInfo>;
  call<M extends HcMethod>(
    method: M,
    params: HcMethods[M]["params"],
    timeoutMs?: number,
    cancel?: AbortSignal,
  ): Promise<HcMethods[M]["result"]>;
  open<M extends HcStreamMethod>(
    method: M,
    params: HcMethods[M]["params"],
    handlers: ChannelHandlers,
    timeoutMs?: number,
  ): Promise<{ result: HcMethods[M]["result"]; channel: Channel }>;
  close(): Promise<void>;
}

const LOCAL_HC_OPTION_KEYS = ["socketPath", "session", "env", "timeoutMs", "onEnd", "connect"] as const;

/** Translates an `HcError` (or unknown error from hc) into a normalized `OvisError`. */
export function fromHcError(error: unknown): OvisError {
  if (error instanceof OvisError) return error;
  if (error instanceof HcError) {
    let kind: OvisErrorKind;
    switch (error.kind) {
      case "not_found":
        kind = "not_found";
        break;
      case "invalid_params":
      case "invalid_arguments":
      case "usage":
        kind = "usage";
        break;
      case "live_core_refused":
      case "permission_denied":
      case "forbidden":
        kind = "forbidden";
        break;
      case "blocked":
      case "conflict":
      case "already_exists":
        kind = "conflict";
        break;
      case "busy":
        kind = "busy";
        break;
      case "unsupported":
        kind = "unsupported";
        break;
      case "timeout":
        kind = "timeout";
        break;
      case "bad_frame":
      case "bad_hello":
        kind = "protocol";
        break;
      case "no_core":
      case "closed":
      case "unavailable":
      case "connection_lost":
        kind = "unreachable";
        break;
      default:
        kind = "internal";
        break;
    }
    return new OvisError({
      kind,
      code: error.kind,
      message: error.message,
      cause: error,
    });
  }
  return new OvisError({
    kind: "internal",
    code: "hc_error",
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  });
}

function validateSessionName(session: string): string {
  const valid = plainSession(session);
  if (valid === null) {
    throw new OvisError({
      kind: "usage",
      code: "invalid_session",
      message: "session must be 1-64 ASCII letters, digits, '.', '_', or '-', and not '.' or '..'.",
    });
  }
  return valid;
}

function resolveSocketTarget(options: LocalHcOptions): { readonly socketPath: string; readonly session: string } {
  const socketOpts: CoreSocketOptions = options.env !== undefined ? { env: options.env } : {};
  if (options.socketPath !== undefined) {
    if (options.socketPath.trim().length === 0) {
      throw new OvisError({
        kind: "usage",
        code: "invalid_socket_path",
        message: "socketPath must be a non-empty string.",
      });
    }
    const session = options.session !== undefined ? validateSessionName(options.session) : "custom";
    return { socketPath: options.socketPath, session };
  }
  if (options.session !== undefined) {
    const validSession = validateSessionName(options.session);
    return { socketPath: sessionSocket(validSession, socketOpts), session: validSession };
  }
  const env = options.env ?? process.env;
  const envSession = env["HC_SESSION"]?.trim();
  // an empty socket override counts as none (core-socket.ts), so the session name then builds the path: check it
  const socketOverride = env["HC_SOCKET"]?.trim();
  if ((socketOverride === undefined || socketOverride.length === 0) && envSession !== undefined && envSession.length > 0) {
    validateSessionName(envSession);
  }
  const discovered = coreSocket(socketOpts);
  return { socketPath: discovered.path, session: discovered.session };
}

/**
 * Connects directly to a running local `herdr-core` (`hc`) socket without spawning any subprocess,
 * completes the framed `hello` handshake, and returns a typed `LocalHcClient`.
 */
export async function connectLocalHc(options: LocalHcOptions = {}): Promise<LocalHcClient> {
  assertKnownKeys(options as unknown as Record<string, unknown>, LOCAL_HC_OPTION_KEYS, "connectLocalHc");
  const { socketPath, session } = resolveSocketTarget(options);
  const connectFn = options.connect ?? connectCoreSocket;

  let transport: HcTransport;
  try {
    transport = await connectFn(socketPath);
  } catch (error) {
    throw fromHcError(error);
  }

  let taken = false;
  const connection = new HcConnection(
    () => {
      if (taken) {
        throw new HcError("closed", "This local hc connection was already closed.");
      }
      taken = true;
      return transport;
    },
    {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.onEnd !== undefined ? { onEnd: options.onEnd } : {}),
    },
  );

  try {
    await connection.hello();
  } catch (error) {
    connection.close();
    throw fromHcError(error);
  }

  const close = async (): Promise<void> => {
    connection.close();
  };

  return {
    socketPath,
    session,
    connection,
    async hello(): Promise<HelloInfo> {
      try {
        return await connection.hello();
      } catch (error) {
        throw fromHcError(error);
      }
    },
    async call<M extends HcMethod>(
      method: M,
      params: HcMethods[M]["params"],
      timeoutMs?: number,
      cancel?: AbortSignal,
    ): Promise<HcMethods[M]["result"]> {
      try {
        return await connection.call(method, params, timeoutMs, cancel);
      } catch (error) {
        throw fromHcError(error);
      }
    },
    async open<M extends HcStreamMethod>(
      method: M,
      params: HcMethods[M]["params"],
      handlers: ChannelHandlers,
      timeoutMs?: number,
    ): Promise<{ result: HcMethods[M]["result"]; channel: Channel }> {
      try {
        return await connection.open(method, params, handlers, timeoutMs);
      } catch (error) {
        throw fromHcError(error);
      }
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}

export { HcConnection, HcError, coreSocket, sessionSocket, connectCoreSocket };
export type { Channel, ChannelHandlers, CoreSocketOptions, HcMethod, HcMethods, HcStreamMethod, HcTransport, HelloInfo };
