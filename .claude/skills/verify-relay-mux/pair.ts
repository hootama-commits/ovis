import type { MuxClock, MuxEngine } from "../../../packages/mux/relay-mux-engine.ts";
import { decodeFrame, FrameType } from "../../../packages/mux/relay-mux.ts";
import { receiptFrame, RESUME_TIMER_GRACE_MS, ResumeAdapter, type ResumeCarrier } from "../../../packages/mux/relay-resume.ts";
import { Application, peer, type Scenario, type Side, sides, type Step } from "./application.ts";
import { Delivery, Violation, WireAccount } from "./oracle.ts";

// Separate local clocks; only a socket close deadline is inside the time bound.
class Clock implements MuxClock {
  private time = 0;
  private readonly tasks = new Map<() => void, number>();
  now(): number { return this.time; }
  setTimeout(callback: () => void, ms: number) {
    this.tasks.set(callback, this.time + ms);
    return () => { this.tasks.delete(callback); };
  }
  get closeDeadline(): boolean { return [...this.tasks.values()].includes(5000); }
  /** A close deadline, also one a resume moved to the adapter's grace (time is frozen at 0, so a value is a delay). */
  get closing(): boolean { return this.closeDeadline || [...this.tasks.values()].includes(RESUME_TIMER_GRACE_MS); }
  tick(): void {
    this.time = 5000;
    for (const [callback, at] of this.tasks) if (at <= this.time) { this.tasks.delete(callback); callback(); }
  }
}

/** The first record a resumed carrier brings this end: the client's receipt at the PC, the PC's proof at the client. */
interface Awaiting {
  readonly kind: "receipt" | "proof"; readonly peerReceived: bigint; readonly peerSubmitted: bigint; readonly carrier: ResumeCarrier;
}

class Port {
  readonly clock = new Clock();
  readonly account = new WireAccount();
  /** What this end's engine submitted, as the peer's engine must be handed it. */
  readonly delivery = new Delivery();
  readonly inbox: Uint8Array[] = [];
  adapter?: ResumeAdapter | undefined;
  /** This end noticed the cut and suspended. */
  lost = false;
  awaiting?: Awaiting | undefined;
}

export class Pair {
  private readonly ports = { client: new Port(), server: new Port() };
  private readonly engines: Record<Side, MuxEngine>;
  private readonly app: Application;
  private error?: Error;
  /** Bumped by the cut: a carrier of an older generation swallows what is written to it, as a dead socket does. */
  private generation = 0;
  private cut: "none" | "cut" | "resuming" | "done" = "none";

  constructor(Class: typeof MuxEngine, scenario: Scenario, Adapter: typeof ResumeAdapter = ResumeAdapter) {
    this.app = new Application(scenario);
    const cost = (bytes: Uint8Array) => scenario === "pressure"
      ? Math.max(16 * 1024, Math.ceil((bytes.length + 24) / 3) * 4) : bytes.length + 24;
    const make = (side: Side) => {
      const port = this.ports[side];
      // the adapter owns the engine's send and clock, as apps/host/relay/session.ts and packages/mux/relay-channel.ts wire it
      const adapter = port.adapter = scenario === "resume" ? new Adapter(port.clock, true) : undefined;
      return new Class({
        role: side, clock: adapter?.clock ?? port.clock, outboundWireByteLength: cost, routingOverhead: 0,
        maxWireMessageBytes: 32 * 1024, requestTimeoutMs: () => 0,
        close: () => {}, onClose: error => { this.error ??= error; },
        onHttp: stream => this.app.onHttp(stream), onWs: stream => this.app.onWs(stream),
        send: async bytes => {
          // pump catches a thrown observer error as carrier loss. Keep the original failure.
          try {
            const frame = decodeFrame(bytes);
            if (frame.type === FrameType.SESSION_ERROR) throw new Error(`session failed: ${frame.payload.message}`);
            port.account.submitted(frame, cost(bytes));
            port.delivery.submitted(bytes);
            port.account.check(this.engines[side], this.app.streams(side));
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            this.error ??= error;
          }
          if (adapter) return adapter.send(bytes);
          this.ports[peer(side)].inbox.push(bytes);
        },
      });
    };
    this.engines = { client: make("client"), server: make("server") };
    for (const side of sides) this.ports[side].adapter?.bind(this.engines[side], this.carrier(side));
    for (const engine of Object.values(this.engines)) engine.authenticate("0123456789abcdef");
    this.app.open(this.engines.client);
  }

  private carrier(side: Side): ResumeCarrier {
    const generation = this.generation;
    return { send: async data => { if (generation === this.generation) this.ports[peer(side)].inbox.push(new Uint8Array(data)); } };
  }

  /** One record handed to `side`: counted at the carrier, then to the engine, as both ends' `onmessage` do. */
  private hand(side: Side, bytes: Uint8Array): void {
    this.ports[side].adapter?.inbound(bytes.slice().buffer);
    this.engage(side, bytes);
  }

  /** A counted record reaches the engine: a receipt that advances is credited first (session.ts receive, relay-channel.ts receive). */
  private engage(side: Side, bytes: Uint8Array): void {
    const port = this.ports[side];
    port.adapter?.creditReceipt(bytes);
    port.account.arriving(decodeFrame(bytes), this.app.streams(side));
    this.engines[side].receive(bytes);
  }

  /** The peer's authenticated count releases this end's flight, as a receipt from it would. */
  private acknowledge(side: Side, peerReceived: bigint): void {
    const port = this.ports[side];
    port.account.arriving(decodeFrame(receiptFrame(peerReceived)), this.app.streams(side));
    port.adapter!.acknowledge(peerReceived);
  }

  private delivery(side: Side): Step | undefined {
    const port = this.ports[side];
    const bytes = port.inbox[0];
    if (!bytes) return undefined;
    const awaiting = port.awaiting;
    if (awaiting) return { side, label: `receive ${awaiting.kind}`, run: () => {
      port.inbox.shift();
      port.awaiting = undefined;
      const adapter = port.adapter!;
      if (awaiting.kind === "receipt") {
        // PC step 8 (apps/host/relay/session.ts confirm, then resume.ts record): the peer's replay granted, the proof
        // first, flight released, the buffer sent again, and only a carrier that is still installed hands the receipt on
        // like any record
        adapter.grantReplay(awaiting.peerSubmitted);
        void awaiting.carrier.send(adapter.ownReceipt().slice().buffer);
        this.acknowledge(side, awaiting.peerReceived);
        if (!adapter.resume(awaiting.carrier, awaiting.peerReceived)) return;
        this.hand(side, bytes);
      } else {
        // client step 7 (packages/mux/relay-channel.ts adopt): the peer's replay granted, flight released, the proof
        // counted, the buffer sent again, then the proof reaches the engine
        adapter.grantReplay(awaiting.peerSubmitted);
        this.acknowledge(side, awaiting.peerReceived);
        adapter.inbound(bytes.slice().buffer);
        adapter.resume(awaiting.carrier, awaiting.peerReceived);
        this.engage(side, bytes);
        this.cut = "done";
      }
    } };
    return { side, label: `receive ${bytes[1]} #${new DataView(bytes.buffer, bytes.byteOffset).getUint32(4)}`, run: () => {
      port.inbox.shift();
      this.ports[peer(side)].delivery.arriving(bytes);
      this.hand(side, bytes);
    } };
  }
  choices(setup: boolean): Step[] {
    const steps: Step[] = [];
    for (const side of sides) {
      if (!setup) steps.push(...this.app.choices(side));
      const delivery = this.delivery(side);
      if (delivery) steps.push(delivery);
      const port = this.ports[side];
      const clock = port.clock;
      if (!setup && this.app.scenario === "timeout" && !this.app.timedOut && clock.closeDeadline) {
        steps.push({ side, label: "fire close deadline", run: () => { this.app.timedOut = true; clock.tick(); } });
      }
      if (this.cut !== "none" && !port.lost) {
        steps.push({ side, label: "lose carrier", run: () => { port.lost = true; port.adapter!.suspend(); } });
      }
    }
    if (setup || this.app.scenario !== "resume") return steps;
    // one cut, while there is still something to do: both carriers' frames in flight are gone
    if (this.cut === "none" && steps.length) steps.push({ side: "client", label: "cut carrier", run: () => {
      this.cut = "cut";
      this.generation++;
      for (const side of sides) this.ports[side].inbox.length = 0;
    } });
    const { client, server } = this.ports;
    if (this.cut === "cut" && client.lost && server.lost) steps.push({ side: "client", label: "resume on a new carrier", run: () => {
      // the request signs the client's counts and the answer the PC's. Nothing reaches either end while both are suspended,
      // and a frame an engine sends meanwhile waits unnumbered, so the counts cannot move
      this.cut = "resuming";
      const carrier = this.carrier("client");
      const signed = (port: Port) => ({ peerReceived: port.adapter!.received, peerSubmitted: port.adapter!.submitted });
      server.awaiting = { kind: "receipt", ...signed(client), carrier: this.carrier("server") };
      client.awaiting = { kind: "proof", ...signed(server), carrier };
      // the receipt: the client's first record on the new carrier, and all it sends before the proof
      void carrier.send(client.adapter!.ownReceipt().slice().buffer);
    } });
    return steps;
  }
  async settle(): Promise<void> {
    // A task boundary, not N guesses at promise depth: drains both pumps, body pull and app callbacks.
    await new Promise<void>(resolve => setImmediate(resolve));
    if (this.error) throw this.error;
    for (const side of sides) {
      const engine = this.engines[side];
      const port = this.ports[side];
      // with no confirmed carrier the adapter parks the pump, with at most one frame in hand, and its receipts wait too
      const live = port.adapter?.live ?? true;
      if (live && !engine.senderIdle || !engine.active) throw new Error(`${side} pump failed to settle (${engine.failureCode})`);
      port.account.check(engine, this.app.streams(side));
      if (live) port.account.settled();
      this.app.settled(side);
    }
  }
  finish(): void {
    for (const port of Object.values(this.ports)) port.delivery.finish();
    this.app.finish();
    for (const port of Object.values(this.ports)) {
      port.account.finish();
      if (!this.app.timedOut && port.clock.closing) throw new Violation("Progress", "5 s close timer survived clean finish");
    }
  }
}
