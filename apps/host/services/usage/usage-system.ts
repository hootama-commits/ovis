import { mkdtempSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { AGENT_CATALOG, catalogPlatform } from "../../../../packages/protocol/agent-catalog.ts";
import { AgentDetector, captureAgentCommand, catalogLocator, defaultLoginProbe } from "../../panes/agent-catalog-detect.ts";
import { MAX_READ_BYTES, type KeychainRead, type UsageContext, readCapped } from "./usage-read.ts";

const COMMAND_TIMEOUT_MS = 5_000;

/** Keychain services whose read hung (an access prompt nobody answered): not asked again. */
const promptedServices = new Set<string>();

async function readKeychain(service: string, account?: string): Promise<KeychainRead> {
  // the macOS keychain only: no provider reads a keychain anywhere else
  if (process.platform !== "darwin") return { status: "missing" };
  if (promptedServices.has(service)) return { status: "locked" };
  const child = Bun.spawn(["security", "find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, COMMAND_TIMEOUT_MS);
  try {
    const output = await readCapped(child.stdout);
    if (output === null) child.kill();
    const code = await child.exited;
    // the command is over: its timer must not fire during the login-session read below and pass for a prompt
    clearTimeout(timer);
    if (output === null) return { status: "missing" };
    if (code === 0) return { status: "found", value: output.trim() };
    // 44: errSecItemNotFound. Anything else found an item it could not read (36: a locked keychain).
    if (code === 44 && !timedOut) return { status: "missing" };
    // 36 without a prompt: this server runs outside the login (Aqua) session - started over SSH or by a
    // detached multiplexer - where the login keychain refuses any read. Ask from the login session instead.
    if (code === 36 && !timedOut) {
      const gui = await readKeychainInLoginSession(service, account);
      if (gui !== null) return { status: "found", value: gui };
    }
    if (timedOut) promptedServices.add(service);
    return { status: "locked" };
  } catch {
    return { status: "missing" };
  } finally {
    clearTimeout(timer);
  }
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** launchd labels must be unique per call: concurrent reads for different config dirs can start in the same millisecond. */
let loginSessionJobs = 0;

async function launchctl(args: string[]): Promise<number> {
  const child = Bun.spawn(["launchctl", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
  try { return await child.exited; } finally { clearTimeout(timer); }
}

/**
 * Reads a keychain item through a one-shot launchd job in the user's gui/<uid> domain, which runs in the
 * login session where the keychain is unlocked. The value comes back through a FIFO, never a file on disk.
 * null when not on macOS, the job cannot be loaded, or nothing came back in time.
 *
 * The FIFO is opened for reading and writing: that open never waits for the job, and since a FIFO read
 * cannot be cancelled, a newline of our own ends one the job never answers. `security -w` ends the
 * value with a newline, so the first line is the value.
 */
async function readKeychainInLoginSession(service: string, account?: string): Promise<string | null> {
  if (process.platform !== "darwin" || typeof process.getuid !== "function") return null;
  const args = ["/usr/bin/security", "find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"];
  const domain = `gui/${process.getuid()}`;
  const label = `dev.ovis.keychain.${process.pid}.${Date.now()}.${++loginSessionJobs}`;
  const dir = mkdtempSync(join(tmpdir(), "ovis-keychain-"));
  const fifo = join(dir, "out");
  const plist = join(dir, "job.plist");
  let pipe: FileHandle | undefined;
  try {
    // awaited, not waited for: a stalled mkfifo must not hold every other request (#1404)
    const mkfifo = Bun.spawn(["mkfifo", "-m", "600", fifo], { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: COMMAND_TIMEOUT_MS, killSignal: "SIGKILL" });
    if (await mkfifo.exited !== 0) return null;
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${xml(label)}</string><key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array><key>StandardOutPath</key><string>${xml(fifo)}</string><key>StandardErrorPath</key><string>/dev/null</string><key>RunAtLoad</key><true/></dict></plist>
`, { mode: 0o600 });
    const handle = pipe = await open(fifo, "r+");
    let gaveUp = false;
    const giveUp = () => {
      gaveUp = true;
      try { writeSync(handle.fd, "\n"); } catch {}
    };
    const reading = (async () => {
      const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
      let size = 0;
      let line = -1;
      while (line === -1 && size <= MAX_READ_BYTES) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
        line = buffer.subarray(0, size).indexOf(0x0a);
      }
      return line === -1 ? null : buffer.toString("utf8", 0, line).trim();
    })().catch(() => null);
    const timer = setTimeout(giveUp, COMMAND_TIMEOUT_MS);
    try {
      if (await launchctl(["bootstrap", domain, plist]).catch(() => -1) !== 0) giveUp();
      const value = await reading;
      return gaveUp || !value ? null : value;
    } finally { clearTimeout(timer); }
  } catch {
    return null;
  } finally {
    await launchctl(["bootout", `${domain}/${label}`]).catch(() => undefined);
    await pipe?.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runCommand(argv: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<string | null> {
  if (!Bun.which(argv[0]!)) return null;
  try {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    try {
      const output = await readCapped(child.stdout);
      if (output === null) child.kill();
      const code = await child.exited;
      return code === 0 && output !== null ? output.trim() : null;
    } finally { clearTimeout(timer); }
  } catch {
    return null;
  }
}

const antigravityDetection = AGENT_CATALOG.find((entry) => entry.id === "agy")?.detect;

export function systemUsageContext(): UsageContext {
  const detector = new AgentDetector({ locate: catalogLocator({ probe: defaultLoginProbe() }) });
  const platform = catalogPlatform(process.platform);
  const agyDirs = platform === null ? [] : antigravityDetection?.install_dirs?.[platform] ?? [];
  return {
    home: homedir(),
    env: process.env,
    platform: process.platform,
    fetch: (url, init) => fetch(url, init),
    keychain: readKeychain,
    async run(argv, timeoutMs = COMMAND_TIMEOUT_MS, signal) {
      if (argv[0] !== "agy") return runCommand(argv, timeoutMs);
      const executable = await detector.executable("agy", agyDirs, platform);
      if (executable === null || !isAbsolute(executable) || signal?.aborted) return null;
      const path = detector.commandPath(executable).split(delimiter).filter(isAbsolute).join(delimiter);
      const { stdout, exitCode, timedOut } = await captureAgentCommand(executable, argv.slice(1), { timeoutMs, path, signal, stdoutBytes: MAX_READ_BYTES + 1 });
      return !timedOut && exitCode === 0 && Buffer.byteLength(stdout) <= MAX_READ_BYTES ? stdout.trim() : null;
    },
    has: (command) => Bun.which(command) !== null,
    now: Date.now,
  };
}
