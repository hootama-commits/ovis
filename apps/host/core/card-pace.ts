/** A full sweep every few ticks; watched panes alone between sweeps. A pending
 * full sweep takes the next due turn instead of immediately starting another. */
export function cardPace(every: number, reading: () => Promise<void> | null, shown: () => Set<string>, tick: (only?: ReadonlySet<string>) => Promise<void>) {
  let ticks = 0, due = false;
  let all: Promise<void> | null = null;
  return () => {
    if (ticks++ % every === 0) due = true;
    const pending = reading();
    if (pending !== null) {
      if (pending === all) due = false;
      return pending;
    }
    if (due) { due = false; return all = tick(); }
    const panes = shown();
    return panes.size ? tick(panes) : Promise.resolve();
  };
}
