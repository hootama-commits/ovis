import { expect, test } from "bun:test";
import { fc } from "../../../../../packages/protocol/property.test-helpers.ts";
import { LINE_MAX, patchCells, predictHarness, readline, RUN, type Drawn, type PredictHarness, type ServerModel } from "./predict.test-support.ts";

/** `read -s`, sudo: nothing typed is echoed, and the line editor is not reading (bracketed paste off) */
function password(): ServerModel {
  const prompt = "Password: ";
  return { prompt, key: (data) => data === "\r" ? `\r\n${prompt}` : data === "\x03" ? `^C\r\n${prompt}` : "", tick: () => "" };
}

/** echoes the first keys of each line as typed and every later one as another character or a blank */
function wrongEcho(good: number): ServerModel {
  const prompt = "\x1b[?2004h> ";
  let typed = 0;
  return {
    prompt,
    key(data) {
      if (data === "\r") { typed = 0; return `${RUN}${prompt}`; }
      if (typed >= LINE_MAX) return "";
      typed++;
      return typed <= good ? data : typed % 2 === 0 ? " " : String.fromCharCode(data.charCodeAt(0) + 1);
    },
    tick: () => "",
  };
}

/** readline with a clock another process writes at the top right, the cursor put back where it was */
function clocked(): ServerModel {
  const shell = readline();
  let n = 0;
  return { ...shell, key: (data) => shell.key(data), tick: () => `\x1b7\x1b[1;34H${String(n++ % 100).padStart(2, "0")}:00\x1b8` };
}

type Action =
  | { kind: "key"; key: string; predictable: boolean }
  | { kind: "deliver"; bytes: number }
  | { kind: "frame" }
  | { kind: "wait"; ms: number }
  | { kind: "tick" };

const printable = fc.constantFrom("a", "b", "c", "x", " ");
const editing = fc.constantFrom("\x7f", "\x1b[D", "\x1b[C", "\x1b[H", "\x1b[F", "\r", "\x03");
const keyAction = (keys: fc.Arbitrary<string>): fc.Arbitrary<Action> => fc.oneof(
  { weight: 6, arbitrary: keys.map((key): Action => ({ kind: "key", key, predictable: true })) },
  { weight: 1, arbitrary: fc.constantFrom("xy", "abc").map((key): Action => ({ kind: "key", key, predictable: false })) },
);
const actions = (keys: fc.Arbitrary<string>, deliverMax: number): fc.Arbitrary<Action[]> => fc.array(fc.oneof(
  { weight: 5, arbitrary: keyAction(keys) },
  { weight: 3, arbitrary: fc.integer({ min: 1, max: deliverMax }).map((bytes): Action => ({ kind: "deliver", bytes })) },
  { weight: 4, arbitrary: fc.constant<Action>({ kind: "frame" }) },
  { weight: 2, arbitrary: fc.integer({ min: 1, max: 400 }).map((ms): Action => ({ kind: "wait", ms })) },
  { weight: 1, arbitrary: fc.constant<Action>({ kind: "tick" }) },
), { maxLength: 80 });

/** Plays `script` against `model`, calling `each` with every frame and the one before it, then `last` with the harness;
 *  the harness is let go of however the example ends, a failed assertion included. */
async function play(model: ServerModel, script: Action[], each: (drawn: Drawn, before: Drawn | null, h: PredictHarness) => void,
  last: (h: PredictHarness) => void = () => {}): Promise<void> {
  const h = await predictHarness({ cols: 40, rows: 6, mode: "always" });
  try {
    run(h, model, script, each);
    last(h);
  } finally {
    h.dispose();
  }
}

function run(h: PredictHarness, model: ServerModel, script: Action[], each: (drawn: Drawn, before: Drawn | null, h: PredictHarness) => void): void {
  let pending = model.prompt;
  let before: Drawn | null = null;
  const frame = (): void => {
    const drawn = h.frame();
    each(drawn, before, h);
    before = drawn;
  };
  for (const action of script) {
    switch (action.kind) {
      case "key": h.type(action.key, action.predictable); pending += model.key(action.key); break;
      case "deliver": h.server(pending.slice(0, action.bytes)); pending = pending.slice(action.bytes); break;
      case "frame": frame(); break;
      case "wait": h.clock.advance(action.ms); break;
      case "tick": pending += model.tick(); break;
    }
  }
  // every guess's expiry runs from the first frame drawn after its key
  h.server(pending);
  frame();
  h.clock.advance(3000);
  frame();
}

const MODELS = {
  readline: { make: () => readline(), keys: fc.oneof(printable, editing), deliverMax: 24 },
  password: { make: password, keys: fc.oneof(printable, fc.constantFrom("\x7f", "\r", "\x03")), deliverMax: 24 },
  "wrong echo": { make: () => wrongEcho(3), keys: fc.oneof({ weight: 5, arbitrary: printable }, { weight: 1, arbitrary: fc.constant("\r") }), deliverMax: 24 },
  "late echo in small chunks": { make: () => readline(), keys: fc.oneof(printable, editing), deliverMax: 3 },
  "unrelated writer": { make: clocked, keys: fc.oneof(printable, editing), deliverMax: 24 },
} as const;

test("once all output is delivered and every expiry passed, the drawn screen is libghostty's, cell for cell", async () => {
  for (const [name, { make, keys, deliverMax }] of Object.entries(MODELS)) {
    await fc.assert(fc.asyncProperty(actions(keys, deliverMax), async (script) => {
      let last: Drawn | null = null;
      await play(make(), script, (drawn) => { last = drawn; }, (h) => {
        expect({ name, rows: last!.rows, cursor: last!.cursor, patch: patchCells(last!.patch) })
          .toEqual({ name, rows: h.screen(), cursor: h.vt.screenCursor(), patch: [] });
      });
    }), { numRuns: 60 });
  }
});

test("a prompt that echoes nothing never has a frame that draws a typed character or a predicted cursor", async () => {
  const { make, keys, deliverMax } = MODELS.password;
  await fc.assert(fc.asyncProperty(actions(keys, deliverMax), async (script) => {
    await play(make(), script, (drawn, _before, current) => {
      expect({ cells: patchCells(drawn.patch), cursor: drawn.patch.cursor }).toEqual({ cells: [], cursor: null });
      expect(drawn.rows).toEqual(current.screen());
    });
  }), { numRuns: 150 });
});

test("no predicted cell of a mismatched epoch survives the frame that shows the mismatch", async () => {
  const { make, keys, deliverMax } = MODELS["wrong echo"];
  let drawnAny = false;
  await fc.assert(fc.asyncProperty(actions(keys, deliverMax), async (script) => {
    await play(make(), script, (drawn, before, current) => {
      drawnAny ||= drawn.patch.rows.size > 0;
      if (before === null) return;
      const screen = current.screen();
      const cursor = current.vt.screenCursor();
      for (const [y, row] of before.patch.rows) {
        const shown = screen[y] ?? "";
        // the pane wrote a cell the guess covered: the cursor passed it, and it shows something else (a blank too)
        const wrong = row.some((cell) => cursor.y === y && cursor.x > cell.x && (shown[cell.x] ?? " ") !== cell.text);
        if (wrong) expect(drawn.patch.rows.get(y) ?? []).toEqual([]);
      }
    });
  }), { numRuns: 150 });
  expect(drawnAny).toBe(true);
});
