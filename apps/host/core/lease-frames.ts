import { type Client, connectionOf, send } from "./connections.ts";
import type { TerminalSighting } from "./terminals.ts";
import type { ClientMessage } from "../../../packages/protocol/protocol.ts";
import { typingLeases } from "../terminal/typing-lease.ts";

type Frame<T extends ClientMessage["type"]> = Extract<ClientMessage, { type: T }>;

const named = (message: { pane_id?: unknown; seq?: unknown }, seq: boolean): boolean =>
  typeof message.pane_id === "string" && message.pane_id !== "" && (!seq || Number.isSafeInteger(message.seq));

/**
 * The typing lease's frames (feature `typing-lease`, apps/host/terminal/typing-lease.ts). A lease goes only to a
 * connection that may type into the pane through an attach it is a ready member of, and only while `authority` says
 * this server is the one Ovis writing into its runtime (it holds its herdr-core's lock, S3): another Ovis on the same
 * runtime would write past this gate. It ends when that stops (terminals.ts `detach`, server-core's role and close).
 */
export function createLeaseFrames({ authority, clients, sight, mayType }: {
  authority: () => boolean;
  clients: Set<Client>;
  sight: (client: Client, paneId: string) => TerminalSighting;
  mayType: (client: Client) => boolean;
}) {
  return {
    "lease-request"(client: Client, message: Frame<"lease-request">): void {
      if (!named(message, false)) { send(client, { type: "error", code: "invalid_lease", message: "pane_id must be a pane's id" }); return; }
      const id = Number.isSafeInteger(message.id) ? message.id : undefined;
      const facts = sight(client, message.pane_id).facts();
      if (!authority() || connectionOf(client).mode === "observe" || !mayType(client) || !facts.member || !facts.ready || facts.held) {
        send(client, { type: "lease-end", pane_id: message.pane_id, reason: "refused", ...(id === undefined ? {} : { id }) });
        return;
      }
      typingLeases.request(message.pane_id, client.data.connectionId, (frame) => { if (clients.has(client)) send(client, frame); }, id);
    },
    "lease-ack"(client: Client, message: Frame<"lease-ack">): void {
      if (named(message, true)) typingLeases.ack(message.pane_id, client.data.connectionId, message.seq);
    },
    "lease-leave"(client: Client, message: Frame<"lease-leave">): void {
      if (named(message, true)) typingLeases.retire(message.pane_id, client.data.connectionId, message.seq);
    },
    "lease-release"(client: Client, message: Frame<"lease-release">): void {
      if (named(message, true)) typingLeases.release(message.pane_id, client.data.connectionId, message.seq);
    },
  };
}
