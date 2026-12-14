import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coreFolder, IsolatedCore, stoppedCleanly } from "../../../scripts/test-hc.ts";
import { APP_SESSION_FILE, writeAppSession } from "../../../packages/hc/app-session.ts";
import { selectedHc } from "../../../packages/hc/app-hc.ts";
import { installCore, openLog } from "./children.ts";

/**
 * The app's start beside a running core, on a real hc. The app's copy in its data folder is older than the hc it
 * bundles, so the app would update it; that update (`hc update --from`) restarts the running core onto the app's hc.
 * The app never does that to a running core: while one answers, the app's own session's included, it asks hc nothing,
 * the core keeps its pid, uptime and program, the copy it runs from stays where and as it is, and the bundled hc is set
 * beside it in a folder of its own, selected (`hc-current`) for the core's next start. Linux only: the program a process runs is read from /proc.
 */
const bin = process.env["OVIS_TEST_HC_BIN"];
const TEST_MS = 60_000;

/** the running core and how the app's environment reaches it */
type Case =
  | { kind: "own"; session: string }
  | { kind: "serves another session at the app's address" }
  | { kind: "HC_SOCKET elsewhere" }
  | { kind: "config names a socket" };

describe.skipIf(!bin || process.platform !== "linux")("the app's start beside a running core", () => {
  const cores: IsolatedCore[] = [];

  afterEach(async () => {
    for (const core of cores.splice(0)) expect(stoppedCleanly(await core.stop())).toBe(true);
  }, TEST_MS);

  /** a core started outside the app from the app's own copy (an older hc than the one it bundles), then the app's start */
  async function running(at: Case) {
    const folder = coreFolder();
    const { root } = folder;
    mkdirSync(join(root, "run", "herdr-core"), { mode: 0o700 });
    const appSession = at.kind === "own" ? at.session : "ovis";
    const own = join(root, "run", "herdr-core", `${appSession}.sock`);
    const elsewhere = join(root, "run", "elsewhere.sock");
    const coreEnv = at.kind === "own" ? { ...folder.env, HC_SESSION: appSession, HC_SOCKET: own }
      : at.kind === "serves another session at the app's address" ? { ...folder.env, HC_SESSION: "work", HC_SOCKET: own }
      : { ...folder.env, HC_SESSION: appSession, HC_SOCKET: elsewhere };
    const appEnv: Record<string, string> = { ...folder.env, HC_SESSION: appSession, HC_SOCKET: at.kind === "HC_SOCKET elsewhere" ? elsewhere : own };
    if (at.kind === "config names a socket") {
      delete appEnv["HC_SOCKET"];
      mkdirSync(join(root, "config", "herdr-core"), { recursive: true });
      writeFileSync(join(root, "config", "herdr-core", "config.toml"), `socket = "${elsewhere}"\n`);
    }
    const bundled = join(root, "bundle", "herdr-core");
    mkdirSync(join(root, "bundle"));
    copyFileSync(bin!, bundled);
    const userData = join(root, "data");
    const data = join(userData, "bin");
    mkdirSync(data, { recursive: true });
    writeAppSession(join(userData, APP_SESSION_FILE), appSession);
    copyFileSync(bin!, join(data, "hc-real"));
    const copy = join(data, "herdr-core");
    // logs every command but `--version` that reaches it, then runs the real hc
    writeFileSync(copy, `#!/bin/sh\nif [ "$1" = --version ]; then echo 'hc 0.1.0'; exit 0; fi\necho "$*" >> '${join(root, "asked")}'\nexec "$(dirname "$0")/hc-real" "$@"\n`);
    chmodSync(copy, 0o755);
    const copyBefore = readFileSync(copy, "utf8");
    const core = new IsolatedCore(copy, { root, env: coreEnv });
    cores.push(core);
    await core.start();
    const read = async () => {
      const { pid, uptime_ms } = JSON.parse((await core.hc(["server", "status", "--json"])).out) as { pid: number; uptime_ms: number };
      return { pid, uptime_ms, program: readlinkSync(`/proc/${pid}/exe`) };
    };
    const before = await read();
    // what the test itself asked the copy so far (its start, its status read): the app's asks come after
    const startedBy = existsSync(join(root, "asked")) ? readFileSync(join(root, "asked"), "utf8") : "";
    const log = openLog(join(root, "logs", "ovis.log"));
    try {
      await installCore(bundled, data, appEnv, log);
    } finally {
      await new Promise<void>((resolve) => log.end(resolve));
    }
    const askedByApp = (existsSync(join(root, "asked")) ? readFileSync(join(root, "asked"), "utf8") : "").slice(startedBy.length).trim();
    return { before, after: await read(), askedByApp, copy, copyBefore, staged: selectedHc(data, "herdr-core"), bundled };
  }

  it.each([
    { kind: "serves another session at the app's address" },
    { kind: "HC_SOCKET elsewhere" },
    { kind: "config names a socket" },
    { kind: "own", session: "ovis" },
    { kind: "own", session: "ost" },
  ] as const)("leaves a running core as it runs, the app's own included, asks hc nothing, and stages the bundled hc (%o)", async (at) => {
    const { before, after, askedByApp, copy, copyBefore, staged, bundled } = await running(at);
    const sha = (path: string | null) => (path === null ? null : new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex"));
    expect({ pid: after.pid, program: after.program, askedByApp, copy: readFileSync(copy, "utf8"), staged: sha(staged) })
      .toEqual({ pid: before.pid, program: before.program, askedByApp: "", copy: copyBefore, staged: sha(bundled) });
    expect(after.uptime_ms).toBeGreaterThanOrEqual(before.uptime_ms);
  }, TEST_MS);
});
