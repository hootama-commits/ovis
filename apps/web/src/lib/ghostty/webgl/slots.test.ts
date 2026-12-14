import { expect, test } from "bun:test";
import { orderMoves, RowSlots } from "./slots.ts";

/** rows keyed by one letter each; the letter's code is its hash */
const keyed = (slots: RowSlots<string>, list: string | Map<number, string>) => {
  const rows = typeof list === "string" ? new Map(list.split("").map((key, y) => [y, key])) : list;
  return slots.assign([...rows.keys()], (y) => rows.get(y)!.charCodeAt(0), (y) => rows.get(y)!);
};
const letters = (rows: number) => new RowSlots<string>(rows, (a, b) => a === b);
const encoded = (plan: readonly (readonly [number, number])[]) => plan.map(([y]) => y);

test("a first frame encodes every row, each into its own slot", () => {
  const slots = letters(4);
  const plan = keyed(slots, "abcd");
  expect(encoded(plan)).toEqual([0, 1, 2, 3]);
  expect(new Set([0, 1, 2, 3].map((y) => slots.slotOf(y))).size).toBe(4);
});

test("a scroll of k rows keeps the slots of the rows that moved and encodes only the k new rows", () => {
  const slots = letters(6);
  keyed(slots, "abcdef");
  const before = [0, 1, 2, 3, 4, 5].map((y) => slots.slotOf(y));
  const plan = keyed(slots, "cdefgh");
  expect(encoded(plan)).toEqual([4, 5]);
  // the rows that moved up two are drawn from the slots they were written into
  expect([0, 1, 2, 3].map((y) => slots.slotOf(y))).toEqual(before.slice(2));
  // the new rows take the slots the rows that left the screen gave up
  expect(new Set(plan.map(([, slot]) => slot))).toEqual(new Set(before.slice(0, 2)));
});

test("a row whose key did not change keeps its slot and is not encoded", () => {
  const slots = letters(3);
  keyed(slots, "abc");
  const slot = slots.slotOf(1);
  expect(keyed(slots, new Map([[1, "b"]]))).toEqual([]);
  expect(slots.slotOf(1)).toBe(slot);
});

test("rows that read the same (blank rows) each keep a slot of their own", () => {
  const slots = letters(5);
  keyed(slots, "a----");
  const plan = keyed(slots, "----b");
  expect(encoded(plan)).toEqual([4]);
  expect(new Set([0, 1, 2, 3, 4].map((y) => slots.slotOf(y))).size).toBe(5);
});

test("a row changed alone is encoded into its own slot, never one another row still shows", () => {
  const slots = letters(3);
  keyed(slots, "abc");
  const shown = [0, 2].map((y) => slots.slotOf(y));
  const plan = keyed(slots, new Map([[1, "a"]]));
  expect(plan).toEqual([[1, slots.slotOf(1)]]);
  expect(shown).not.toContain(slots.slotOf(1));
});

test("two rows whose hashes are equal but whose content is not never share a slot", () => {
  // every row hashes alike: only the content check tells them apart
  const slots = new RowSlots<string>(3, (a, b) => a === b);
  const assign = (list: string) => slots.assign([0, 1, 2], () => 7, (y) => list[y]!);
  assign("abc");
  const [a, b, c]: number[] = [0, 1, 2].map((y) => slots.slotOf(y));
  const plan = assign("bcd");
  // b and c moved up and keep their slots; d is new and is written into the slot a gave up
  expect(plan).toEqual([[2, a!]]);
  expect([0, 1, 2].map((y) => slots.slotOf(y))).toEqual([b!, c!, a!]);
  const again = assign("xyz");
  expect(encoded(again)).toEqual([0, 1, 2]);
});

test("a row drawn from a slot that already holds its content is told what the slot holds", () => {
  const slots = new RowSlots<{ text: string }>(3, (a, b) => a.text === b.text);
  const first = [{ text: "a" }, { text: "b" }, { text: "c" }];
  slots.assign([0, 1, 2], (y) => first[y]!.text.charCodeAt(0), (y) => first[y]!);
  // the same content in new objects, scrolled up one: b and c are kept, d is new
  const next = [{ text: "b" }, { text: "c" }, { text: "d" }];
  const kept = new Map<number, { text: string }>();
  slots.assign([0, 1, 2], (y) => next[y]!.text.charCodeAt(0), (y) => next[y]!, (y, held) => kept.set(y, held));
  expect([...kept]).toEqual([[0, first[1]!], [1, first[2]!]]);
  expect(kept.get(0)).toBe(first[1]);
});

test("rows handed over out of order are planned in row order, each with its own content", () => {
  const slots = letters(4);
  keyed(slots, "abcd");
  const order = [3, 0, 2, 1], next = "wxyz";
  const plan = slots.assign(order, (y) => next.charCodeAt(y), (y) => next[y]!);
  expect(encoded(plan)).toEqual([0, 1, 2, 3]);
  // each written slot now holds its row's letter: the same letters again are all kept
  expect(keyed(slots, "wxyz")).toEqual([]);
});

test("a row handed over twice in one call is looked at once", () => {
  const slots = letters(3);
  keyed(slots, "abc");
  const next = "bde";
  slots.assign([0, 0, 1, 2], (y) => next.charCodeAt(y), (y) => next[y]!);
  expect(new Set([0, 1, 2].map((y) => slots.slotOf(y))).size).toBe(3);
  expect(keyed(slots, "bde")).toEqual([]);
});

test("after a reset every changed row is encoded again", () => {
  const slots = letters(3);
  keyed(slots, "abc");
  slots.reset();
  expect(encoded(keyed(slots, "abc"))).toEqual([0, 1, 2]);
});

test("the moves that put row elements in a new order: a rotation by k moves k elements", () => {
  const apply = (current: string[], expected: string[]): { order: string[]; moved: number } => {
    const order = [...current];
    const moves = orderMoves(order, expected);
    for (const [item, before] of moves) {
      order.splice(order.indexOf(item), 1);
      order.splice(before === null ? order.length : order.indexOf(before), 0, item);
    }
    return { order, moved: moves.length };
  };
  const rows = "abcdefghij".split("");
  const rotated = [...rows.slice(3), ...rows.slice(0, 3)];
  expect(apply(rows, rotated)).toEqual({ order: rotated, moved: 3 });
  // the other way round (a scroll down on screen): the last element moves to the front, alone
  const back = [...rows.slice(-1), ...rows.slice(0, -1)];
  expect(apply(rows, back)).toEqual({ order: back, moved: 1 });
  const backThree = [...rows.slice(-3), ...rows.slice(0, -3)];
  expect(apply(rows, backThree)).toEqual({ order: backThree, moved: 3 });
  expect(apply(rows, rows)).toEqual({ order: rows, moved: 0 });
  const shuffled = "jbhadgcfie".split("");
  expect(apply(rows, shuffled).order).toEqual(shuffled);
});
