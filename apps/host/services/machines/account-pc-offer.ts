/** Another PC of the account as this PC reads its entry from the account's directory: its relay offer, or why not. */
import { deriveServerId } from "../../../../packages/crypto/relay-server-proof.ts";
import { importPublicKey } from "../../../../packages/mux/relay-e2ee.ts";
import { type RelayOffer, validateOffer } from "../../../../packages/mux/relay-offer.ts";

export type AccountPcFailure = "invalid" | "added" | "self" | "outdated" | "offline" | "throttled" | "gone" | "busy" | "refused" | "declined" | "unanswered" | "cancelled";

export class AccountPcError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(readonly failure: AccountPcFailure, message: string, options?: ErrorOptions & { readonly retryAfterMs?: number }) {
    super(message, options);
    this.name = "AccountPcError";
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/**
 * Another PC of the account as the page read it from the account's directory: an entry nobody vouches for, so its
 * `server_id` must be the one its key gives (docs/account.md, "What protects the connection") and its relay a wss: origin.
 */
export function accountPcOffer(pc: unknown): { offer: RelayOffer; name: string } {
  const fields = typeof pc === "object" && pc !== null && !Array.isArray(pc) ? pc as Record<string, unknown> : {};
  let offer: RelayOffer;
  try { offer = validateOffer({ v: 1, server_id: fields.server_id, server_public_key: fields.server_public_key, relay: fields.relay }); }
  catch { throw new AccountPcError("invalid", "That PC's entry in the account is not one this PC can use."); }
  let derived: string | null = null;
  try { derived = deriveServerId(importPublicKey(offer.server_public_key)); } catch { derived = null; }
  if (derived !== offer.server_id) throw new AccountPcError("invalid", "That PC's ID is not the one its key gives. Nothing was added.");
  const name = typeof fields.name === "string" && fields.name.trim() !== "" ? fields.name.trim().slice(0, 64) : "PC";
  return { offer: { ...offer, name }, name };
}
