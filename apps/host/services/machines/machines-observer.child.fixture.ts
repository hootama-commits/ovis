/**
 * A server with one added PC whose status socket sends the frames in `OVIS_FIXTURE_FRAMES` (a JSON list of raw text
 * frames), then one well-formed pane-status for fixture:p1. Once this server has handled that last frame it prints
 * what it knows of the PC as JSON and exits 0. Bun ends the whole process when a WebSocket client's handler throws,
 * so a frame this server cannot take shows as a non-zero exit (machines-observer.test.ts). `OVIS_FIXTURE_SESSION`, when
 * set, is the PC's first answer to /api/session instead; a connection refused for it prints `refused` and exits 0.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { CompletionTracker } from "../../panes/completion.ts";
import { jsonResponse } from "../../platform/http.ts";
import type { PushService } from "../notify/push-payload.ts";
import { MachineManager } from "./machines.ts";

const frames = JSON.parse(process.env["OVIS_FIXTURE_FRAMES"] ?? "[]") as string[];
const pane = (pane_id: string, finish_id: number): HerdrPane => ({ pane_id, agent: "codex", agent_status: "working", focused: false, revision: 1,
  tab_id: "fixture:t1", terminal_id: `${pane_id}:terminal`, workspace_id: "fixture", finish_id });
const snapshot: SessionSnapshot = { protocol: 22, version: "fixture", workspaces: [], tabs: [], layouts: [], agents: [], finish_epoch: "fixture-run",
  panes: [pane("fixture:p1", 1), pane("fixture:p2", 7)] };

let reads = 0;
const bridge = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch(request, server) {
    if (new URL(request.url).pathname === "/ws") return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
    // the first read answers and later ones never do: what this server knows of the PC after it comes from the frames alone
    if (reads++ === 0) return process.env["OVIS_FIXTURE_SESSION"] ? new Response(process.env["OVIS_FIXTURE_SESSION"], { headers: { "content-type": "application/json" } }) : jsonResponse({ snapshot });
    return new Promise<Response>(() => {});
  },
  websocket: {
    message(socket, data) {
      if ((JSON.parse(String(data)) as { mode?: unknown }).mode !== "observe") return;
      for (const frame of frames) socket.send(frame);
      socket.send(JSON.stringify({ type: "pane-status", pane_id: "fixture:p1", agent_status: "blocked", finish_id: 2, finish_epoch: "fixture-run" }));
    },
  },
});

type Runtime = { machine: Machine; endpoint?: { url: string; token: string }; ssh?: { close(): void } };
const root = mkdtempSync(join(tmpdir(), "ovis-observer-frames-"));
const push = { seed() {}, async onStatus() {}, async onEnded() {}, async onTerminalsLost() {} } as unknown as PushService;
const manager = new MachineManager(join(root, "state"), push, new CompletionTracker(null), async () => snapshot);
const drive = manager as unknown as { machines: Map<string, Runtime>; runtime(machine: Machine): Runtime; observe(runtime: Runtime): Promise<void> };
const runtime = drive.runtime({ id: "remote", name: "Fixture PC", kind: "ssh", enabled: true, state: "connecting", error: null, snapshot: null });
runtime.endpoint = { url: `http://127.0.0.1:${bridge.port}`, token: "fixture-token" };
runtime.ssh = { close() {} };
drive.machines.set(runtime.machine.id, runtime);

const last = Promise.withResolvers<void>();
manager.subscribe((event) => {
  if (event.type === "machine-message" && event.machine_id === "remote" && event.message.type === "pane-status"
    && event.message.pane_id === "fixture:p1" && event.message.agent_status === "blocked") last.resolve();
});
const refused = await drive.observe(runtime).then(() => null, (error: unknown) => String(error));
if (refused === null) await last.promise;
console.log(JSON.stringify({ state: runtime.machine.state, snapshot: runtime.machine.snapshot, ...(refused === null ? {} : { refused }) }));
await manager.stop();
await bridge.stop(true);
rmSync(root, { recursive: true, force: true });
process.exit(0);
