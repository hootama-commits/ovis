import type { PictureLimits } from "../itermPictures.ts";

/** what the switch reads of its terminal, and clears its pictures with */
export interface PictureSwitchHost {
  engineIn(): boolean;
  /** the output stream is between sequences: no picture is being parsed */
  betweenSequences(): boolean;
  /** Kitty's delete-all, given to the engine alone, never to the program */
  clearPictures(): void;
}

/** the mount's Settings choice for pictures: the limits they are drawn within, or null with pictures off */
export class PictureSwitch {
  limits: PictureLimits | null = null;
  /** the pictures were turned off inside a sequence: they are cleared once the stream is between sequences */
  private clearing = false;

  constructor(private readonly host: PictureSwitchHost) {}

  /** turned off, the pictures drawn go */
  set(limits: PictureLimits | null): void {
    const off = limits === null && this.limits !== null;
    this.limits = limits;
    if (!off || !this.host.engineIn()) return;
    this.clearing = true;
    this.clearBetweenSequences();
  }

  clearBetweenSequences(): void {
    if (!this.clearing || !this.host.engineIn() || !this.host.betweenSequences()) return;
    this.clearing = false;
    this.host.clearPictures();
  }
}
