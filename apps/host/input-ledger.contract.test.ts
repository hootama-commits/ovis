import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";
import { herdrRpc } from "./herdr/client.ts";
import type { ServerMessage } from "../../packages/protocol/protocol.ts";

type Output = Extract<ServerMessage, { type: "pty-data" }>;

const root = mkdtempSync(join(tmpdir(), "ovis-input-ledger-"));
const server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state") });
const base = `http://127.0.0.1:${server.port}`;
const sockets: Viewer[] = [];
let workspace: string | undefined;

// raw mode, so each key is read alone and answered once: output comes only from a write
const ECHO = `process.stdin.setRawMode(true); process.stdin.resume(); process.stdout.write("ready>");
process.stdin.on("data", (chunk) => process.stdout.write("<" + chunk.toString("utf8") + ">"));`;

class Viewer {
  readonly frames: Output[] = [];
  readonly seen: ServerMessage[] = [];
  private readonly waiters = new Set<() => void>();
  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      this.seen.push(message);
      if (message.type === "pty-data") this.frames.push(message);
      for (const waiter of this.waiters) waiter();
    });
  }
  static async attach(pane: string): Promise<Viewer> {
    const viewer = new Viewer(new WebSocket(`ws://127.0.0.1:${server.port}/ws`));
    sockets.push(viewer);
    await new Promise<void>((resolve) => viewer.ws.addEventListener("open", () => resolve(), { once: true }));
    viewer.ws.send(JSON.stringify({ type: "attach", pane_id: pane, cols: 80, rows: 24 }));
    await viewer.until(() => viewer.seen.some((message) => message.type === "input-ready" && message.ready !== false), "input-ready");
    return viewer;
  }
  until(check: () => boolean, label: string, ms = 15_000): Promise<void> {
    if (check()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = () => { if (!check()) return; clearTimeout(timer); this.waiters.delete(waiter); resolve(); };
      const timer = setTimeout(() => { this.waiters.delete(waiter); reject(new Error(`timed out waiting for ${label}`)); }, ms);
      this.waiters.add(waiter);
    });
  }
  /** The frames from `mark` through the one that completes `<key>`, the echo of one write. */
  async echoed(mark: number, key: string): Promise<Output[]> {
    const end = () => {
      let text = "";
      for (let i = mark; i < this.frames.length; i++) {
        text += this.frames[i]!.data;
        if (text.includes(`<${key}>`)) return i + 1;
      }
      return -1;
    };
    await this.until(() => end() !== -1, `the echo of ${key}`);
    return this.frames.slice(mark, end());
  }
  type(pane: string, text: string): void {
    this.ws.send(JSON.stringify({ type: "input", pane_id: pane, text }));
  }
  close(): void { this.ws.close(); }
}

/** Whether a frame in `frames` says, as known, that someone else wrote: `foreign: true` with no `unknown`. */
const knownForeign = (frames: Output[]) => frames.some((frame) => frame.writes?.foreign === true && frame.writes.unknown !== true);
/**
 * A viewer's own key, as its stamps tell it: no frame says anyone else wrote, and the echo is unknown (no stamp says
 * only this viewer wrote).
 */
const ownEcho = (frames: Output[]) => ({ echo: frames.at(-1)?.writes, knownForeign: knownForeign(frames) });
const OWN = { echo: { through: expect.any(Number), foreign: true as const, unknown: true as const }, knownForeign: false };

let pane: string;

beforeAll(async () => {
  writeFileSync(join(root, "echo.js"), ECHO);
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>(
    "workspace.create", { label: "ovis-test-input-ledger", cwd: root, focus: false },
  );
  workspace = created.workspace.workspace_id;
  pane = created.root_pane.pane_id;
  // set up before any viewer, around the ledger, as a script at the PC would
  await herdrRpc("pane.send_text", { pane_id: pane, text: `exec '${process.execPath}' '${join(root, "echo.js")}'\n` });
}, 30_000);

afterAll(async () => {
  for (const socket of sockets) socket.close();
  await server.stop();
  if (workspace) await herdrRpc("workspace.close", { workspace_id: workspace }).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

it("stamps each viewer's output with whether anyone else's write went in before it, and its replay as unknown", async () => {
  const c = await Viewer.attach(pane);
  await c.until(() => c.frames.map((frame) => frame.data).join("").includes("ready>"), "the echo program");
  expect(c.seen.find((message) => message.type === "features")).toMatchObject({ features: expect.arrayContaining(["input-ledger"]) });
  // the first viewer's own first paint: the terminal's history, typed before any ledger here saw it (finding 3)
  expect(c.frames[0]?.writes).toEqual({ through: expect.any(Number), foreign: true, unknown: true });
  const d = await Viewer.attach(pane);
  // the retained screen holds the setup line no ledger here saw being typed: unknown, never foreign: false
  const joined = d.frames.find((frame) => frame.replay === true);
  expect(joined?.writes).toEqual({ through: expect.any(Number), foreign: true, unknown: true });

  // C's own key: never known foreign to C, known foreign to D
  let [cMark, dMark] = [c.frames.length, d.frames.length];
  c.type(pane, "a");
  expect(ownEcho(await c.echoed(cMark, "a"))).toEqual(OWN);
  expect(knownForeign(await d.echoed(dMark, "a"))).toBe(true);

  // D's key: known foreign to C, and D's own range has moved past C's key
  [cMark, dMark] = [c.frames.length, d.frames.length];
  d.type(pane, "b");
  expect(knownForeign(await c.echoed(cMark, "b"))).toBe(true);
  expect(ownEcho(await d.echoed(dMark, "b"))).toEqual(OWN);

  // a write through the HTTP pane route is no viewer's typing: known foreign to both, so the route recorded it
  [cMark, dMark] = [c.frames.length, d.frames.length];
  const posted = await fetch(`${base}/api/pane/input`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ pane_id: pane, text: "h" }) });
  expect(posted.status).toBe(200);
  expect(knownForeign(await c.echoed(cMark, "h"))).toBe(true);
  expect(knownForeign(await d.echoed(dMark, "h"))).toBe(true);

  // once C has seen past those writes, its own key reads as its own again
  cMark = c.frames.length;
  c.type(pane, "z");
  const own = await c.echoed(cMark, "z");
  expect(ownEcho(own)).toEqual(OWN);
  expect(Math.min(...own.map((frame) => frame.writes!.through))).toBeGreaterThan(joined!.writes!.through);

  // a viewer joining now replays a screen others wrote into
  const e = await Viewer.attach(pane);
  expect(e.frames.find((frame) => frame.replay === true)?.writes).toEqual({ through: expect.any(Number), foreign: true, unknown: true });
}, 60_000);
