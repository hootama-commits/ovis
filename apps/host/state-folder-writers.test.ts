/**
 * The state folder's check (apps/host/platform/state-folder.ts) in the writers that do not start through serve():
 * createServer as the SSH bridge (remote-entry.ts) and a machine's bridge (machine-entry.ts) call it, the sibling
 * folder it merges from, and the folders a machine's bridge is given under this server's own. Each refuses before it
 * writes anything in a folder that is a link, another account's, or one another Ovis serving herdr-core holds.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "./index.ts";
import { startMachineBridge } from "./herdr-core/machine-bridge.ts";
import { holdFolderForLife } from "./platform/owner-guard.ts";
import { loadRelayIdentity } from "./relay/identity.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-state-writers-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** another Ovis serving herdr-core from `dir`: its hold, taken here (a second open of the folder is held apart) */
function heldByCore(dir: string): void {
  const release = holdFolderForLife(dir);
  cleanup.push(release);
}

/** createServer as a bridge calls it; a server it started anyway is stopped, and the refusal returned */
async function bridgeServer(stateDir: string, options: Parameters<typeof createServer>[0] = {}): Promise<unknown> {
  try {
    const server = createServer({ port: 0, stateDir, hostname: "127.0.0.1", tailscaleOwner: null, machines: false, bridgeOnly: true, ...options });
    await server.stop();
    return null;
  } catch (error) { return error; }
}

const posixOnly = process.platform === "win32";

it.skipIf(posixOnly)("createServer refuses a state folder another Ovis serving herdr-core holds, writing nothing there", async () => {
  const state = join(folder(), "state");
  mkdirSync(state, { mode: 0o700 });
  heldByCore(state);
  const refused = await bridgeServer(state);
  expect({ refused: String(refused), entries: readdirSync(state) }).toEqual({ refused: expect.stringContaining("Another Ovis owns this state directory") as unknown as string, entries: [] });
});

it.skipIf(posixOnly)("createServer refuses a state folder another account owns, writing nothing there", async () => {
  const state = join(folder(), "state");
  mkdirSync(state, { mode: 0o700 });
  const uid = process.geteuid!();
  // the folder is this test's: the server is told it runs as another account
  const other = spyOn(process, "geteuid").mockReturnValue(uid + 1);
  cleanup.push(() => other.mockRestore());
  const refused = await bridgeServer(state);
  other.mockRestore();
  expect({ refused: String(refused), entries: readdirSync(state) }).toEqual({ refused: expect.stringContaining("not owned by this user") as unknown as string, entries: [] });
});

it.skipIf(posixOnly)("createServer neither merges from nor writes to a sibling folder another Ovis serving herdr-core holds", async () => {
  const root = folder();
  const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
  for (const dir of [active, sibling]) mkdirSync(dir, { mode: 0o700 });
  const created = "2026-10-25T05:20:00.000Z";
  const devices = JSON.stringify({ gate_closed_at: created, devices: [{ id: "0123456789abcdef", label: "Phone", role: "drive", token_hash: "0".repeat(64), created_at: created, last_seen_at: null }] });
  writeFileSync(join(sibling, "devices.json"), devices, { mode: 0o600 });
  // a retired account file the migration of a folder deletes
  writeFileSync(join(sibling, "account-log.json"), "{}", { mode: 0o600 });
  heldByCore(sibling);
  const refused = await bridgeServer(active, { siblingStateDir: sibling, bridgeOnly: false });
  const merged = join(active, "devices.json");
  expect({ refused, merged: existsSync(merged) ? readFileSync(merged, "utf8").includes("0123456789abcdef") : false, sibling: readdirSync(sibling).sort() })
    .toEqual({ refused: null, merged: false, sibling: ["account-log.json", "devices.json"] });
});

it.skipIf(posixOnly)("a machine's bridge makes nothing through a link in the folders it is given under the server's own", async () => {
  const dir = folder();
  const state = join(dir, "state");
  const target = join(dir, "target");
  for (const made of [state, target]) mkdirSync(made, { mode: 0o700 });
  symlinkSync(target, join(state, "hc-machines"));
  const started = startMachineBridge({ id: "m1", name: "m1" }, state);
  await expect(started).rejects.toThrow("the state directory is a link");
  expect(readdirSync(target)).toEqual([]);
}, 60_000);

it.skipIf(posixOnly)("keeps paired devices out, and says why, while the install's other folder that may hold their removal is held by another Ovis", async () => {
  const root = folder();
  const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
  for (const dir of [active, sibling]) mkdirSync(dir, { mode: 0o700 });
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const row = { id: "1".repeat(16), role: "drive", label: "Phone", token_hash: "c".repeat(64), relay_public_key: key, created_at: past, last_seen_at: null };
  writeFileSync(join(active, "devices.json"), JSON.stringify({ gate_closed_at: past, devices: [row] }), { mode: 0o600 });
  // the other folder removed that phone on this PC: a removal only it holds
  writeFileSync(join(sibling, "account-tombstones.json"), JSON.stringify({ v: 1, tombstones: [{ key, account: "", removed_at: past, record_id: "local" }] }), { mode: 0o600 });
  heldByCore(sibling);
  const server = createServer({ port: 0, stateDir: active, siblingStateDir: sibling, hostname: "127.0.0.1", tailscaleOwner: null, machines: false, accountOpensAll: true });
  cleanup.push(() => server.stop());
  const devices = server.context.services.devices;
  expect({ row: devices.sessionRow(row.id), why: devices.accountError ?? "" }).toEqual({ row: null, why: expect.stringContaining("other state folder") as unknown as string });
});

it.skipIf(posixOnly)("a machine's bridge makes nothing in its folder while another Ovis serving herdr-core holds that folder", async () => {
  const state = join(folder(), "state");
  const own = join(state, "hc-machines", "m1");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  heldByCore(own);
  await expect(startMachineBridge({ id: "m1", name: "m1" }, state)).rejects.toThrow("Another Ovis owns this state directory");
  expect(readdirSync(own)).toEqual([]);
}, 60_000);

it.skipIf(posixOnly)("an SSH bridge writes nothing through a bridges folder that is a link, and says why", async () => {
  const root = folder();
  const home = join(root, "home");
  const target = join(root, "target");
  // the bridges folder a bridge writes its lock, log and results in: ~/.ovis/bridges
  mkdirSync(join(home, ".ovis"), { recursive: true, mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, join(home, ".ovis", "bridges"));
  const bridge = Bun.spawn([process.execPath, join(import.meta.dir, "remote-entry.ts")], {
    env: { PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), HERDR_REMOTE_SESSION: "t1", OVIS_HERDR_BIN: join(root, "no-herdr") },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000,
  });
  cleanup.push(async () => { bridge.kill(); await bridge.exited; });
  const [code, stderr] = await Promise.all([bridge.exited, new Response(bridge.stderr).text()]);
  expect({ failed: code !== 0, written: readdirSync(target) }).toEqual({ failed: true, written: [] });
  expect(stderr).toContain("is a link");
}, 90_000);

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("createServer repairs an owner's state folder it may not read, as the server's start does, and serves from it", async () => {
  const state = join(folder(), "state");
  mkdirSync(state, { mode: 0o700 });
  chmodSync(state, 0o300);
  cleanup.push(() => chmodSync(state, 0o700));
  const refused = await bridgeServer(state);
  expect({ refused, mode: statSync(state).mode & 0o777 }).toEqual({ refused: null, mode: 0o700 });
});

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("serves paired devices beside an unheld sibling of the owner's it may not read, which it repairs as its own folder", async () => {
  const root = folder();
  const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
  for (const dir of [active, sibling]) mkdirSync(dir, { mode: 0o700 });
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const row = { id: "2".repeat(16), role: "drive", label: "Phone", token_hash: "d".repeat(64), relay_public_key: key, created_at: past, last_seen_at: null };
  writeFileSync(join(active, "devices.json"), JSON.stringify({ gate_closed_at: past, devices: [row] }), { mode: 0o600 });
  chmodSync(sibling, 0o300);
  cleanup.push(() => chmodSync(sibling, 0o700));
  const server = createServer({ port: 0, stateDir: active, siblingStateDir: sibling, hostname: "127.0.0.1", tailscaleOwner: null, machines: false, accountOpensAll: true });
  cleanup.push(() => server.stop());
  const devices = server.context.services.devices;
  expect({ served: devices.sessionRow(row.id) !== null, why: devices.accountError, mode: statSync(sibling).mode & 0o777 }).toEqual({ served: true, why: null, mode: 0o700 });
});

it.skipIf(posixOnly)("registers no bridge in the bridges folder of a state folder another Ovis serving herdr-core holds, and serves on", async () => {
  const root = folder();
  const legacy = join(root, "home", ".config", "herdr-web-ui");
  const own = join(root, "own");
  for (const dir of [legacy, own]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  heldByCore(legacy);
  // a process of its own, so the home it reads (os.homedir, read once) is the test's
  const script = `const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
const server = createServer({ port: 0, stateDir: process.argv[1], hostname: "127.0.0.1", tailscaleOwner: null, machines: false, registerBridge: true });
console.log(server.port > 0 ? "listening" : "not listening");
await server.stop();
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script, own], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "home", ".config") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  expect({ out: out.trim().split("\n").at(-1), written: readdirSync(legacy) }).toEqual({ out: "listening", written: [] });
  expect(err).toContain("entry for older apps is not written");
}, 90_000);

/**
 * registerBridge as a process of its own with the test's home (os.homedir, read once), called as `call` says: the SSH
 * bridge's call (remote-entry.ts: no state folder of its own named), or the local server's (index.ts: its state folder).
 * `between` runs in that process after the registry is checked and before anything is written (registerBridge sampled).
 * Prints what it saw, then closes the registration, as the bridge does when it stops.
 */
async function registered(home: string, call: string, between = ""): Promise<{ out: { registered: boolean; between: unknown }; err: string }> {
  const script = `const { registerBridge } = await import(${JSON.stringify(join(import.meta.dir, "services", "machines", "bridge.ts"))});
const owner = await import(${JSON.stringify(join(import.meta.dir, "platform", "owner-guard.ts"))});
let between = null;
const registration = registerBridge(1, "a".repeat(64), { ...${call}, sampled() { ${between} } });
console.log(JSON.stringify({ registered: registration.registered, between }));
registration.close();
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, "xdg") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { out: JSON.parse(out.trim().split("\n").at(-1) ?? "null") as { registered: boolean; between: unknown }, err };
}

it.skipIf(posixOnly)("an SSH bridge writes, and cleans up, nothing in the legacy state folder another Ovis serving herdr-core holds, and registers", async () => {
  const home = join(folder(), "home");
  const legacy = join(home, ".config", "herdr-web-ui");
  mkdirSync(legacy, { recursive: true, mode: 0o700 });
  heldByCore(legacy);
  const { out, err } = await registered(home, "{}");
  expect({ registered: out.registered, legacy: readdirSync(legacy), own: readdirSync(join(home, ".ovis", "bridges")).filter((name) => name.endsWith(".json")).length }).toEqual({ registered: true, legacy: [], own: 0 });
  expect(err).toContain("entry for older apps is not written");
}, 90_000);

it.skipIf(posixOnly)("keeps the legacy state folder held from its check until the entry for older apps is removed, so no Ovis takes it between", async () => {
  const root = folder();
  const home = join(root, "home"), own = join(root, "own");
  const legacy = join(home, ".config", "herdr-web-ui");
  for (const dir of [legacy, own]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // another Ovis serving herdr-core tries to take the folder after the check, before the write: refused while it is held
  const { out } = await registered(home, `{ stateDir: ${JSON.stringify(own)} }`, `try { owner.holdFolderForLife(${JSON.stringify(legacy)}); between = "taken"; } catch { between = "kept out"; }`);
  expect({ registered: out.registered, between: out.between }).toEqual({ registered: true, between: "kept out" });
}, 90_000);

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("starts and registers in ~/.ovis/bridges when the legacy state folder cannot be looked at, skipping only the entry for older apps", async () => {
  const root = folder();
  const home = join(root, "home"), own = join(root, "own");
  for (const dir of [join(home, ".config", "herdr-web-ui"), own]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // ~/.config may not be searched: the legacy folder's lstat is refused (EACCES)
  chmodSync(join(home, ".config"), 0o000);
  cleanup.push(() => chmodSync(join(home, ".config"), 0o700));
  const script = `const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
const server = createServer({ port: 0, stateDir: process.argv[1], hostname: "127.0.0.1", tailscaleOwner: null, machines: false, registerBridge: true });
console.log(server.port > 0 ? "listening" : "not listening");
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script, own], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(root, "xdg") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  expect({ out: out.trim().split("\n").at(-1), own: readdirSync(join(home, ".ovis", "bridges")).filter((name) => name.endsWith(".json")).length }).toEqual({ out: "listening", own: 1 });
  expect(err).toContain("entry for older apps is not written");
}, 90_000);

it.skipIf(posixOnly)("holds the legacy state folder while its entry for older apps is there, though it is the server's own, when no lease of it is handed over", async () => {
  const home = join(folder(), "home");
  // an install whose state folder is still the legacy one, served by createServer alone (a bridge, a test): its check let
  // go of the folder, so naming the same folder proves no hold
  const own = join(home, ".config", "herdr-web-ui");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  const script = `const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
const server = createServer({ port: 0, stateDir: process.argv[1], hostname: "127.0.0.1", tailscaleOwner: null, machines: false, registerBridge: true });
console.log(server.port > 0 ? "listening" : "not listening");
for await (const _ of Bun.stdin.stream()) {}
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script, own], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, "xdg") }, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const reader = run.stdout.getReader();
  // its own line, after any of the server's event lines: createServer has returned, its registration made
  let said = "";
  while (!/^(not )?listening$/m.test(said)) { const { value, done } = await reader.read(); if (done) break; said += new TextDecoder().decode(value); }
  const copy = existsSync(join(own, "bridges")) && readdirSync(join(own, "bridges")).some((name) => name.endsWith(".json"));
  // another Ovis serving herdr-core takes the folder while that entry is there: kept out
  let between: string;
  try { cleanup.push(holdFolderForLife(own)); between = "taken"; } catch { between = "kept out"; }
  expect({ said: /^listening$/m.test(said), copy, between }).toEqual({ said: true, copy: true, between: "kept out" });
}, 90_000);

it.skipIf(process.platform !== "linux")("keeps an entry for older apps it published, and removes it, when its guard is not let go of cleanly", async () => {
  const home = join(folder(), "home");
  const legacy = join(home, ".config", "herdr-web-ui");
  mkdirSync(legacy, { recursive: true, mode: 0o700 });
  const script = `const { readdirSync, readlinkSync } = await import("node:fs");
const { registerBridge } = await import(${JSON.stringify(join(import.meta.dir, "services", "machines", "bridge.ts"))});
const owner = await import(${JSON.stringify(join(import.meta.dir, "platform", "owner-guard.ts"))});
const entries = () => { try { return readdirSync(${JSON.stringify(join(legacy, "bridges"))}).filter((name) => name.endsWith(".json")).length; } catch { return 0; } };
// once the registry is checked, the unlock of the entry for older apps' guard fails (closing it still lets go of the lock)
const sampled = () => { owner.guardLibrary.posix = (calls) => ({ ...calls, flock: (fd, operation) => {
  let at = ""; try { at = readlinkSync("/proc/self/fd/" + fd); } catch {}
  return operation === 8 && at.includes("/herdr-web-ui/bridges/") && at.endsWith(".json.guard") ? -1 : calls.flock(fd, operation);
} }); };
const registration = registerBridge(1, "a".repeat(64), { sampled });
delete owner.guardLibrary.posix;
const published = entries();
let keptOut; try { owner.holdFolderForLife(${JSON.stringify(legacy)})(); keptOut = false; } catch { keptOut = true; }
registration.close();
console.log(JSON.stringify({ registered: registration.registered, published, keptOut, after: entries() }));
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, "xdg") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  expect(JSON.parse(out.trim().split("\n").at(-1) ?? "null")).toEqual({ registered: true, published: 1, keptOut: true, after: 0 });
  expect(err).toContain("but its guard was not let go of cleanly");
}, 90_000);

it.skipIf(posixOnly)("lets go of the legacy state folder when its registration fails after the hold was taken", async () => {
  const home = join(folder(), "home");
  const legacy = join(home, ".config", "herdr-web-ui");
  mkdirSync(legacy, { recursive: true, mode: 0o700 });
  const script = `const { registerBridge } = await import(${JSON.stringify(join(import.meta.dir, "services", "machines", "bridge.ts"))});
const owner = await import(${JSON.stringify(join(import.meta.dir, "platform", "owner-guard.ts"))});
let threw = false;
try { registerBridge(1, "a".repeat(64), { sampled() { throw new Error("sampling failed"); } }); } catch { threw = true; }
let taken; try { owner.holdFolderForLife(${JSON.stringify(legacy)})(); taken = true; } catch { taken = false; }
console.log(JSON.stringify({ threw, taken }));
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, "xdg") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  expect(JSON.parse(out.trim().split("\n").at(-1) ?? "null")).toEqual({ threw: true, taken: true });
}, 90_000);

it.skipIf(posixOnly)("registers its bridge where the legacy folder is a link to this server's own state folder, which it holds", async () => {
  const root = folder();
  const own = join(root, "home", ".config", "ovis");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  symlinkSync(own, join(root, "home", ".config", "herdr-web-ui"));
  // as serve() starts it: its state folder claimed and leased for its life, the lease handed over
  const script = `const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
const { claimStateFolder } = await import(${JSON.stringify(join(import.meta.dir, "platform", "state-folder.ts"))});
const stateFolderHold = claimStateFolder(process.argv[1], { heldHere: false });
const server = createServer({ port: 0, stateDir: process.argv[1], stateFolderClaimed: true, stateFolderHold, hostname: "127.0.0.1", tailscaleOwner: null, machines: false, registerBridge: true });
console.log(server.port > 0 ? "listening" : "not listening");
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script, own], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "home", ".config") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  expect({ out: out.trim().split("\n").at(-1), registered: existsSync(join(own, "bridges")) && readdirSync(join(own, "bridges")).some((name) => name.endsWith(".json")) }).toEqual({ out: "listening", registered: true });
}, 90_000);

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("changes no mode of a sibling another install's identity names, and takes nothing from it", async () => {
  const root = folder();
  const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
  for (const dir of [active, sibling]) mkdirSync(dir, { mode: 0o700 });
  // two PCs' identities: the sibling is another install's folder
  expect(loadRelayIdentity(active).server_id).not.toBe(loadRelayIdentity(sibling).server_id);
  chmodSync(sibling, 0o300);
  cleanup.push(() => chmodSync(sibling, 0o700));
  const refused = await bridgeServer(active, { siblingStateDir: sibling, bridgeOnly: false });
  expect({ refused, mode: statSync(sibling).mode & 0o777 }).toEqual({ refused: null, mode: 0o300 });
});

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("neither repairs nor merges a sibling whose identity it may not read, and says what to do", async () => {
  const root = folder();
  const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
  for (const dir of [active, sibling]) mkdirSync(dir, { mode: 0o700 });
  loadRelayIdentity(active);
  loadRelayIdentity(sibling);
  writeFileSync(join(sibling, "account-log.json"), "{}", { mode: 0o600 });
  chmodSync(sibling, 0o200);
  cleanup.push(() => chmodSync(sibling, 0o700));
  const server = createServer({ port: 0, stateDir: active, siblingStateDir: sibling, hostname: "127.0.0.1", tailscaleOwner: null, machines: false, accountOpensAll: true });
  cleanup.push(() => server.stop());
  const mode = statSync(sibling).mode & 0o777;
  chmodSync(sibling, 0o700);
  expect({ mode, kept: readdirSync(sibling).includes("account-log.json"), why: server.context.services.devices.accountError ?? "" })
    .toEqual({ mode: 0o200, kept: true, why: expect.stringContaining("other state folder") as unknown as string });
});

it.skipIf(posixOnly)("starts, and registers no bridge, when the legacy folder is a link that loops", async () => {
  const root = folder();
  const own = join(root, "own");
  mkdirSync(own, { mode: 0o700 });
  mkdirSync(join(root, "home", ".config"), { recursive: true, mode: 0o700 });
  symlinkSync(join(root, "home", ".config", "herdr-web-ui"), join(root, "home", ".config", "herdr-web-ui"));
  const script = `const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
const server = createServer({ port: 0, stateDir: process.argv[1], hostname: "127.0.0.1", tailscaleOwner: null, machines: false, registerBridge: true });
console.log(server.port > 0 ? "listening" : "not listening");
process.exit(0);`;
  const run = Bun.spawn([process.execPath, "-e", script, own], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "home", ".config") }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  cleanup.push(async () => { run.kill(); await run.exited; });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  expect(out.trim().split("\n").at(-1)).toBe("listening");
  expect(err).toContain("entry for older apps is not written");
}, 90_000);

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("serves paired devices beside a sibling another account owns, though it may not look inside it", async () => {
  const root = folder();
  const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
  for (const dir of [active, sibling]) mkdirSync(dir, { mode: 0o700 });
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const row = { id: "3".repeat(16), role: "drive", label: "Phone", token_hash: "e".repeat(64), relay_public_key: key, created_at: past, last_seen_at: null };
  writeFileSync(join(active, "devices.json"), JSON.stringify({ gate_closed_at: past, devices: [row] }), { mode: 0o600 });
  chmodSync(sibling, 0o200);
  cleanup.push(() => chmodSync(sibling, 0o700));
  // both folders are this test's: the server is told it runs as another account, so the sibling is not its own
  const uid = process.geteuid!();
  const other = spyOn(process, "geteuid").mockReturnValue(uid + 1);
  cleanup.push(() => other.mockRestore());
  const server = createServer({ port: 0, stateDir: active, stateFolderClaimed: true, siblingStateDir: sibling, hostname: "127.0.0.1", tailscaleOwner: null, machines: false, accountOpensAll: true });
  other.mockRestore();
  cleanup.push(() => server.stop());
  const devices = server.context.services.devices;
  expect({ served: devices.sessionRow(row.id) !== null, why: devices.accountError }).toEqual({ served: true, why: null });
});
