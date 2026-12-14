import { requestShownFrame } from "../shownFrame.ts";
import { DrawPace } from "./drawPace.ts";

/** what the frames read of their terminal, and draw it by */
export interface FramesHost {
  disposed(): boolean;
  syncOutput(): boolean;
  draw(): void;
}

/**
 * When the terminal draws. A frame for new output (`output`) may wait out a flood's pause (DrawPace); anything else (a
 * scroll, a resize, a selection, a key typed) is drawn in the next animation frame, and takes the place of a frame still
 * waiting.
 */
export class Frames {
  readonly pace = new DrawPace();
  /** while a parsed write is followed (afterWrite): a frame asked for then, by the selection's redraw too, is output's */
  afterOutput = false;
  private cancelFrame: (() => void) | null = null;
  /** the frame asked for waits out a flood's pause (DrawPace) before it asks for an animation frame */
  private paced = false;

  constructor(private readonly host: FramesHost) {}

  schedule(output = this.afterOutput): void {
    if (this.host.disposed()) return;
    const wait = output ? this.pace.wait(performance.now()) : 0;
    if (this.cancelFrame !== null) {
      // a frame waiting out a pause gives way once the pause is over (a key typed, even inside a synchronized update)
      if (!this.paced || wait > 0) return;
      this.cancelFrame();
    }
    this.paced = wait > 0;
    if (!this.paced) {
      this.requestFrame();
      return;
    }
    const timer = setTimeout(() => {
      this.paced = false;
      this.cancelFrame = null;
      // a synchronized update opened meanwhile: its end asks for the frame (held), which then has what it drew to tell
      if (!this.host.syncOutput()) this.requestFrame();
    }, wait);
    this.cancelFrame = () => clearTimeout(timer);
  }

  /** a frame drawn now takes the place of the one waiting */
  drawingNow(): void {
    if (this.cancelFrame !== null) {
      this.cancelFrame();
      this.cancelFrame = null;
      this.paced = false;
    }
  }

  /** the user typed: what the program answers is drawn at once; inside a synchronized update the waiting frame stays: its end asks for the frame (held) */
  typed(): void {
    this.pace.typed();
    if (this.paced && !this.host.syncOutput()) this.schedule();
  }

  dispose(): void { this.cancelFrame?.(); }

  private requestFrame(): void {
    this.cancelFrame = requestShownFrame(() => {
      this.cancelFrame = null;
      this.host.draw();
    });
  }
}
