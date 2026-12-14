/**
 * Which GPU slot draws each grid row. A slot holds one row's instance data, written once; the screen row it shows is
 * looked up when the frame is drawn. A scroll hands the engine's rows to the renderer as changed, every one of them, but
 * most are rows already on the GPU one place up or down: a changed row whose content another changed row's slot already
 * holds takes that slot over, and only rows whose content is nowhere are encoded again.
 *
 * A row's content is looked up by a number (its hash) and confirmed with `same`: a hash alone never decides, so two rows
 * that hash alike but differ are never drawn from one slot. Nothing is allocated per row: a scroll runs every frame.
 */
export class RowSlots<T> {
  /** the slot drawing each grid row; always a permutation of 0..rows-1 */
  private readonly slots: number[];
  /** what each slot was last written from, undefined when it holds nothing a row can take over, and its hash */
  private readonly held: (T | undefined)[];
  private readonly hashes: Int32Array;
  /** per call: slots given up, by hash, in the order they were given up (a chain through `next`) */
  private readonly first = new Map<number, number>();
  private readonly last = new Map<number, number>();
  private readonly next: Int32Array;
  private readonly taken: Uint8Array;
  /** per call: the rows already looked at, so a row handed over twice is looked at once */
  private readonly looked: Uint8Array;
  private readonly pending: number[] = [];
  private readonly wanted: number[] = [];
  private readonly free: number[] = [];

  constructor(readonly rows: number, private readonly same: (a: T, b: T) => boolean) {
    this.slots = Array.from({ length: rows }, (_, y) => y);
    this.held = Array.from({ length: rows }, () => undefined);
    this.hashes = new Int32Array(rows);
    this.next = new Int32Array(rows);
    this.taken = new Uint8Array(rows);
    this.looked = new Uint8Array(rows);
  }

  slotOf(y: number): number { return this.slots[y]!; }

  /**
   * Gives each changed row (`changed`; `hash` and `value` read its content) a slot: the slot it has when
   * that slot already holds its content, else a slot another changed row gave up that holds it, else one that must be
   * written. Answers the rows to encode, each with the slot to write, in row order. `kept` is told each row drawn from a
   * slot that holds its content, with what the slot holds, right after the `same` call that matched it: a caller can keep
   * that one object for the row, so the next comparison of the same content is one of identity.
   */
  assign(changed: readonly number[], hash: (y: number) => number, value: (y: number) => T, kept?: (y: number, held: T) => void): [y: number, slot: number][] {
    const { pending, wanted, free, first, last, next, taken, held, hashes, looked } = this;
    pending.length = 0; wanted.length = 0; free.length = 0;
    first.clear(); last.clear();
    looked.fill(0);
    for (const y of changed) {
      if (looked[y] === 1) continue;
      looked[y] = 1;
      const slot = this.slots[y]!, h = hash(y) | 0, had = held[slot];
      if (had !== undefined && hashes[slot] === h && this.same(had, value(y))) { kept?.(y, had); continue; }
      pending.push(y);
      wanted.push(h);
      free.push(slot);
      taken[slot] = 0;
      if (had === undefined) continue;
      // given-up slots of one hash are tried in the order they were given up, so equal rows keep their order
      next[slot] = -1;
      const tail = last.get(hashes[slot]!);
      if (tail === undefined) first.set(hashes[slot]!, slot);
      else next[tail] = slot;
      last.set(hashes[slot]!, slot);
    }
    const plan: [number, number][] = [];
    for (let i = 0; i < pending.length; i++) {
      const y = pending[i]!, mine = value(y);
      let slot = first.get(wanted[i]!) ?? -1;
      while (slot !== -1 && (taken[slot] === 1 || !this.same(held[slot]!, mine))) slot = next[slot]!;
      // encoded: the second field holds its place in `pending` until a slot is picked for it
      if (slot === -1) { plan.push([y, i]); continue; }
      taken[slot] = 1;
      this.slots[y] = slot;
      kept?.(y, held[slot]!);
    }
    plan.sort((a, b) => a[0] - b[0]);
    let k = 0;
    for (const entry of plan) {
      while (taken[free[k]!] === 1) k++;
      const slot = free[k++]!, [y, at] = entry;
      entry[1] = slot;
      this.slots[y] = slot;
      held[slot] = value(y);
      hashes[slot] = wanted[at]!;
    }
    return plan;
  }

  /** nothing any slot holds can be taken over: the atlas or the buffers started over */
  reset(): void { this.held.fill(undefined); }
}

/**
 * The moves (`item` placed before `before`, null for the end) that turn `current` into `expected`, as few as the order
 * allows: the longest run of items already in expected order (not necessarily adjacent) stays, and every other item is
 * placed, from the end, in front of the one that follows it in `expected`. A rotation by k either way costs k moves.
 */
export function orderMoves<T>(current: readonly T[], expected: readonly T[]): [item: T, before: T | null][] {
  const at = new Map<T, number>();
  current.forEach((item, i) => at.set(item, i));
  // the longest increasing run of current positions, read in expected order (patience sorting with back links)
  const tails: number[] = [], back: number[] = new Array<number>(expected.length).fill(-1);
  expected.forEach((item, i) => {
    const position = at.get(item);
    if (position === undefined) return;
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (at.get(expected[tails[middle]!]!)! < position) low = middle + 1;
      else high = middle;
    }
    if (low > 0) back[i] = tails[low - 1]!;
    tails[low] = i;
  });
  const stays = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i !== -1; i = back[i]!) stays.add(i);
  const moves: [T, T | null][] = [];
  for (let i = expected.length - 1; i >= 0; i--) {
    if (!stays.has(i)) moves.push([expected[i]!, expected[i + 1] ?? null]);
  }
  return moves;
}
