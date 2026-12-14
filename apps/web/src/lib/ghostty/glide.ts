import { requestShownFrame } from "../shownFrame.ts";

/** a scroll that goes further than this many rows at once (a mouse wheel's notch) glides there over a few frames */
const GLIDE_PAST_ROWS = 3;
/** the part of a glide left after each 60 Hz frame */
const GLIDE_KEEP = 0.6;
/** how long after the last scroll a view left part of a row down glides to the nearest whole row */
const SETTLE_MS = 140;

/** what a glide reads of its terminal's view, and moves it by */
export interface GlideHost {
  cellHeight(): number;
  /** pixels the view sits further up than its whole rows */
  subRow(): number;
  disposed(): boolean;
  /** moves the view `pixels` toward the bottom at once, within the history; false when an end stopped it */
  step(pixels: number): boolean;
  /** whether a glide or a settle is still to move the view */
  moving(moving: boolean): void;
}

/**
 * A view's scroll by pixels, as Ghostty's own view follows a trackpad: a move of more than a few rows at once glides
 * there, and a view left part of a row down glides to the nearest whole one a moment after the last move.
 */
export class Glide {
  /** pixels a glide has yet to scroll, toward the bottom when positive */
  private left = 0;
  private cancel: (() => void) | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: GlideHost) {}

  /** scrolls `pixels` toward the bottom, on a view whose rows are `cellH` pixels tall */
  scroll(pixels: number, cellH: number): void {
    this.left += pixels;
    if (this.cancel === null && Math.abs(this.left) <= GLIDE_PAST_ROWS * cellH) {
      this.host.step(this.left);
      this.left = 0;
    } else this.glide();
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.settle(), SETTLE_MS);
    this.markMoving();
  }

  stop(): void {
    this.left = 0;
    this.cancel?.();
    this.cancel = null;
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.markMoving();
  }

  private glide(): void {
    if (this.cancel !== null) return;
    let last = performance.now();
    const frame = (now: number): void => {
      const share = 1 - GLIDE_KEEP ** (Math.max(0, now - last) / (1000 / 60));
      last = now;
      let step = this.left * share;
      if (Math.abs(this.left - step) < 0.5) step = this.left;
      this.left -= step;
      if (!this.host.step(step)) this.left = 0;
      this.cancel = this.left !== 0 && !this.host.disposed() ? requestShownFrame(frame) : null;
      // a glide that outlasted the settle wait ends part of a row down: it settles after it
      if (this.cancel === null && this.host.subRow() > 0 && this.settleTimer === null) this.settleTimer = setTimeout(() => this.settle(), SETTLE_MS);
      this.markMoving();
    };
    this.cancel = requestShownFrame(frame);
  }

  private settle(): void {
    this.settleTimer = null;
    const cellH = this.host.cellHeight();
    const subRow = this.host.subRow();
    if (subRow !== 0 && this.left === 0 && cellH > 0) {
      this.left = subRow < cellH / 2 ? subRow : subRow - cellH;
      this.glide();
    }
    this.markMoving();
  }

  /** `data-scrolling` is on the terminal while a glide or a settle is still to move its view: a script waits it out */
  private markMoving(): void {
    this.host.moving(this.cancel !== null || this.settleTimer !== null);
  }
}
