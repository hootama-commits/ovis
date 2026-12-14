/**
 * The typing lease (feature `typing-lease`, docs/terminal-input.md): a connection that wants to draw its own keys
 * before the pane echoes them holds the pane's lease, granted by the PC that owns the pane's attach, one holder per
 * pane. While it is held, any other Ovis writer's bytes wait at the PC's write gate until the holder acks a
 * `lease-revoke`, leaves, or its permission has surely run out (then the PC ends the lease with `lease-end`, reason
 * `timeout`, and the bytes go). `seq` numbers each grant on the PC; a frame naming an older grant is ignored.
 *
 * A grant lasts `ttl_ms`, which the client counts from when IT sent the `lease-request` that the grant answers, and it
 * stops drawing guesses when that runs out; the PC counts it from when it granted, which is later, plus a margin. So
 * the client's permission always ends first, and the PC hands another writer's bytes over without an ack only once
 * the permission has surely ended. A holder renews by asking again while it types.
 *
 * A request may carry `id`, which its answer (`lease-grant` or a refusing `lease-end`) names again: the client times a
 * grant from the send of the request with that id and from no other, so a late answer is never timed from a later
 * renewal; without ids it keeps at most one request per pane outstanding. Its clock is an elapsed one (no wall clock),
 * it checks the expiry each time it would draw a guess (not only when a timer fires), and it drops the permission
 * whenever it cannot trust that clock to have run (the page was suspended or hidden, the clock jumped).
 *
 * Only an ack or a release from the holder, or the permission's bound passing, lets another writer in. Any other
 * ending (the holder left the pane, its attach restarted, its carrier went) is told at once and stops renewals, while
 * other writers still wait for that bound. A PC that just took its runtime holds every write back for one bound too,
 * as its predecessor's grants are unknown to it.
 *
 * Client -> server: `lease-request` asks for the pane's lease, or renews it; `lease-ack` answers the revoke of grant
 * `seq` (the holder stopped drawing guesses first); `lease-release` gives grant `seq` back. `lease-leave` (a forwarding
 * PC's, for a browser of its that went away) ends grant `seq` without saying it stopped: never renewed, and other
 * writers still wait for its bound.
 */
export type LeaseClientFrame =
  | { type: "lease-request"; pane_id: string; id?: number }
  | { type: "lease-ack"; pane_id: string; seq: number }
  | { type: "lease-release"; pane_id: string; seq: number }
  | { type: "lease-leave"; pane_id: string; seq: number };

/**
 * Why a lease ended without the holder giving it back: `refused` (asked for while another connection holds it, while
 * another writer's bytes wait or go, a write's outcome is unknown, by a connection that may not type into the pane, or
 * by a PC that does not hold its runtime), `timeout` (a revoke went unanswered until the permission surely ran out),
 * `expired` (nobody renewed it), `ended` (it left the pane or stopped typing into it, its carrier went, or the pane's
 * attach stopped taking input).
 */
export type LeaseEndReason = "refused" | "timeout" | "expired" | "ended";

/**
 * Server -> client: `lease-grant` (this connection holds grant `seq`), `lease-revoke` (stop drawing guesses now, then
 * ack: another writer waits), `lease-end` (no lease any more; `seq` absent on a refused request).
 */
export type LeaseServerFrame =
  | { type: "lease-grant"; pane_id: string; seq: number; ttl_ms: number; id?: number }
  | { type: "lease-revoke"; pane_id: string; seq: number }
  | { type: "lease-end"; pane_id: string; seq?: number; reason: LeaseEndReason; id?: number };
