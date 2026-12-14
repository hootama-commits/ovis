import { type HandOff, herdrSocketPath, type HerdrSubscription, type SubscribeHandlers, type Subscription } from "./channel.ts";
import { servedWire, wireCall, wireSubscription } from "./wire.ts";
import { socketAccepts, socketAddress, socketCall, socketMayListen, socketSubscribe } from "./legacy/socket.ts";

/** Whether nobody listens on a herdr socket file a killed herdr left behind (legacy/socket.ts): the remote entry's check before it starts a new daemon. */
export { refusedSocket } from "./legacy/socket.ts";

/**
 * The runtime selector: which runtime answers a call to `socketPath`. A runtime served in this process under that
 * address (herdr-core, wire.ts) answers it there; any other address is dialled as herdr's socket (legacy/socket.ts).
 * With its terminal half (terminal-select.ts), the only non-test files outside legacy/ that import it
 * (apps/host/legacy-herdr.conventions.test.ts), so legacy herdr goes by these two files alone.
 */

/** One request, for herdrRpc (client.ts); `connected` is told once the runtime is reached, `handOff` where it hands a write's bytes to the pane. */
export function callRuntime(socketPath: string, id: string, method: string, params: object, timeoutMs: number, guard: (() => boolean) | undefined, confirm: (() => Promise<boolean>) | undefined, connected: () => void, handOff?: HandOff): Promise<unknown> {
  const served = servedWire(socketPath);
  return served !== null ? wireCall(served, id, method, params, timeoutMs, guard, confirm, connected, handOff) : socketCall(socketPath, id, method, params, timeoutMs, guard, confirm, connected, handOff);
}

/** The address a dial to `socketPath` reaches (legacy/socket.ts): what client.ts's focus queue keys a runtime by. */
export function dialAddress(socketPath: string): string {
  return socketAddress(socketPath);
}

/** An events subscription, for subscribeEvents (client.ts); `nextId` names its request once the runtime is chosen. */
export function subscribeRuntime(socketPath: string, subscriptions: HerdrSubscription[], handlers: SubscribeHandlers, nextId: () => string): Subscription {
  const served = servedWire(socketPath);
  if (served !== null) return wireSubscription(served, nextId(), subscriptions, handlers);
  return socketSubscribe(socketPath, nextId(), subscriptions, handlers);
}

/**
 * Whether herdr may be listening on its socket; sends no request. Only proof says it is stopped: no
 * socket, or one that refuses the connect (the file a killed herdr leaves behind, #2670). Anything
 * else, a connect that does not settle within a second too, counts as listening.
 */
export function herdrMayListen(socketPath: string = herdrSocketPath()): Promise<boolean> {
  try { if (servedWire(socketPath) !== null) return Promise.resolve(true); }
  catch (error) { return Promise.reject(error); }
  return socketMayListen(socketPath);
}

/** Discovery offers only a socket this account actually connected to, never a permission error. */
export function herdrAcceptsConnection(socketPath: string): Promise<boolean> {
  try { if (servedWire(socketPath) !== null) return Promise.resolve(true); }
  catch { return Promise.resolve(false); }
  return socketAccepts(socketPath);
}
