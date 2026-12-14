import { afterEach, describe, expect, test } from "bun:test";
import { patchCells, predictHarness, PROMPT, RUN, type Drawn, type PredictHarness } from "./predict.test-support.ts";
import type { PredictiveEcho } from "./predict.ts";

let opened: PredictHarness[] = [];
afterEach(() => {
  for (const harness of opened) harness.dispose();
  opened = [];
});

async function harness(options: { cols?: number; mode?: PredictiveEcho } = {}): Promise<PredictHarness> {
  const made = await predictHarness(options);
  opened.push(made);
  return made;
}

/** a bash prompt whose first key ("l") came back `echoAfter` ms after it was typed: its epoch is confirmed */
async function confirmedPrompt(options: { cols?: number; mode?: PredictiveEcho; echoAfter?: number } = {}): Promise<PredictHarness> {
  const h = await harness(options);
  h.server(PROMPT);
  h.frame();
  h.type("l");
  h.frame();
  h.clock.advance(options.echoAfter ?? 100);
  h.server("l");
  h.frame();
  return h;
}

/** every frame of a run, so a guess shown for one frame only is caught */
function recorder(h: PredictHarness): { frame: () => Drawn; seen: Drawn[] } {
  const seen: Drawn[] = [];
  return { seen, frame: () => { const drawn = h.frame(); seen.push(drawn); return drawn; } };
}
const SENTINEL = "Zq9";
const shows = (seen: Drawn[], text: string): Drawn[] => seen.filter((drawn) => drawn.rows.some((row) => row.includes(text)) || patchCells(drawn.patch).some((cell) => text.includes(cell.at(-1)!)));

describe("epochs", () => {
  test("the first key of a line is not drawn until the pty echoes it", async () => {
    const h = await harness();
    h.server(PROMPT);
    h.frame();
    h.type("l");
    expect(h.state.frames).toBe(1);
    expect(h.frame().rows[0]).toBe("$");
    h.clock.advance(100);
    h.server("l");
    const echoed = h.frame();
    expect(echoed.rows[0]).toBe("$ l");
    expect(patchCells(echoed.patch)).toEqual([]);
  });

  test("once an echo confirmed the epoch, the next key is drawn in the very next frame", async () => {
    const h = await confirmedPrompt();
    const asked = h.state.frames;
    h.type("s");
    expect(h.state.frames).toBe(asked + 1);
    const drawn = h.frame();
    expect(drawn.rows[0]).toBe("$ ls");
    expect(patchCells(drawn.patch)).toEqual(["0:3:s"]);
    expect(drawn.cursor).toEqual({ x: 4, y: 0 });
  });

  test("the echo that confirms a predicted cell changes nothing on the screen", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    const before = h.frame();
    h.server("s");
    const after = h.frame();
    expect(after.rows).toEqual(before.rows);
    expect(after.cursor).toEqual(before.cursor);
    expect(patchCells(after.patch)).toEqual([]);
  });

  test("output that moves the cursor off the predicted row ends the epoch, and the next key waits for its echo", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.server("\r\nlater\r\n$ ");
    expect(h.frame().rows).toEqual(["$ l", "later", "$", "", "", ""]);
    h.type("x");
    expect(h.frame().rows[2]).toBe("$");
  });

  test("reset and drop let go of every prediction, ask for the frame that erases it, and the next key waits for its echo", async () => {
    for (const end of ["reset", "drop"] as const) {
      const h = await confirmedPrompt();
      h.type("s");
      expect(h.frame().rows[0]).toBe("$ ls");
      const asked = h.state.frames;
      h.predictor[end]();
      expect(h.state.frames).toBe(asked + 1);
      expect(patchCells(h.frame().patch)).toEqual([]);
      h.type("t");
      expect(h.frame().rows[0]).toBe("$ l");
    }
  });

  test("a key that ends the epoch (Escape, a paste) asks for the frame that erases its guesses", async () => {
    for (const [data, predictable] of [["\x1b", true], ["pasted", false]] as const) {
      const h = await confirmedPrompt();
      h.type("s");
      expect(h.frame().rows[0]).toBe("$ ls");
      const asked = h.state.frames;
      h.type(data, predictable);
      expect(h.state.frames).toBe(asked + 1);
      expect(h.frame().rows[0]).toBe("$ l");
    }
  });
});

describe("the line editor (bracketed paste)", () => {
  test("nothing is predicted where the program has bracketed paste off, however it echoes", async () => {
    const h = await harness();
    h.server("$ ");
    h.frame();
    h.type("l");
    h.frame();
    h.server("l");
    h.frame();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ l");
  });

  test("a command that turns echo off after a confirmed key shows nothing typed for it, in any frame (read -n1; read -s)", async () => {
    const h = await confirmedPrompt();
    const { frame, seen } = recorder(h);
    h.type("s");
    frame();
    h.server("s");
    frame();
    h.type("\r");
    h.server(RUN);
    frame();
    h.type("q");
    h.server("q");
    frame();
    for (const key of SENTINEL) { h.type(key); frame(); }
    h.clock.advance(3000);
    frame();
    expect(shows(seen, SENTINEL)).toEqual([]);
    expect(seen.flatMap((drawn) => patchCells(drawn.patch)).filter((cell) => !cell.endsWith(":s"))).toEqual([]);
  });

  test("bracketed paste going off erases every guess in that same draw", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    h.type("x");
    expect(h.frame().rows[0]).toBe("$ lsx");
    h.server("\x1b[?2004l");
    expect(patchCells(h.frame().patch)).toEqual([]);
    expect(h.frame().rows[0]).toBe("$ l");
  });

  test("a masked prompt parsed between the keydown and the key's send is never drawn", async () => {
    const h = await confirmedPrompt();
    const { frame, seen } = recorder(h);
    h.type("\r");
    h.server(`${RUN}Password: `);
    for (const key of SENTINEL) { h.type(key); frame(); }
    expect(shows(seen, SENTINEL)).toEqual([]);
  });

  test("a prompt still waiting in the write queue while a confirmed line draws: the keys after Enter are never drawn", async () => {
    const h = await confirmedPrompt();
    const { frame, seen } = recorder(h);
    h.type("s");
    frame();
    h.type("\r");
    for (const key of SENTINEL) { h.type(key); frame(); }
    h.server(`s${RUN}Password: `);
    frame();
    h.clock.advance(3000);
    frame();
    expect(shows(seen, SENTINEL)).toEqual([]);
  });
});

describe("witnesses", () => {
  test("a cell that already showed the key when it was sent proves nothing", async () => {
    const h = await harness();
    const { frame, seen } = recorder(h);
    h.server(`${PROMPT}${SENTINEL}\x1b[3D`);
    frame();
    for (const key of SENTINEL) { h.type(key); frame(); }
    h.server(SENTINEL);
    frame();
    h.type("x");
    frame();
    expect(seen.flatMap((drawn) => patchCells(drawn.patch))).toEqual([]);
  });

  test("output that writes the first key's character without moving the cursor past it is no echo", async () => {
    const h = await harness();
    const { frame, seen } = recorder(h);
    h.server(PROMPT);
    h.type("a");
    h.type(SENTINEL[0]!);
    h.server("\x1b7a\x1b8");
    frame();
    h.type("y");
    frame();
    expect(seen.flatMap((drawn) => patchCells(drawn.patch))).toEqual([]);
  });

  test("only the epoch's first guess can confirm it", async () => {
    const h = await harness();
    h.server(PROMPT);
    h.type("a");
    h.type("b");
    h.server("\x1b[1Cb");
    h.frame();
    h.type("c");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("a masking glyph never confirms, even when it is the key typed", async () => {
    const h = await harness();
    h.server(PROMPT);
    h.type("*");
    h.server("*");
    h.frame();
    h.type("y");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("bracketed paste turned off and on again within one write still ends the epoch", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.server(`\x1b[?2004l\x1b[?2004h`);
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("a replay of old output that restores the first key's cell confirms nothing and ends the epoch", async () => {
    const h = await harness();
    const { frame, seen } = recorder(h);
    h.server(PROMPT);
    h.type("a");
    h.type(SENTINEL[0]!);
    h.replay("a");
    frame();
    h.type("y");
    frame();
    expect(seen.flatMap((drawn) => patchCells(drawn.patch))).toEqual([]);
  });
});

describe("mismatch and expiry", () => {
  test("a wrong echo erases the whole epoch in the frame that shows it, and nothing is predicted until the next prompt", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    h.type("x");
    expect(h.frame().rows[0]).toBe("$ lsx");
    h.server("s");
    expect(h.frame().rows[0]).toBe("$ lsx");
    h.server("Q");
    const shown = h.frame();
    expect(shown.rows[0]).toBe("$ lsQ");
    expect(patchCells(shown.patch)).toEqual([]);
    h.type("y");
    expect(h.frame().rows[0]).toBe("$ lsQ");
    h.server("y");
    h.frame();
    h.type("\r");
    h.server(`${RUN}${PROMPT}`);
    h.frame();
    h.type("a");
    expect(h.frame().rows[1]).toBe("$");
    h.server("a");
    h.frame();
    h.type("b");
    expect(h.frame().rows[1]).toBe("$ ab");
  });

  test("a blank where the cursor passed a guess is a mismatch too", async () => {
    const h = await confirmedPrompt();
    h.type("x");
    expect(h.frame().rows[0]).toBe("$ lx");
    h.server(" ");
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("y");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("after a mismatch, Ctrl+U and a cursor that moves on the same line do not lift the stop; a new prompt does", async () => {
    const h = await confirmedPrompt();
    h.type("x");
    h.frame();
    h.server("Q");
    h.frame();
    h.type("\x15");
    h.server("\b");
    h.frame();
    h.type("a");
    h.server("a");
    h.frame();
    h.type("b");
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("\r");
    h.server(`${RUN}${PROMPT}`);
    h.frame();
    h.type("c");
    h.frame();
    h.server("c");
    h.frame();
    h.type("d");
    expect(patchCells(h.frame().patch)).toEqual(["1:3:d"]);
  });

  test("keys the pty never echoes are never drawn and expire in silence", async () => {
    const h = await harness();
    h.server(`${PROMPT}`);
    h.frame();
    for (const key of "hunter2") {
      h.type(key);
      expect(h.frame().rows[0]).toBe("$");
    }
    h.clock.advance(2500);
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("\x15");
    h.type("l");
    h.frame();
    h.server("l");
    h.frame();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ l");
    h.type("\r");
    h.server(`${RUN}${PROMPT}`);
    h.frame();
    h.type("a");
    h.frame();
    h.server("a");
    h.frame();
    h.type("b");
    expect(h.frame().rows[1]).toBe("$ ab");
  });

  test("a drawn prediction that outlives four round trips is erased by a frame it asks for, and prediction stops until the next prompt", async () => {
    const h = await confirmedPrompt({ echoAfter: 100 });
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    const asked = h.state.frames;
    h.clock.advance(399);
    expect(h.state.frames).toBe(asked);
    h.clock.advance(1);
    expect(h.state.frames).toBe(asked + 1);
    expect(h.frame().rows[0]).toBe("$ l");
    h.type("t");
    expect(h.frame().rows[0]).toBe("$ l");
  });

  test("expiry is four round trips, at least 250 ms and at most 2500 ms", async () => {
    for (const [roundTrip, expiry] of [[30, 250], [100, 400], [1000, 2500]] as const) {
      const h = await confirmedPrompt({ echoAfter: roundTrip });
      h.type("s");
      h.frame();
      h.clock.advance(expiry - 1);
      expect(h.frame().rows[0]).toBe("$ ls");
      h.clock.advance(1);
      expect(h.frame().rows[0]).toBe("$ l");
    }
  });
});

describe("line editing", () => {
  test("Backspace moves the predicted cursor left and blanks its cell, and predicts nothing at the epoch's start", async () => {
    const h = await confirmedPrompt();
    h.type("\x7f");
    const erased = h.frame();
    expect(erased.rows[0]).toBe("$");
    expect(erased.cursor).toEqual({ x: 2, y: 0 });
    expect(patchCells(erased.patch)).toEqual(["0:2: "]);
    h.type("\x7f");
    const atAnchor = h.frame();
    expect(atAnchor.rows[0]).toBe("$");
    expect(atAnchor.cursor).toEqual({ x: 2, y: 0 });
    h.server("\b \b");
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("a");
    expect(h.frame().rows[0]).toBe("$ a");
  });

  test("Home and End, and Ctrl+A and Ctrl+E, move the predicted cursor to the epoch's start and the end of the known text", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    h.server("s");
    h.frame();
    for (const [key, x] of [["\x1b[H", 2], ["\x1b[F", 4], ["\x01", 2], ["\x05", 4], ["\x1bOH", 2], ["\x1bOF", 4]] as const) {
      h.type(key);
      expect(h.frame().cursor).toEqual({ x, y: 0 });
    }
  });

  test("raw Left and Right move the predicted cursor within the known text, and a key typed there shifts the rest of the line right", async () => {
    const h = await confirmedPrompt();
    h.type("b");
    h.type("c");
    h.server("bc");
    h.frame();
    h.type("\x1b[D");
    h.type("\x1bOD");
    expect(h.frame().cursor).toEqual({ x: 3, y: 0 });
    h.server("\b\b");
    h.frame();
    h.type("X");
    const inserted = h.frame();
    expect(inserted.rows[0]).toBe("$ lXbc");
    expect(inserted.cursor).toEqual({ x: 4, y: 0 });
    expect(patchCells(inserted.patch)).toEqual(["0:3:X", "0:4:b", "0:5:c"]);
    h.server("X");
    expect(h.frame().rows[0]).toBe("$ lXbc");
    h.server("bc\b\b");
    const settled = h.frame();
    expect(settled.rows[0]).toBe("$ lXbc");
    expect(patchCells(settled.patch)).toEqual([]);
    expect(settled.cursor).toEqual({ x: 4, y: 0 });
    h.type("\x1b[C");
    h.type("\x1b[C");
    h.type("\x1b[C");
    expect(h.frame().cursor).toEqual({ x: 6, y: 0 });
  });

  test("a key that would reach the last column ends the epoch instead of predicting a wrap", async () => {
    const h = await confirmedPrompt({ cols: 8 });
    for (const key of "bcd") h.type(key);
    expect(h.frame().rows[0]).toBe("$ lbcd");
    h.type("e");
    expect(h.frame().rows[0]).toBe("$ l");
  });

  test("a key that is not predicted, a paste and an arrow sent as herdr's named key end the epoch", async () => {
    for (const [data, predictable] of [["\t", true], ["\x17", true], ["pasted", true], ["\x1b[D", false], ["s", false]] as const) {
      const h = await confirmedPrompt();
      h.type(data, predictable);
      h.type("t");
      expect(patchCells(h.frame().patch)).toEqual([]);
    }
  });

  test("each decision reads the row once", async () => {
    const h = await confirmedPrompt({ cols: 200 });
    h.state.rowReads = 0;
    h.type("s");
    expect(h.state.rowReads).toBe(1);
    h.frame();
    expect(h.state.rowReads).toBe(2);
  });
});

describe("output as it arrives", () => {
  test("a frame that arrived before the key, parsed after it, confirms nothing", async () => {
    const h = await harness();
    h.server(PROMPT);
    h.frame();
    h.arrive("a");
    h.type("a");
    h.parse();
    h.frame();
    h.type("b");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("guesses are hidden while output that arrived is not parsed yet, and judged once it is", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.arrive(`${RUN}Password: `);
    h.type(SENTINEL[0]!);
    const behind = h.frame();
    expect(patchCells(behind.patch)).toEqual([]);
    h.parse();
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("a key typed while output is behind starts no epoch", async () => {
    const h = await harness();
    h.server(PROMPT);
    h.arrive("");
    h.type("a");
    h.parse();
    h.server("a");
    h.frame();
    h.type("b");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("the pane's lifetime moving (a reset, input this page did not type, another viewer's grid) ends the epoch", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.state.lifetime++;
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("t");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("another viewer of the pane closes prediction at the next draw", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.state.shared = true;
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("t");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("a composition starting during a stop keeps the stop: only the line editor stopping and starting lifts it", async () => {
    const h = await confirmedPrompt();
    h.type("x");
    h.frame();
    h.server("Q");
    h.frame();
    h.predictor.drop();
    h.type("a");
    h.server("a");
    h.frame();
    h.type("b");
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("\r");
    h.server(`${RUN}${PROMPT}`);
    h.frame();
    h.type("c");
    h.frame();
    h.server("c");
    h.frame();
    h.type("d");
    expect(patchCells(h.frame().patch)).toEqual(["1:3:d"]);
  });

  test("a key typed and erased before its echo: the insertion's echo, drawn first, is no mismatch", async () => {
    const h = await confirmedPrompt();
    h.type("x");
    h.type("\x7f");
    h.server("x");
    expect(h.frame().rows[0]).toBe("$ l");
    h.server("\b \b");
    h.frame();
    h.type("y");
    expect(patchCells(h.frame().patch)).toEqual(["0:3:y"]);
  });

  test("the status names why nothing is drawn", async () => {
    const h = await harness({ mode: "auto" });
    h.server("$ ");
    h.frame();
    expect(h.predictor.status()).toBe("editor");
    h.server("\x1b[?2004h");
    h.frame();
    expect(h.predictor.status()).toBe("fast");
    h.state.shared = true;
    h.frame();
    expect(h.predictor.status()).toBe("viewer");
    h.state.shared = false;
    h.state.mode = "always";
    h.frame();
    expect(h.predictor.status()).toBe("active");
    h.state.mode = "off";
    h.frame();
    expect(h.predictor.status()).toBe("off");
  });
});

describe("fresh prompts", () => {
  test("after Enter, a key at whatever reads next starts nothing until a new prompt turned bracketed paste on (the command's own echo still in flight)", async () => {
    const h = await confirmedPrompt();
    const { frame, seen } = recorder(h);
    h.type("x");
    frame();
    h.type("\r");
    h.type("x");
    frame();
    h.server("x");
    frame();
    h.type("y");
    frame();
    expect(patchCells(seen[0]!.patch)).toEqual(["0:3:x"]);
    expect(seen.slice(1).map((drawn) => patchCells(drawn.patch))).toEqual([[], [], []]);
  });

  test("a line of keys that start no epoch (Up to recall, then Enter) still needs a fresh prompt before the next line", async () => {
    const h = await harness();
    const { frame, seen } = recorder(h);
    h.server(PROMPT);
    frame();
    h.type("\x1b[A");
    frame();
    h.type("\r");
    h.type("x");
    frame();
    // the recalled line's redraw lands only now, its first cell the key typed at the read, the cursor past it
    h.server("xfoo");
    frame();
    h.type("y");
    frame();
    expect(seen.map((drawn) => patchCells(drawn.patch))).toEqual([[], [], [], [], []]);
  });

  test("input this page did not type ends the epoch at the next key too, not only at the next draw", async () => {
    const h = await confirmedPrompt();
    const { frame, seen } = recorder(h);
    h.state.lifetime++;
    h.server("q");
    h.type("t");
    frame();
    h.server("t");
    frame();
    h.type("x");
    frame();
    expect(seen.map((drawn) => patchCells(drawn.patch))).toEqual([[], [], []]);
  });

  test("an echo that lands after its deadline, while the view was scrolled back, confirms nothing", async () => {
    const h = await harness();
    h.server(PROMPT);
    h.frame();
    h.type("l");
    h.frame();
    h.state.scrolledBack = true;
    h.clock.advance(3000);
    h.frame();
    h.server("l");
    h.state.scrolledBack = false;
    h.frame();
    h.type("s");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("the first line after an attach waits for a prompt drawn live: a replayed prompt starts nothing", async () => {
    const h = await harness();
    h.replay(PROMPT);
    h.type("l");
    h.frame();
    h.server("l");
    h.frame();
    h.type("s");
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.type("\r");
    h.server(`${RUN}${PROMPT}`);
    h.frame();
    h.type("c");
    h.frame();
    h.server("c");
    h.frame();
    h.type("d");
    expect(patchCells(h.frame().patch)).toEqual(["1:3:d"]);
  });

  test("a key typed and erased with a frame between: the insertion's echo never shows", async () => {
    const h = await confirmedPrompt();
    const { frame, seen } = recorder(h);
    h.type("x");
    h.type("\x7f");
    frame();
    h.server("x");
    frame();
    h.server("\b \b");
    frame();
    expect(seen.map((drawn) => drawn.rows[0])).toEqual(["$ l", "$ l", "$ l"]);
  });
});

describe("review round 7", () => {
  test("a whole word sent at once that names an object property (constructor) is no edit: the guesses go", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.type("constructor");
    expect(patchCells(h.frame().patch)).toEqual([]);
  });

  test("End goes past a typed trailing space", async () => {
    const h = await confirmedPrompt();
    h.type(" ");
    h.server(" ");
    h.frame();
    h.type("\x1b[H");
    expect(h.frame().cursor).toEqual({ x: 2, y: 0 });
    h.type("\x1b[F");
    expect(h.frame().cursor).toEqual({ x: 4, y: 0 });
  });

  test("x, Backspace, x before any echo: the first x's echo settles nothing, so the cell never flashes blank", async () => {
    const h = await confirmedPrompt();
    const { frame, seen } = recorder(h);
    h.type("x");
    h.type("\x7f");
    h.type("x");
    frame();
    h.server("x");
    frame();
    h.server("\b \b");
    frame();
    h.server("x");
    frame();
    expect(seen.map((drawn) => drawn.rows[0])).toEqual(["$ lx", "$ lx", "$ lx", "$ lx"]);
    expect(patchCells(seen.at(-1)!.patch)).toEqual([]);
  });

  test("a prompt whose bracketed paste sequence is split across writes starts a line like an unsplit one", async () => {
    for (const chunks of [[PROMPT], ["\x1b[?20", "04h$ "]]) {
      const h = await harness();
      for (const chunk of chunks) h.server(chunk);
      h.frame();
      h.type("l");
      h.frame();
      h.server("l");
      h.frame();
      h.type("s");
      expect(h.frame().rows[0]).toBe("$ ls");
    }
  });
});

describe("gates", () => {
  test("the alternate screen, a hidden cursor and a synchronized update close prediction, and the next key waits for its echo", async () => {
    for (const [on, off] of [["\x1b[?1049h", "\x1b[?1049l"], ["\x1b[?25l", "\x1b[?25h"], ["\x1b[?2026h", "\x1b[?2026l"]] as const) {
      const h = await confirmedPrompt();
      h.type("s");
      expect(h.frame().rows[0]).toBe("$ ls");
      h.server(on);
      expect(patchCells(h.frame().patch)).toEqual([]);
      h.server(off);
      expect(patchCells(h.frame().patch)).toEqual([]);
      h.type("t");
      expect(patchCells(h.frame().patch)).toEqual([]);
    }
  });

  test("the mount's gate (observe, a held draft, a masked prompt, a composition) closes prediction at the next draw", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.state.closed = true;
    expect(h.frame().rows[0]).toBe("$ l");
    h.state.closed = false;
    h.type("t");
    expect(h.frame().rows[0]).toBe("$ l");
  });

  test("a view scrolled back hides predictions without letting go of them", async () => {
    const h = await confirmedPrompt();
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ ls");
    h.state.scrolledBack = true;
    expect(patchCells(h.frame().patch)).toEqual([]);
    h.state.scrolledBack = false;
    expect(h.frame().rows[0]).toBe("$ ls");
  });

  test("Off predicts nothing", async () => {
    const h = await confirmedPrompt({ mode: "off" });
    h.type("s");
    expect(h.frame().rows[0]).toBe("$ l");
  });

  test("Auto draws while the echo round trip is above 60 ms and stops only once it falls below 30 ms", async () => {
    const quick = await confirmedPrompt({ mode: "auto", echoAfter: 20 });
    quick.type("s");
    expect(quick.frame().rows[0]).toBe("$ l");

    const h = await confirmedPrompt({ mode: "auto", echoAfter: 100 });
    const shown: boolean[] = [];
    for (const key of "abcdefghijklm") {
      h.type(key);
      shown.push(patchCells(h.frame().patch).length > 0);
      h.clock.advance(10);
      h.server(key);
      h.frame();
    }
    expect(shown).toEqual([...Array(12).fill(true), false]);
  });
});
