import type { RelaySocket } from "./relay-channel.ts";
import type { RelayDevice, RelayDeviceStore } from "./relay-device.ts";
import type { Transport } from "./relay-e2ee.ts";
import type { MuxEngine } from "./relay-mux-engine.ts";

export interface CarrierText { readonly from: "client" | "pc"; readonly text: string }

/**
 * A client's relay socket and the PC's end of it, joined in memory as the relay joins them: the relay's `assigned` comes
 * once the client listens, then every frame goes straight across. The tap keeps each text frame as the relay saw it,
 * the Noise hello and ready among them.
 */
export function relayCarrier(connectionId = "ab".repeat(16), pcOnline?: boolean) {
  const texts: CarrierText[] = [];
  let open = true;
  let listener: RelaySocket["onmessage"] = null;
  const deliver = (data: string | ArrayBuffer): void => { if (open) listener?.(new MessageEvent("message", { data })); };
  const close = (code = 1000, reason = ""): void => {
    if (!open) return;
    open = false;
    pc.onclose?.(code, reason);
    socket.onclose?.(new CloseEvent("close", { code, reason }));
  };
  const pc: Transport = {
    onmessage: null, onclose: null, onerror: null,
    send: (data) => {
      if (typeof data === "string") texts.push({ from: "pc", text: data });
      deliver(data);
    },
    close,
  };
  const socket: RelaySocket = {
    binaryType: "arraybuffer",
    get readyState() { return open ? 1 : 3; },
    send: (data) => {
      if (!open) throw new Error("Relay carrier closed");
      if (typeof data === "string") texts.push({ from: "client", text: data });
      pc.onmessage?.({ data, isBinary: typeof data !== "string" });
    },
    close,
    get onmessage() { return listener; },
    set onmessage(next) {
      const first = listener === null && next !== null;
      listener = next;
      if (first) queueMicrotask(() => deliver(JSON.stringify({ type: "assigned", connection_id: connectionId, ...pcOnline === undefined ? {} : { pc_online: pcOnline } })));
    },
    onclose: null, onerror: null,
  };
  const envelope = (from: CarrierText["from"]): Record<string, unknown> | undefined => {
    const first = texts.find((text) => text.from === from);
    return first === undefined ? undefined : JSON.parse(first.text) as Record<string, unknown>;
  };
  return {
    socket, pc, texts, close,
    get hello() { return envelope("client"); },
    get ready() { return envelope("pc"); },
  };
}

/**
 * The PC's end of a carrier: `open` runs its side of the Noise handshake and hands what it decrypts to `deliver`, and
 * `session` is built on the channel once it opens. What the client sent before then reaches the session first, in order.
 */
export async function relayPc<C, S extends { receive(data: string | ArrayBuffer): void }>(
  open: (deliver: (data: string | ArrayBuffer) => void) => Promise<C>, session: (channel: C) => S,
): Promise<{ readonly channel: C; readonly session: S }> {
  let built: S | undefined;
  const early: (string | ArrayBuffer)[] = [];
  const channel = await open((data) => { if (built) built.receive(data); else early.push(data); });
  built = session(channel);
  for (const data of early.splice(0)) built.receive(data);
  return { channel, session: built };
}

/** Opens `/ws` on `mux`, then sends a ping and resolves with the PC's answer. `wait` bounds each wait. */
export async function pingOverWs(mux: Pick<MuxEngine, "openWs">, wait: <T>(promise: Promise<T>, what: string) => Promise<T>, id = 7): Promise<unknown> {
  const stream = mux.openWs({ target: "/ws", headers: [], protocols: [] });
  const accepted = Promise.withResolvers<void>();
  const pong = Promise.withResolvers<unknown>();
  stream.onAccept = () => accepted.resolve();
  stream.onMessage = (raw) => {
    const message: unknown = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    if (typeof message === "object" && message !== null && "type" in message && message.type === "pong") pong.resolve(message);
  };
  stream.onClose = ({ code }) => {
    const error = new Error(`The WS stream closed: ${code}`);
    accepted.reject(error);
    pong.reject(error);
  };
  await wait(accepted.promise, "the WS stream's accept");
  stream.send(JSON.stringify({ type: "ping", id }));
  return wait(pong.promise, "the pong");
}

/** `promise`, or a failure that names `what` once `ms` pass without it. */
export function within<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  const expired = AbortSignal.timeout(ms);
  return new Promise<T>((resolve, reject) => {
    const fail = (): void => reject(new Error(`Relay test event timed out: ${what}`));
    expired.addEventListener("abort", fail, { once: true });
    promise.then(resolve, reject).finally(() => expired.removeEventListener("abort", fail));
  });
}

/** Runs every cleanup in `cleanups`, last first, and empties it; one that throws does not stop the rest, and their errors are thrown together. */
export async function runCleanups(cleanups: (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Relay test cleanup failed");
}

export function memoryDeviceStore(): RelayDeviceStore {
  const devices = new Map<string, RelayDevice>();
  return {
    async get(serverId) { return devices.get(serverId); },
    async update(serverId, change) {
      const next = change(devices.get(serverId));
      devices.set(serverId, next);
      return next;
    },
    async list() { return [...devices.values()]; },
    async remove(serverId) { devices.delete(serverId); },
  };
}
