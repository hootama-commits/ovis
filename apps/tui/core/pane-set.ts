/** The set of panes of one screen: it builds a pane for each shown terminal, routes the link's notices and the user's input to them, and gathers their deadlines. */
import type { Display } from "../../../packages/hc/hc-api.generated.ts";
import { createEmulator } from "../emulator/ghostty.ts";
import type { ProbeResult } from "../host/index.ts";
import { displayAfter, displayFacts, type Reply } from "../host/probe.ts";
import { type Deadlines, NO_DEADLINES, setDeadline } from "../model/deadlines.ts";
import type { LinkNotice } from "./link.ts";
import { type InputResult, isRecord, Pane, type PaneInput, type PaneNotice, type Panes, type PanesOptions, type PaneView, recordOf, type ShownPane, sizeOf, type TerminalRecord } from "./pane.ts";

export const PAINT_DEADLINE = "paint";
export const REATTACH_DEADLINE = "reattach";
export const FAILURE_DEADLINE = "failure";

export class PaneSet implements Panes {
  readonly records = new Map<string, TerminalRecord>();
  readonly options: PanesOptions & { createEmulator: NonNullable<PanesOptions["createEmulator"]> };
  display: Display | undefined;
  private readonly panes = new Map<string, Pane>();
  private target: string | null = null;
  private hostFocused = true;
  /** calls into the set that are running: notices wait until the outermost returned */
  private depth = 0;
  private readonly outbox: PaneNotice[] = [];
  /** what `notify` threw, until `fire` throws it */
  private failure: { error: unknown } | null = null;
  /** attaches and CLOSEs on their way */
  private readonly settling = new Set<Promise<unknown>>();
  private closed = false;

  constructor(options: PanesOptions) {
    this.options = { ...options, createEmulator: options.createEmulator ?? createEmulator };
  }

  now(): number {
    return this.options.now();
  }

  online(): boolean {
    return !this.closed && this.options.link.state.kind === "Online";
  }

  /** Whether `pane` is where the user's input goes, on a host terminal that has the focus. */
  owns(pane: Pane): boolean {
    return this.hostFocused && this.target === pane.terminal;
  }

  track(work: Promise<unknown>): void {
    this.settling.add(work);
    const done = () => { this.settling.delete(work); };
    work.then(done, done);
  }

  drop(pane: Pane): void {
    pane.dropped = true;
    if (this.panes.get(pane.terminal) === pane) this.panes.delete(pane.terminal);
  }

  /** Runs one entry into the set; the notices it made are told once the outermost entry returned, so the owner never hears one mid-change. */
  enter<T>(run: () => T): T {
    this.depth++;
    try {
      return run();
    } finally {
      if (--this.depth === 0) this.flush();
    }
  }

  tell(notice: PaneNotice): void {
    this.outbox.push(notice);
    if (this.depth === 0) this.flush();
  }

  private flush(): void {
    this.depth++;
    try {
      for (let notice = this.outbox.shift(); notice; notice = this.outbox.shift()) {
        try {
          this.options.notify(notice);
        } catch (error) {
          this.failure ??= { error };
        }
      }
    } finally {
      this.depth--;
    }
  }

  notice(notice: LinkNotice): void {
    this.enter(() => {
      if (this.closed) return;
      if (notice.type === "state") {
        if (notice.state.kind === "Online") return;
        // what was known of the terminals was the old line's: the next line's snapshot says it anew
        this.records.clear();
        for (const pane of [...this.panes.values()]) pane.linkDown();
      } else if (notice.type === "snapshot") {
        this.records.clear();
        for (const terminal of notice.terminals) {
          const record = recordOf(terminal);
          if (record && isRecord(terminal) && typeof terminal["address"] === "string") this.records.set(terminal["address"], record);
        }
        for (const pane of [...this.panes.values()]) pane.resynced();
      } else if (notice.type === "event") this.event(notice.event);
    });
  }

  private event(event: Extract<LinkNotice, { type: "event" }>["event"]): void {
    const terminal = event.terminal;
    // another machine's terminals are not this screen's
    if (terminal === undefined || event.machine !== undefined) return;
    const pane = this.panes.get(terminal);
    const record = this.records.get(terminal);
    if (event.type === "created" || event.type === "restarted") {
      const made = recordOf(event.data);
      if (!made) return;
      this.records.set(terminal, made);
      if (event.type === "restarted") pane?.restarted();
      else if (pane?.state.kind === "Idle") pane.settle();
    } else if (event.type === "lost") {
      if (record) record.reason = typeof event.data?.["reason"] === "string" ? event.data["reason"] : "lost";
      pane?.lost();
    } else if (event.type === "finished") {
      const reason = typeof event.data?.["reason"] === "string" ? event.data["reason"] : "finished";
      const code = typeof event.data?.["exit_code"] === "number" ? event.data["exit_code"] : null;
      this.records.set(terminal, { finished: true, reason, code });
      // a core that is stopped finishes every terminal on its way out: the end of its line says what the pane becomes
      if (reason !== "server_stop") pane?.finished(reason, code);
    } else if (event.type === "removed") {
      this.records.delete(terminal);
      pane?.gone();
    } else if (event.type === "size") {
      const size = sizeOf(event.data);
      if (size) pane?.sizeEvent(size);
    }
  }

  show(shown: ShownPane[]): void {
    this.enter(() => {
      if (this.closed) return;
      const held = new Set(shown.map((pane) => pane.terminal));
      for (const pane of [...this.panes.values()]) if (pane.inTab && !held.has(pane.terminal)) pane.hide();
      for (const { terminal, cols, rows, covered } of shown) {
        const pane = this.panes.get(terminal);
        if (pane) {
          pane.shownAt({ cols, rows }, covered === true);
          continue;
        }
        const made = new Pane(this, terminal, { cols, rows });
        made.covered = covered === true;
        this.panes.set(terminal, made);
        made.settle();
      }
    });
  }

  focus(terminal: string | null): void {
    this.enter(() => {
      this.target = terminal;
      this.refocus();
    });
  }

  hostFocus(focused: boolean): void {
    this.enter(() => {
      this.hostFocused = focused;
      this.refocus();
    });
  }

  private refocus(): void {
    for (const pane of this.panes.values()) pane.focus(this.owns(pane));
  }

  setDisplay(display: Display | undefined): void {
    if (display === this.display) return;
    this.enter(() => {
      this.display = display;
      for (const pane of this.panes.values()) pane.displayChanged();
    });
  }

  displayProbe(probe: ProbeResult): void {
    const initial = displayFacts(probe);
    // A reply following DA1 in the same read can arrive before the probe's promise settles here.
    if (initial) this.setDisplay({ ...initial, ...this.display });
  }

  displayReply(reply: Reply): void {
    this.setDisplay(displayAfter(this.display, reply));
  }

  input(event: PaneInput): InputResult {
    return this.enter(() => {
      const pane = this.target === null ? undefined : this.panes.get(this.target);
      return pane ? pane.input(event) : { sent: false, code: "no_pane", notice: false };
    });
  }

  credit(terminal: string, budget: number): number {
    return this.enter(() => this.panes.get(terminal)?.credit(budget) ?? 0);
  }

  live(terminal: string): boolean {
    return this.enter(() => this.panes.get(terminal)?.live() ?? false);
  }

  retry(terminal: string): void {
    this.enter(() => this.panes.get(terminal)?.retry());
  }

  deadlines(): Deadlines {
    let paint: number | undefined;
    let reattach: number | undefined;
    for (const pane of this.panes.values()) {
      const due = pane.due();
      if (due.paint !== undefined && (paint === undefined || due.paint < paint)) paint = due.paint;
      if (due.reattach !== undefined && (reattach === undefined || due.reattach < reattach)) reattach = due.reattach;
    }
    let deadlines = NO_DEADLINES;
    if (paint !== undefined) deadlines = setDeadline(deadlines, PAINT_DEADLINE, paint);
    if (reattach !== undefined) deadlines = setDeadline(deadlines, REATTACH_DEADLINE, reattach);
    if (this.failure) deadlines = setDeadline(deadlines, FAILURE_DEADLINE, this.now());
    return deadlines;
  }

  fire(): void {
    this.enter(() => {
      const now = this.now();
      for (const pane of [...this.panes.values()]) pane.fire(now);
    });
    const failure = this.failure;
    this.failure = null;
    if (failure) throw failure.error;
  }

  view(terminal: string): PaneView | undefined {
    return this.panes.get(terminal)?.view();
  }

  views(): PaneView[] {
    return [...this.panes.values()].map((pane) => pane.view());
  }

  async close(): Promise<void> {
    this.enter(() => {
      this.closed = true;
      for (const pane of [...this.panes.values()]) pane.hide();
    });
    while (this.settling.size > 0) await Promise.allSettled([...this.settling]);
  }
}

/** The panes of one screen on `options.link`: none yet, until `show` names the shown tab's. */
export function createPanes(options: PanesOptions): Panes {
  return new PaneSet(options);
}
