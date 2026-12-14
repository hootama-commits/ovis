import { expect, it } from "bun:test";
import { join } from "node:path";
import type { HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";

type Seen = { state: string; snapshot: SessionSnapshot | null; refused?: string };

/** What machines-observer.child.fixture.ts's server knows of its added PC after `frames` and one good status frame. */
async function afterFrames(frames: string[], session?: string): Promise<{ exit: number; seen: Seen | null; stderr: string }> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "machines-observer.child.fixture.ts")], {
    env: { ...process.env, OVIS_FIXTURE_FRAMES: JSON.stringify(frames), ...(session === undefined ? {} : { OVIS_FIXTURE_SESSION: session }) }, stdout: "pipe", stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill(), 20_000);
  try {
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const line = stdout.trim().split("\n").at(-1);
    return { exit, seen: exit === 0 && line ? JSON.parse(line) as Seen : null, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

const paneOf = (seen: Seen | null, id: string): HerdrPane | undefined => seen?.snapshot?.panes.find((pane) => pane.pane_id === id);

it("keeps running and keeps the PC when its status socket sends a frame of no known shape", async () => {
  const { exit, seen, stderr } = await afterFrames([
    "null", "[]", "\"x\"", "1", "{}",
    "{\"type\":\"snapshot\"}", "{\"type\":\"snapshot\",\"snapshot\":null}", "{\"type\":\"snapshot\",\"snapshot\":{}}",
    "{\"type\":\"snapshot\",\"snapshot\":{\"panes\":[null],\"agents\":[]}}", "{\"type\":\"snapshot\",\"snapshot\":{\"panes\":[],\"agents\":{}}}",
    "{\"type\":\"snapshot\",\"snapshot\":{\"panes\":[{\"pane_id\":\"x\",\"agent\":7}],\"agents\":[]}}",
    "{\"type\":\"snapshot\",\"snapshot\":{\"panes\":[],\"agents\":[{\"pane_id\":\"x\",\"tokens\":\"off\"}]}}",
    "{\"type\":\"pane-status\",\"pane_id\":7,\"agent_status\":\"done\"}", "{\"type\":\"pane-exited\"}",
  ]);
  expect({ exit, stderr: exit === 0 ? "" : stderr }).toEqual({ exit: 0, stderr: "" });
  expect(seen?.state).toBe("connected");
  expect(seen?.snapshot?.panes.map((pane) => pane.pane_id)).toEqual(["fixture:p1", "fixture:p2"]);
  expect(paneOf(seen, "fixture:p1")).toMatchObject({ agent_status: "blocked", finish_id: 2 });
}, 20_000);

it("refuses a PC whose session read it cannot use, and keeps none of it", async () => {
  const { exit, seen } = await afterFrames([], JSON.stringify({ snapshot: { panes: [{ pane_id: "x", agent: 7 }], agents: [] } }));
  expect(exit).toBe(0);
  expect(seen?.refused).toContain("This PC sent a session this server cannot read");
  expect(seen?.snapshot).toBeNull();
}, 20_000);

it("keeps the finishes it holds when a status frame names no pane", async () => {
  const { exit, seen } = await afterFrames(["{\"type\":\"pane-status\"}"]);
  expect(exit).toBe(0);
  expect(seen?.snapshot?.finish_epoch).toBe("fixture-run");
  expect(paneOf(seen, "fixture:p2")?.finish_id).toBe(7);
}, 20_000);
