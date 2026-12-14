/**
 * A pane open on a desktop and a phone: coming back to the desktop sends its size, and the program's redraw is drawn
 * whole. The program here redraws as agy 1.5.25 does after a resize: a synchronized update that erases its screen and
 * closes, then a clear and the redraw. Everything the desktop page receives comes 80 ms late, and the redraw reaches the
 * page GAP_MS after the erase. Every animation frame of the desktop from its return on shows the program's 13 rows;
 * before, it showed the erased screen until the redraw came.
 *
 * The hold that keeps the erased screen back is capped (REDRAW_HOLD_MS in lib/ghostty/terminal.ts): a redraw that comes
 * later is drawn after the erased screen, by design. So the gap is not left to the program's sleep, which a loaded
 * runner stretched past the cap (an erase at 175 ms, the redraw at 375 ms): the page holds the program's output until
 * the whole redraw has reached it, then hands the parts on with the gap timed on the page's own clock.
 */
import assert from "node:assert/strict";
import { closeSync, constants, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { herdrRpc } from "../apps/host/herdr/client.ts";
import { delayInbound } from "./delay-inbound.ts";
import { withLiveBrowser } from "./live-browser-harness.ts";
import { shownRow, shownRows } from "./shown-rows.ts";

const DELAY_MS = 80;
const ROWS = 13;
/** between the erase and the redraw on the page: six 60 Hz frames of quiet on the erased screen, half the hold's cap */
const GAP_MS = 100;

/**
 * agy's redraw after a resize, in its parts (term-input-flicker lane, evidence/resize-flash.json). A redraw that starts
 * while `armed` exists writes the rest only once the test writes to `redraw-gate`, so the erase reaches the page alone.
 * The program holds the gate open for reading and writing from its start: opening it never waits, and the test's write
 * always finds a reader while the program runs.
 */
const PROGRAM = String.raw`
import os, signal
def screen(label):
    return "\r\n".join(f"{label} row {i}" for i in range(${ROWS})).encode()
os.mkfifo("redraw-gate")
gate = os.open("redraw-gate", os.O_RDWR)
os.write(1, b"\x1b[2J\x1b[3J\x1b[H" + screen("start"))
pending = 0
def winch(*_):
    global pending
    pending += 1
signal.signal(signal.SIGWINCH, winch)
done = 0
while True:
    if pending == done:
        signal.pause()
        continue
    done = pending
    gated = os.path.exists("armed")
    os.write(1, b"\x1b[?2026h\x1b[?25l\r\x1b[12A\x1b[J\x1b[A\x1b[20Cstatus\r\x1b[?2026l")
    if gated:
        os.read(gate, 16)
    os.write(1, b"\x1b[2J\x1b[3J\x1b[H")
    os.write(1, screen(f"redraw-{done}"))
`;

interface Frame { t: number; filled: number; first: string }
interface Arrival { t: number; size: number; zstd: boolean }
interface RedrawGate { arm(pane: string, lastRow: string): void; erased: boolean; redrawn: boolean; held: number }
declare global { interface Window { redrawFrames: { frames: Frame[]; recording: boolean }; sentSizes: [number, number][]; ptyArrivals: Arrival[]; redrawGate: RedrawGate } }

/**
 * An init script, before delayInbound: once armed for a pane, that pane's output is held until the program's redraw has
 * reached the page, then what came up to its erased screen is handed on, and the rest `gap` ms later, so the parts reach
 * the terminal with that gap whatever the runner's load did to them on the way. Each held message goes back to its own
 * socket, in order.
 *
 * herdr draws the program as frames of its own, each a synchronized update that ends with ?2026l and may span messages,
 * so the output is read per socket and stream as whole frames, by the text they show: the erased screen is a frame that
 * reaches the program's last row and shows nothing but "status"; the redraw is a later frame on that stream that shows
 * the program's last row (`lastRow`, compared without spaces, as herdr moves over blank cells). `erased` and `redrawn`
 * say which the gate has seen, `held` how many messages it holds. The page's attach offers no zstd, so the frames come
 * as text. A held message is stopped before any listener sees it and dispatched again when handed on.
 */
function gateRedraw([gap, rows]: [number, number]): void {
  interface Held { socket: WebSocket; data: string }
  interface Stream { text: string; erased: boolean }
  let target: { pane: string; lastRow: string } | null = null;
  let releasing = false;
  let now: Held[] = [];
  let later: Held[] = [];
  let streams = new Map<string, Stream>();
  const sockets = new WeakMap<WebSocket, number>();
  const handedOn = new WeakSet<Event>();
  const shown = (frame: string): string => frame
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[ -/]*[0-~]/g, "")
    .replace(/\s+/g, "");
  const gate: RedrawGate = window.redrawGate = {
    arm: (pane, lastRow) => { target = { pane, lastRow: lastRow.replace(/\s+/g, "") }; },
    erased: false, redrawn: false, held: 0,
  };
  const handOn = (held: Held): void => {
    const copy = new MessageEvent("message", { data: held.data });
    handedOn.add(copy);
    held.socket.dispatchEvent(copy);
  };
  const release = (): void => {
    releasing = true;
    for (const held of now) handOn(held);
    setTimeout(() => {
      for (const held of later) handOn(held);
      target = null;
      releasing = false;
      now = [];
      later = [];
      streams = new Map();
    }, gap);
  };
  /** whether the message is the target pane's output, which is held */
  const hold = (socket: WebSocket, data: string): boolean => {
    if (!target) return false;
    const message = JSON.parse(data) as { pane_id?: string; data?: string; flow?: { stream_id?: string } };
    if (message.pane_id !== target.pane) return false;
    gate.held++;
    const afterErase = gate.erased;
    (afterErase || releasing ? later : now).push({ socket, data });
    if (releasing) return true;
    const key = `${sockets.get(socket)} ${message.flow?.stream_id ?? ""}`;
    const stream = streams.get(key) ?? { text: "", erased: false };
    streams.set(key, stream);
    stream.text += message.data ?? "";
    let end: number;
    while ((end = stream.text.indexOf("\x1b[?2026l")) >= 0) {
      const frame = stream.text.slice(0, end);
      stream.text = stream.text.slice(end + "\x1b[?2026l".length);
      if (!stream.erased && shown(frame) === "status" && frame.includes(`\x1b[${rows};`)) stream.erased = gate.erased = true;
      else if (stream.erased && shown(frame).includes(target.lastRow)) { gate.redrawn = true; release(); return true; }
    }
    return true;
  };
  const Base = window.WebSocket;
  let opened = 0;
  window.WebSocket = class extends Base {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      sockets.set(this, opened++);
      // registered before any other listener (and the onmessage handler), on the socket itself, not through a subclass
      EventTarget.prototype.addEventListener.call(this, "message", (event: Event) => {
        const data = (event as MessageEvent).data;
        if (handedOn.has(event) || typeof data !== "string" || !data.startsWith('{"type":"pty-data"')) return;
        if (hold(this, data)) event.stopImmediatePropagation();
      });
    }
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      if (typeof data === "string" && data.startsWith("{") && data.includes('"compress"')) {
        const message = JSON.parse(data) as { type?: string; compress?: string };
        if (message.type === "attach") { delete message.compress; data = JSON.stringify(message); }
      }
      super.send(data);
    }
  };
}

/**
 * An init script, after delayInbound: when each pane output message reaches the page's handlers (its size and whether it
 * came compressed), for a failure to say whether the program's output paused longer than the redraw hold (#5454).
 */
function recordPtyArrivals(): void {
  const arrivals: Arrival[] = window.ptyArrivals = [];
  const Base = window.WebSocket;
  window.WebSocket = class extends Base {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      this.addEventListener("message", (event) => {
        const data = (event as MessageEvent).data;
        if (typeof data === "string" && data.startsWith('{"type":"pty-data"')) arrivals.push({ t: performance.now(), size: data.length, zstd: data.includes('"zstd":') });
      });
    }
  };
}

/** An init script: the sizes the page's sockets send for a pane (an attach's or a resize's), in order. */
function recordSentSizes(): void {
  const sizes: [number, number][] = window.sentSizes = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (this: WebSocket, data: Parameters<WebSocket["send"]>[0]) {
    if (typeof data === "string" && /"type":"(attach|resize)"/.test(data)) {
      const { cols, rows } = JSON.parse(data) as { cols: number; rows: number };
      sizes.push([cols, rows]);
    }
    send.call(this, data);
  };
}

/** Records, at the start of every animation frame, how many of the pane's rows show text, and its first row. */
function startRecording(rowSelector: string): void {
  const state = window.redrawFrames = { frames: [] as Frame[], recording: true };
  const frame = (): void => {
    if (!state.recording) return;
    const rows = [...document.querySelectorAll(rowSelector)].map((row) => row.textContent ?? "").filter((text) => /\S/.test(text));
    state.frames.push({ t: performance.now(), filled: rows.length, first: rows[0]?.trim() ?? "" });
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

const rowsInclude = (page: Page, rows: string, text: string) => page.waitForFunction(
  ([rows, text]) => document.querySelector(rows)?.textContent?.includes(text) ?? false, [rows, text] as const, { timeout: 30_000 },
).catch(async (error: unknown) => {
  const now = await page.evaluate((rows) => document.querySelector(rows)?.textContent?.replace(/\s+/g, " ") ?? "(no rows)", rows);
  throw new Error(`the rows never showed ${JSON.stringify(text)}; they show ${JSON.stringify(now.slice(-300))}`, { cause: error });
});

/** waits for the gate to have seen `what`; a failure says what it never saw and how many messages it held */
const gateSaw = (page: Page, what: "erased" | "redrawn", told: string) => page.waitForFunction(
  (what) => window.redrawGate[what], what, { timeout: 30_000 },
).catch(async (error: unknown) => {
  const held = await page.evaluate(() => window.redrawGate.held);
  throw new Error(`the gate never saw ${told} (${held} messages held)`, { cause: error });
});

/** the program's screen once it has not changed for half a second: which redraw it shows (0 before any) */
async function settledRedraw(page: Page, rows: string): Promise<number> {
  await rowsInclude(page, rows, ` row ${ROWS - 1}`);
  const label = await page.evaluate((rows) => new Promise<string>((done) => {
    const read = () => document.querySelector(rows)?.textContent?.match(/(start|redraw-\d+) row 0/)?.[1] ?? "";
    let last = read();
    let since = performance.now();
    const frame = (): void => {
      const now = read();
      if (now !== last) { last = now; since = performance.now(); }
      if (last && performance.now() - since >= 500) done(last);
      else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }), rows);
  return label === "start" ? 0 : Number(label.slice("redraw-".length));
}

await withLiveBrowser({ tempPrefix: "ovis-resize-redraw-" }, async ({ root, origin, createWorkspace, openPage, evidence }) => {
  writeFileSync(join(root, "agy-like.py"), PROGRAM);
  const ws = await createWorkspace({ cwd: root, label: "ovis-test-resize-redraw" });
  const pane = ws.root_pane.pane_id;
  const url = `${origin}/?pane=${encodeURIComponent(pane)}`;
  const rows = shownRows();
  await openPage({
    viewport: { width: 1280, height: 900 },
    settings: { language: "en" },
    url,
    beforeGoto: async (_page, context) => {
      await context.addInitScript(gateRedraw, [GAP_MS, ROWS] as [number, number]);
      await context.addInitScript(delayInbound, DELAY_MS);
      await context.addInitScript(recordSentSizes);
      await context.addInitScript(recordPtyArrivals);
    },
  }, async ({ page: desktop }) => {
    await desktop.locator(rows).first().waitFor({ timeout: 30_000 });
    // the program starts once the pty has the desktop's size: herdr's own repaint of the old screen then comes
    // before the program's erase on the resize below, as on a slow runner (it once opened the hold and spent it)
    const sent = await desktop.waitForFunction(() => window.sentSizes.at(-1) ?? null, null, { timeout: 30_000 });
    const [cols, height] = await sent.jsonValue() as [number, number];
    await herdrRpc("pane.send_text", { pane_id: pane, text: `until [ "$(stty size)" = "${height} ${cols}" ]; do sleep 0.05; done; python3 -u agy-like.py\r` });
    const first = await settledRedraw(desktop, rows);

    // the phone opens the pane: the pty takes its size, and the program redraws for it
    await openPage({ phone: true, settings: { language: "en" }, url }, async ({ page: phone }) => {
      await rowsInclude(desktop, rows, `redraw-${first + 1} row ${ROWS - 1}`);
      const before = await settledRedraw(desktop, rows);
      if (evidence) await desktop.screenshot({ path: join(evidence, "resize-redraw-desktop-before.png") });

      // back on the desktop: its window takes the focus, it sends its size, the program redraws in parts
      await desktop.evaluate(startRecording, shownRow());
      writeFileSync(join(root, "armed"), "");
      await desktop.evaluate(([pane, row]) => window.redrawGate.arm(pane, row), [pane, `redraw-${before + 1} row ${ROWS - 1}`] as const);
      await desktop.bringToFront();
      await desktop.evaluate(() => window.dispatchEvent(new Event("focus")));
      await gateSaw(desktop, "erased", `the program's erased screen in pane ${pane}'s output`);
      // the erase is on the page: the program writes the rest now, once (it decided before the erase; a later resize
      // redraws ungated). The gate's reader is open while the program runs, so the write cannot wait: no reader is an error.
      rmSync(join(root, "armed"));
      const gateFd = openSync(join(root, "redraw-gate"), constants.O_WRONLY | constants.O_NONBLOCK);
      try { writeSync(gateFd, "go"); } finally { closeSync(gateFd); }
      await gateSaw(desktop, "redrawn", `the redraw's last row (redraw-${before + 1} row ${ROWS - 1}) after the erased screen`);
      await rowsInclude(desktop, rows, `redraw-${before + 1} row ${ROWS - 1}`);
      await desktop.evaluate(() => new Promise<void>((done) => { let left = 10; const next = () => (--left <= 0 ? done() : requestAnimationFrame(next)); requestAnimationFrame(next); }));
      const frames = await desktop.evaluate(() => { window.redrawFrames.recording = false; return window.redrawFrames.frames; });
      if (evidence) {
        writeFileSync(join(evidence, "resize-redraw-frames.json"), JSON.stringify(frames, null, 1));
        await desktop.screenshot({ path: join(evidence, "resize-redraw-desktop-after.png") });
        await phone.screenshot({ path: join(evidence, "resize-redraw-phone.png") });
      }
      const partial = frames.filter((frame) => frame.filled < ROWS);
      assert.ok(frames.length >= 10, `frames were recorded (${frames.length})`);
      assert.ok(frames.some((frame) => frame.first.startsWith(`redraw-${before + 1}`)), "the redraw was drawn");
      const start = frames[0]!.t;
      const arrivals = partial.length === 0 ? [] : (await desktop.evaluate(() => window.ptyArrivals))
        .filter((arrival) => arrival.t >= start - 100 && arrival.t <= partial.at(-1)!.t + 300)
        .map((arrival) => `${Math.round(arrival.t - start)}ms ${arrival.size}${arrival.zstd ? " zstd" : ""}`);
      assert.deepEqual(partial.map((frame) => `${Math.round(frame.t - start)}ms: ${frame.filled} rows, ${JSON.stringify(frame.first)}`), [],
        `the desktop showed the program's erased screen in ${partial.length} of ${frames.length} frames at an ${DELAY_MS} ms delay and a ${GAP_MS} ms gap; pane output reached the page at ${JSON.stringify(arrivals)}`);
      console.log(`ok ${frames.length} frames, every one with the program's ${ROWS} rows`);
    });
  });
  console.log(`PASS a redraw after a resize this viewer sent is drawn whole, never the screen the program erased first (${DELAY_MS} ms delay, ${GAP_MS} ms gap)`);
});
