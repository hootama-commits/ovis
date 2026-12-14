/**
 * The protected channel's key of a PC's own Ovis, the server that registers itself as a bridge (index.ts createServer,
 * registerBridge): a key of this process's alone, as an SSH bridge's is (remote-entry.ts). Never the relay identity's,
 * so starting a server makes no relay identity, and a reset of that identity leaves no key of it behind in the channel.
 */
import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRelayIdentity, relayIdentityPath } from "./relay/identity.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/**
 * A server that registers as a bridge, started in a process of its own so the home it reads (os.homedir, read once) is
 * the test's: the channel key its registration names, read there while it runs (its stop withdraws the registration).
 */
async function registeredKey(stateDir: string, home: string): Promise<string> {
  const script = `const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
const { descriptorPath } = await import(${JSON.stringify(join(import.meta.dir, "services/machines/bridge.ts"))});
const server = createServer({ port: 0, stateDir: process.argv[1], hostname: "127.0.0.1", tailscaleOwner: null, machines: false, registerBridge: true });
const registered = JSON.parse(await Bun.file(descriptorPath()).text());
console.log("KEY " + (registered.bridge_key ?? "none"));
await server.stop();
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script, stateDir], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  const key = out.trim().split("\n").find((line) => line.startsWith("KEY "))?.slice(4);
  expect(key).toMatch(/^[A-Za-z0-9+/]+=*$/);
  return key!;
}

function homes(): { root: string; state: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "ovis-bridge-key-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const [state, home] = [join(root, "state"), join(root, "home")];
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  return { root, state, home };
}

it.skipIf(process.platform === "win32")("makes no relay identity when it starts with none, and still names a channel key", async () => {
  const { state, home } = homes();
  await registeredKey(state, home);
  expect(existsSync(relayIdentityPath(state))).toBe(false);
}, 90_000);

it.skipIf(process.platform === "win32")("names a key of its own, never the relay identity's, and a new one each start", async () => {
  const { state, home } = homes();
  const identity = loadRelayIdentity(state);
  const first = await registeredKey(state, home);
  const second = await registeredKey(state, home);
  expect(first).not.toBe(identity.public_key);
  expect(second).not.toBe(first);
}, 90_000);
