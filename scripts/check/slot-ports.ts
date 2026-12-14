// Where scripts/check.ts's slots, admission port, ticket desk and tickets sit from a base port (CHECK_LOCK_PORT, or
// the self-hosted launcher's slot files in CHECK_SLOTS_DIR, which scripts/self-hosted-runner/run.sh makes 41737-41774).

/** How many herdr-backed runs one host may run at once (CHECK_MAX_RUNS' ceiling). */
export const MAX_RUNS_LIMIT = 12;
export const QUEUE_TICKETS = 24;
/** The highest base port whose last slot still fits under 65535. */
export const MAX_LOCK_PORT = 65535 - MAX_RUNS_LIMIT - 1 - QUEUE_TICKETS;

/**
 * The slots a check.ts from before the limit rose to 12 knew: they sit right below the admission port, the ticket
 * desk and the tickets, which therefore stay where that check.ts looks for them while both run on one host (a
 * branch that has not merged main yet), and every slot past them takes a port after the last ticket.
 */
const FIRST_SLOTS = 8;
/** The port of slot <index> from <base>: the first FIRST_SLOTS in a row, the rest after the tickets. */
export function slotPort(base: number, index: number): number {
  return index < FIRST_SLOTS ? base + index : base + FIRST_SLOTS + 2 + QUEUE_TICKETS + (index - FIRST_SLOTS);
}

/** The admission port: right after the slots scanned, and never past the first FIRST_SLOTS. */
export function admissionPortOf(base: number, slots: number, scan: number): number {
  return base + Math.min(Math.max(slots, scan), FIRST_SLOTS);
}

export function ticketDesk(base: number, slots: number, scan: number): number {
  return admissionPortOf(base, slots, scan) + 1;
}

export function ticketPorts(base: number, slots: number, scan: number): number[] {
  const first = ticketDesk(base, slots, scan) + 1;
  return Array.from({ length: QUEUE_TICKETS }, (_, index) => first + index);
}
