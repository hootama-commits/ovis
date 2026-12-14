import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * stop-ovis-core.ps1 as the uninstaller runs it, on Windows, against a stand-in core on the app's recorded pipe: a
 * process listening there with an environment the test chooses, answering hc's hello and server.stop on the connection
 * it was checked on, and logging each method it is asked.
 */
const SCRIPT = join(import.meta.dir, "stop-ovis-core.ps1");
const POWERSHELL = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** a session name of the test's own, so no real core's pipe is ever named */
const session = `t${process.pid}`;
const pipe = `\\\\.\\pipe\\herdr-core-${(process.env["USERNAME"] ?? "").replace(/[^A-Za-z0-9]/g, "")}-${session}.sock`;

function install(record = true): { data: string; config: string; asked: string } {
  const root = mkdtempSync(join(tmpdir(), "ovis-uninstall-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const config = join(root, "config");
  for (const folder of [data, config]) mkdirSync(folder, { recursive: true });
  if (record) writeFileSync(join(data, "hc-session"), `${session}\n${pipe}\n`);
  return { data, config, asked: join(root, "asked.txt") };
}

/** hc's side of a connection: the hello answered in one plain line, then framed JSON-RPC; each method is logged */
const CORE = `
const [pipe, asked, mode] = process.argv.slice(1);
const fs = require("fs");
const frame = (body) => { const data = Buffer.from(JSON.stringify(body)); const head = Buffer.alloc(9); head.writeUInt32LE(0, 0); head[4] = 0; head.writeUInt32LE(data.length, 5); return Buffer.concat([head, data]); };
require("net").createServer((socket) => {
  let buffer = Buffer.alloc(0), framed = false;
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!framed) {
      const end = buffer.indexOf(10);
      if (end === -1) return;
      framed = true;
      buffer = buffer.subarray(end + 1);
      const hello = JSON.stringify({ jsonrpc: "2.0", id: mode === "wrong-id" ? 5 : 0, result: { generation: 1, framed: true, version: "0.1.23", core: { id: "c", name: "c" }, methods: ["server.stop"], features: [] } }) + "\\n";
      // a core that answers a byte at a time, each well within any one read's limit, the whole far past it
      if (mode === "dribble") { let at = 0; const timer = setInterval(() => { if (at >= hello.length || socket.destroyed) { clearInterval(timer); return; } socket.write(hello[at++]); }, 1000); return; }
      socket.write(hello);
    }
    while (buffer.length >= 9 && buffer.length >= 9 + buffer.readUInt32LE(5)) {
      const message = JSON.parse(buffer.subarray(9, 9 + buffer.readUInt32LE(5)).toString());
      buffer = buffer.subarray(9 + buffer.readUInt32LE(5));
      fs.appendFileSync(asked, message.method + "\\n");
      socket.write(frame({ jsonrpc: "2.0", id: message.id, result: { stopped: true } }));
    }
  });
  socket.on("error", () => {});
}).listen(pipe, () => console.log("up"));
`;

/** a stand-in core on the app's pipe with `env` of its own, until the test ends */
async function serving(asked: string, env: Record<string, string>, mode = "plain"): Promise<void> {
  const server = Bun.spawn([process.execPath, "-e", CORE, pipe, asked, mode], {
    env: { SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows", USERNAME: process.env["USERNAME"] ?? "", USERPROFILE: process.env["USERPROFILE"] ?? "", ...env },
    stdin: "ignore", stdout: "pipe", stderr: "inherit",
  });
  cleanup.push(async () => { server.kill(); await server.exited; });
  expect(new TextDecoder().decode((await server.stdout.getReader().read()).value)).toBe("up\n");
}

async function uninstall({ data, config }: ReturnType<typeof install>): Promise<{ exit: number; out: string }> {
  const run = Bun.spawn([POWERSHELL, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-Data", data], {
    env: { ...process.env, XDG_CONFIG_HOME: config }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000,
  });
  const [out, err, exit] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { exit, out: out + err };
}

const askedOf = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").trim().split(/\r?\n/) : []);

describe.skipIf(process.platform !== "win32")("removing the app on Windows, against a server on its recorded pipe", () => {
  it("asks nothing of the server on the app's pipe when it serves another session by its own settings", async () => {
    const place = install();
    await serving(place.asked, { HC_SESSION: "work", HC_SOCKET: pipe });

    const removed = await uninstall(place);

    expect({ exit: removed.exit, asked: askedOf(place.asked) }).toEqual({ exit: 0, asked: [] });
    expect(removed.out).toContain("does not serve session");
  }, 90_000);

  it("stops the server that serves the app's session on that pipe by its own settings, over the connection it checked", async () => {
    const place = install();
    await serving(place.asked, { HC_SESSION: session, HC_SOCKET: pipe });

    const removed = await uninstall(place);

    expect({ exit: removed.exit, asked: askedOf(place.asked) }).toEqual({ exit: 0, asked: ["server.stop"] });
    expect(removed.out).toContain("is stopped");
  }, 90_000);

  it("asks for no stop when the core's hello does not answer the hello it was sent", async () => {
    const place = install();
    await serving(place.asked, { HC_SESSION: session, HC_SOCKET: pipe }, "wrong-id");

    const removed = await uninstall(place);

    expect({ exit: removed.exit, asked: askedOf(place.asked) }).toEqual({ exit: 0, asked: [] });
  }, 90_000);

  it("gives up on a core whose hello never completes in time, asking it nothing", async () => {
    const place = install();
    await serving(place.asked, { HC_SESSION: session, HC_SOCKET: pipe }, "dribble");

    const removed = await uninstall(place);

    expect({ exit: removed.exit, asked: askedOf(place.asked) }).toEqual({ exit: 0, asked: [] });
  }, 90_000);

  it("asks nothing of the server on the app's own pipe when the install records no session, and ends cleanly", async () => {
    const place = install(false);
    await serving(place.asked, { HC_SESSION: session, HC_SOCKET: pipe });

    const removed = await uninstall(place);

    expect({ exit: removed.exit, asked: askedOf(place.asked) }).toEqual({ exit: 0, asked: [] });
  }, 90_000);
});
