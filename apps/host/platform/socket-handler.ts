/**
 * A handler for a WebSocket this server opened as a client: another PC's Ovis, the relay, an agent's daemon. Bun ends
 * the whole process when such a handler throws or its promise rejects, so one bad frame from the other end would stop
 * this PC's Ovis for every device on it. A throw or rejection goes to `failed` instead, which ends that one connection
 * (for another PC, marks it lost). apps/host/socket-handlers.conventions.test.ts holds every client handler to this.
 */
export function socketHandler<E>(handler: (event: E) => unknown, failed: (error: unknown) => void): (event: E) => void {
  const fail = (error: unknown): void => {
    try { failed(error); }
    catch (ending) { console.error("A WebSocket handler failed, and so did ending its connection:", error, ending); }
  };
  return (event) => {
    try {
      const result = handler(event);
      if (result instanceof Promise) result.catch(fail);
    } catch (error) {
      fail(error);
    }
  };
}
