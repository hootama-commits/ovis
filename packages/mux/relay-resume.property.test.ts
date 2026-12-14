import { expect, it } from "bun:test";
import { MuxEngine } from "./relay-mux-engine.ts";
import type { MuxClock, WsStream } from "./relay-mux-engine.ts";
import { encodeFrame, FrameType } from "./relay-mux.ts";
import { ResumeAdapter } from "./relay-resume.ts";

/** A deterministic generator, so a failing seed is a schedule that can be read again. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A clock whose time the schedule moves one millisecond a step, and whose timers never fire: no timeout is in play. */
function steppedClock(): MuxClock & { step(): void } {
  let time = 0;
  return { now: () => time, setTimeout: () => () => {}, step: () => { time += 1; } };
}

const DEVICE = "0123456789abcdef";
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const counted = (bytes: Uint8Array): boolean => bytes[1] !== FrameType.RECEIVED && bytes[1] !== FrameType.SESSION_ERROR;

/** One end: a real engine behind a real adapter, what it submitted and what was dispatched to it, frame by frame. */
function end(role: "client" | "server", clock: MuxClock, onWs?: (stream: WsStream) => void) {
  const adapter = new ResumeAdapter(clock, true);
  const submitted: string[] = [];
  const dispatched: string[] = [];
  const failures: string[] = [];
  const engine = new MuxEngine({
    role, clock: adapter.clock,
    send: (bytes) => { if (counted(bytes)) submitted.push(hex(bytes)); return adapter.send(bytes); },
    close: () => {}, onClose: (error) => failures.push(error.message),
    outboundWireByteLength: (bytes) => bytes.byteLength + 32, routingOverhead: 0, maxWireMessageBytes: 256 * 1024,
    ...onWs ? { onWs } : {},
  });
  engine.authenticate(DEVICE);
  return { engine, adapter, submitted, dispatched, failures };
}

it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))("Exactly once (property), seed %p: two real engines resume through random cuts, and each dispatched the other's submitted frames once, in order", async (seed) => {
  const random = generator(seed);
  const clock = steppedClock();
  const pcRead: string[] = [];
  let pcStream: WsStream | undefined;
  const pc = end("server", clock, (stream) => {
    pcStream = stream;
    stream.onMessage = (message) => { pcRead.push(String(message)); };
    stream.accept();
  });
  const phone = end("client", clock);
  const flight = { toPc: [] as ArrayBuffer[], toPhone: [] as ArrayBuffer[] };
  // each carrier writes only while it is the live one: a cut loses what was in flight on it and anything written after
  let generation = 0;
  const carrier = (queue: "toPc" | "toPhone") => {
    const own = generation;
    return { send: async (data: ArrayBuffer) => { if (own === generation) flight[queue].push(data); } };
  };
  phone.adapter.bind(phone.engine, carrier("toPc"));
  pc.adapter.bind(pc.engine, carrier("toPhone"));
  const deliver = (to: typeof pc, data: ArrayBuffer): void => {
    to.adapter.inbound(data);
    const bytes = new Uint8Array(data);
    if (counted(bytes)) to.dispatched.push(hex(bytes));
    to.engine.receive(bytes);
  };
  const phoneRead: string[] = [];
  const stream = phone.engine.openWs({ target: "/ws", headers: [], protocols: [] });
  stream.onMessage = (message) => { phoneRead.push(String(message)); };
  const settle = () => Promise.all([phone.engine.flush(), pc.engine.flush()]);
  let sentByPhone = 0;
  let sentByPc = 0;
  let resumes = 0;
  for (let step = 0; step < 300 || resumes < 3; step++) {
    clock.step();
    const roll = random();
    if (roll < 0.25) stream.send(`p${++sentByPhone}`);
    else if (roll < 0.5) { if (pcStream?.accepted) pcStream.send(`c${++sentByPc}`); }
    else if (roll < 0.7) { const data = flight.toPc.shift(); if (data) deliver(pc, data); }
    else if (roll < 0.9) { const data = flight.toPhone.shift(); if (data) deliver(phone, data); }
    else if (roll < 0.95 && resumes < 6) {
      // a cut at this position: both ends suspend, each tells the other its count, and both resume on a new carrier
      generation++;
      flight.toPc.length = 0;
      flight.toPhone.length = 0;
      phone.adapter.suspend();
      pc.adapter.suspend();
      const [phoneReceived, pcReceived] = [phone.adapter.received, pc.adapter.received];
      phone.adapter.acknowledge(pcReceived);
      pc.adapter.acknowledge(phoneReceived);
      phone.adapter.resume(carrier("toPc"), pcReceived);
      pc.adapter.resume(carrier("toPhone"), phoneReceived);
      resumes++;
    }
    await settle();
  }
  for (let budget = 10_000; flight.toPc.length || flight.toPhone.length || !phone.engine.senderIdle || !pc.engine.senderIdle; ) {
    if (--budget === 0) throw new Error("The engines did not quiesce");
    const toPc = flight.toPc.shift();
    if (toPc) deliver(pc, toPc);
    const toPhone = flight.toPhone.shift();
    if (toPhone) deliver(phone, toPhone);
    await settle();
  }
  expect(phone.failures).toEqual([]);
  expect(pc.failures).toEqual([]);
  expect(pc.dispatched).toEqual(phone.submitted);
  expect(phone.dispatched).toEqual(pc.submitted);
  expect(pcRead).toEqual(Array.from({ length: sentByPhone }, (_, i) => `p${i + 1}`));
  expect(phoneRead).toEqual(Array.from({ length: sentByPc }, (_, i) => `c${i + 1}`));
  expect(resumes).toBeGreaterThanOrEqual(3);
});

it.each(Array.from({ length: 20 }, (_, seed) => seed + 1))("Receipt credit (property), seed %p: receipts are credited only when they acknowledge new frames, never more than this end sent", async (seed) => {
  const random = generator(seed);
  const clock = steppedClock();
  const end_ = end("server", clock);
  end_.adapter.bind(end_.engine, { send: async () => {} });
  // frames this end sent, for receipts to name
  const sent = 1 + Math.floor(random() * 50);
  for (let n = 0; n < sent; n++) end_.engine.enqueueControl({ type: FrameType.PING, flags: 0, stream_id: 0, payload: BigInt(n) });
  await end_.engine.flush();
  const submitted = end_.engine.stats.submitted;
  let credited = 0;
  let advancing = 0;
  for (let step = 0; step < 200 && end_.engine.active; step++) {
    // fresh, duplicate, stale and, rarely, impossible counts
    const through = BigInt(Math.floor(random() * (Number(submitted) + (random() < 0.05 ? 3 : 1))));
    const before = end_.engine.stats.acknowledged;
    if (through > before && through <= submitted) advancing++;
    if (end_.adapter.creditReceipt(receiptBytes(through))) credited++;
    end_.engine.receive(receiptBytes(through));
  }
  expect(credited).toBe(advancing);
  expect(BigInt(credited)).toBeLessThanOrEqual(submitted);
});

function receiptBytes(through: bigint): Uint8Array {
  return encodeFrame({ type: FrameType.RECEIVED, flags: 0, stream_id: 0, payload: through });
}
