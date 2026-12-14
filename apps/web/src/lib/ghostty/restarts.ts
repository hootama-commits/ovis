/** how many times in a row a terminal starts over with a new engine before it gives up */
const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 500;
/** an engine that drew this long without failing counts as well again: a later failure has every restart again */
const RESTARTS_FORGOTTEN_MS = 60_000;
/** restarts a terminal makes, uncharged, because another terminal trapped the engine instance they shared */
const NEIGHBOUR_RESTARTS = 5;

/** the reason a terminal starts over when another terminal's output trapped the engine instance they shared */
export class EngineLostError extends Error {
  constructor(readonly trap: unknown) {
    super("another terminal trapped the engine this one shared", { cause: trap });
  }
}

/** the restarts a terminal has left: charged for its own failures, and apart for a neighbour's */
export class Restarts {
  /** restarts charged in a row */
  charged = 0;
  private neighbours = 0;
  /** forgets the restarts once a restarted engine drew a while; cleared by a failure, so it holds no engine alive */
  private forgiveTimer: ReturnType<typeof setTimeout> | null = null;
  /** the start-over a failure scheduled: dispose() cancels it, so a terminal that went keeps no timer behind */
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  /** a failure: `restart` runs once the terminal may start over (a neighbour's at once), or false once it gives up */
  schedule(neighbour: boolean, restart: () => void): boolean {
    const wait = this.next(neighbour);
    if (wait === null) return false;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      restart();
    }, wait);
    return true;
  }

  private next(neighbour: boolean): number | null {
    if (neighbour) {
      if (this.neighbours >= NEIGHBOUR_RESTARTS) return null;
      this.neighbours++;
      return 0;
    }
    if (this.charged >= MAX_RESTARTS) return null;
    this.charged++;
    // a moment between attempts, longer each time: a fetch that failed for a moment (a relay's hiccup) gets its chance
    return RESTART_DELAY_MS * this.charged;
  }

  /** a restarted engine is in: drawing a while counts as well again */
  forgiveLater(): void {
    this.forgiveTimer = setTimeout(() => {
      this.forgiveTimer = null;
      this.charged = 0;
      this.neighbours = 0;
    }, RESTARTS_FORGOTTEN_MS);
  }

  stopForgiving(): void {
    if (this.forgiveTimer !== null) clearTimeout(this.forgiveTimer);
    this.forgiveTimer = null;
  }

  /** the terminal went: neither a start-over nor a forgiving is left to run */
  dispose(): void {
    this.stopForgiving();
    if (this.restartTimer !== null) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }
}
