import type { SignInMethod } from "../../../packages/protocol/account-devices-api.ts";
import type { RelayStatus } from "../../../packages/protocol/protocol.ts";
import type { RelayIdentity } from "../relay/identity.ts";

/**
 * The relay service as the account code calls it, each method with relay/service.ts's own signature (relay-port.test.ts
 * holds them equal), so the account code names no class above its layer.
 */

/** What a PC move between accounts (account-move.ts) asks of the relay. */
export interface MoveRelay {
  publicFields(): { server_id: string; public_key: string; relay: string; name?: string } | null;
  currentIdentity(): RelayIdentity | undefined;
  adoptPass(answer: unknown, account: string): void;
  savedRelayAccount(): string | null;
  setRelayAccount(account: string, provider?: SignInMethod | null): boolean;
}

/** What adding this PC to an account in one press (one-press.ts) asks of the relay. */
export interface OnePressRelay {
  savedRelayAccount(): string | null;
  currentIdentity(): RelayIdentity | undefined;
  setRelayAccount(account: string, provider?: SignInMethod | null): boolean;
  status(): RelayStatus;
  switchSet(): boolean;
  start(): RelayStatus;
}
