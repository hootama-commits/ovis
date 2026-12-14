import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { APP_SESSION, APP_SESSION_FILE, appCore, appOwnsSession, readAppRecord, readAppSession, removableAddress, writeAppSession } from "./app-session.ts";
import { sessionSocket } from "./core-socket.ts";
import { HC_POINTER, selectedHc } from "./app-hc.ts";

const DESKTOP = join(import.meta.dir, "..", "..", "apps", "desktop");
const SCRIPT = join(DESKTOP, "linux", "before-remove.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-app-session-"));
  dirs.push(dir);
  return dir;
}

/** texts an hc-session file may hold, and the session each names (null: none) */
const FILES: [string, string | null][] = [
  ["ovis\n", "ovis"], ["ost", "ost"], ["default\n", "default"], ["ovis\n\n", "ovis"], ["", null], ["  ovis", null], ["ov is", null],
  ["ov\nis", null], ["ov\0is", null], ["ovis\0", null], ["..", null], [".", null], ["a".repeat(64), "a".repeat(64)], ["a".repeat(65), null], ["ovis/x", null],
];

/** hc-session texts with the endpoint the app's core listened at, and what each records (null: no record) */
const RECORDS: [string, { session: string; endpoint: string | null } | null][] = [
  ["ovis\n/run/user/1000/herdr-core/ovis.sock\n", { session: "ovis", endpoint: "/run/user/1000/herdr-core/ovis.sock" }],
  ["ost\n/home/u/.local/state/herdr-core/ost/ost.sock", { session: "ost", endpoint: "/home/u/.local/state/herdr-core/ost/ost.sock" }],
  ["ovis\n\\\\.\\pipe\\herdr-core-jane-ovis.sock\n", { session: "ovis", endpoint: "\\\\.\\pipe\\herdr-core-jane-ovis.sock" }],
  ["ovis\n", { session: "ovis", endpoint: null }],
  ["ovis\nrelative.sock\n", null], ["ovis\n/a\n/b\n", null], ["ovis\n\n/a\n", null], ["ov is\n/a\n", null],
  [`ovis\n/${"a".repeat(5000)}\n`, null], ["ovis\n/a\0b\n", null],
];

describe("the app's own hc session", () => {
  it.each(RECORDS)("reads the record in an hc-session file holding %p as %p", (text, record) => {
    const file = join(tempDir(), APP_SESSION_FILE);
    writeFileSync(file, text);
    expect(readAppRecord(file)).toEqual(record);
  });

  it("writes the endpoint the app's core listened at beside its session, and reads both back", () => {
    const file = join(tempDir(), APP_SESSION_FILE);
    writeAppSession(file, "ost", "/run/user/1000/herdr-core/ost.sock");
    expect({ text: readFileSync(file, "utf8"), record: readAppRecord(file) }).toEqual({ text: "ost\n/run/user/1000/herdr-core/ost.sock\n", record: { session: "ost", endpoint: "/run/user/1000/herdr-core/ost.sock" } });
  });

  it("gives a Linux launch the address its hc reaches under a runtime folder of its own, and none HC_SOCKET or a config may move", () => {
    const config = tempDir();
    const named = tempDir();
    mkdirSync(join(named, "herdr-core"));
    writeFileSync(join(named, "herdr-core", "config.toml"), 'socket = "/elsewhere.sock"\n');
    expect({
      runtime: removableAddress({ HOME: "/home/u", HC_SESSION: "ovis", XDG_RUNTIME_DIR: "/custom/run", XDG_CONFIG_HOME: config }, "linux"),
      socket: removableAddress({ HOME: "/home/u", HC_SESSION: "ovis", HC_SOCKET: "/custom/ovis.sock", XDG_CONFIG_HOME: config }, "linux"),
      relative: removableAddress({ HOME: "/home/u", HC_SESSION: "ovis", HC_SOCKET: "ovis.sock", XDG_CONFIG_HOME: config }, "linux"),
      configured: removableAddress({ HOME: "/home/u", HC_SESSION: "ovis", XDG_RUNTIME_DIR: "/custom/run", XDG_CONFIG_HOME: named }, "linux"),
    }).toEqual({ runtime: "/custom/run/herdr-core/ovis.sock", socket: null, relative: null, configured: null });
  });

  it("gives a Windows launch the endpoint removal works out only under the account's own name, not one the launch was handed", () => {
    const config = tempDir();
    const before = process.env["USERNAME"];
    process.env["USERNAME"] = "someone-else";
    try {
      const account = userInfo().username;
      expect({
        handed: removableAddress({ USERNAME: "someone-else", HC_SESSION: "ovis", XDG_CONFIG_HOME: config }, "win32"),
        own: removableAddress({ USERNAME: account, HC_SESSION: "ovis", XDG_CONFIG_HOME: config }, "win32"),
      }).toEqual({ handed: null, own: sessionSocket("ovis", { env: { USERNAME: account }, platform: "win32" }) });
    } finally {
      if (before === undefined) delete process.env["USERNAME"]; else process.env["USERNAME"] = before;
    }
  });

  it("is the one the app last started its core on, as it recorded, and never the shared default one", () => {
    expect({
      file: APP_SESSION_FILE,
      chosen: APP_SESSION,
      owns: [["ovis", "ovis"], ["ost", "ost"], ["ovis", "ost"], ["default", "default"], ["ovis", null], ["", ""]].map(([session, recorded]) => appOwnsSession(session!, recorded ?? null)),
    }).toEqual({ file: "hc-session", chosen: "ovis", owns: [true, true, false, false, false, false] });
  });

  it("is read back from what the app wrote, and a name hc would not take is recorded as none", () => {
    const dir = tempDir();
    const file = join(dir, APP_SESSION_FILE);
    writeAppSession(file, "ost");
    const written = readAppSession(file);
    writeAppSession(file, "../elsewhere");
    expect({ written, text: existsSync(file), after: readAppSession(file) }).toEqual({ written: "ost", text: false, after: null });
  });

  it.each(FILES)("reads the session in an hc-session file holding %p as %p", (text, session) => {
    const file = join(tempDir(), APP_SESSION_FILE);
    writeFileSync(file, text);
    expect(readAppSession(file)).toBe(session);
  });

  it("reads no session from a file that is not there or not a regular file", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "folder"));
    expect([readAppSession(join(dir, "missing")), readAppSession(join(dir, "folder"))]).toEqual([null, null]);
  });
});

describe("the uninstallers, which cannot import this, read the session and work out its socket the same way", () => {
  /** one of before-remove.sh's own functions, run with `args` in `env`, every function of the script loaded, as runuser's part has them */
  function shell(name: string, args: string[], env: Record<string, string>): string {
    const run = Bun.spawnSync(["bash", "-c", `eval "$(sed -n '/^[a-z_]*() {$/,/^}$/p' "$0")"; ${name} "$@"`, SCRIPT, ...args], { env: { PATH: "/usr/bin:/bin", ...env } });
    expect(run.exitCode).toBe(0);
    return run.stdout.toString().replace(/\n$/, "");
  }

  it.skipIf(process.platform !== "linux")("before-remove.sh's app_session reads every hc-session file as readAppSession does", () => {
    const dir = tempDir();
    const read = FILES.map(([text], at) => {
      const file = join(dir, `s${at}`);
      writeFileSync(file, text);
      return { shell: shell("app_session", [file], {}) || null, ts: readAppSession(file) };
    });
    expect(read.map((pair) => pair.shell)).toEqual(read.map((pair) => pair.ts));
  });

  it.skipIf(process.platform !== "linux")("before-remove.sh's session_socket works out a session's socket as sessionSocket does, trailing slashes included", () => {
    const home = tempDir();
    const envs: Record<string, string>[] = [
      { HOME: home, XDG_RUNTIME_DIR: join(home, "run") },
      { HOME: home, XDG_RUNTIME_DIR: `${join(home, "run")}/` },
      { HOME: home, XDG_RUNTIME_DIR: `${join(home, "run")}//` },
      { HOME: home },
      { HOME: home, XDG_STATE_HOME: `${join(home, "state")}/` },
    ];
    const pairs = ["ovis", "ost"].flatMap((session) => envs.map((env) => ({ shell: shell("session_socket", [session], env), ts: sessionSocket(session, { env, home }) })));
    expect(pairs.map((pair) => pair.shell)).toEqual(pairs.map((pair) => pair.ts));
  });

  it.skipIf(process.platform !== "linux")("before-remove.sh's app_hc finds the hc the app's next start runs as selectedHc does", () => {
    const pointers = ["hc-0.1.23-0a1b2c3d\n", "hc-0.1.23-0a1b2c3d", "hc-missing\n", "../elsewhere\n", "hc-0.1.23-0a1b2c3d/../..\n", "hc-\0x\n", "", null];
    const found = pointers.flatMap((pointer) => [true, false].map((flat) => {
      const data = tempDir();
      const bin = join(data, "bin");
      mkdirSync(join(bin, "hc-0.1.23-0a1b2c3d"), { recursive: true });
      writeFileSync(join(bin, "hc-0.1.23-0a1b2c3d", "herdr-core"), "", { mode: 0o755 });
      if (flat) writeFileSync(join(bin, "herdr-core"), "", { mode: 0o755 });
      if (pointer !== null) writeFileSync(join(bin, HC_POINTER), pointer);
      return { shell: shell("app_hc", [data], {}) || null, ts: selectedHc(bin, "herdr-core") };
    }));
    expect(found.map((pair) => pair.shell)).toEqual(found.map((pair) => pair.ts));
  });



  it.skipIf(process.platform !== "linux")("before-remove.sh's app_session and app_endpoint read every record as readAppRecord does", () => {
    const dir = tempDir();
    const read = RECORDS.map(([text], at) => {
      const file = join(dir, `r${at}`);
      writeFileSync(file, text);
      const session = shell("app_session", [file], {}) || null;
      return { shell: session === null ? null : { session, endpoint: shell("app_endpoint", [file], {}) || null }, ts: readAppRecord(file) };
    });
    expect(read.map((pair) => pair.shell)).toEqual(read.map((pair) => pair.ts));
  });

  it.skipIf(process.platform !== "linux")("before-remove.sh's app_hc and selectedHc take only a set the app named, by the name it gives, and no link", () => {
    const SET = "hc-0.1.23-0a1b2c3d";
    const cases: [string, (bin: string) => void, "set" | "flat"][] = [
      ["a set by its generated name", () => {}, "set"],
      ["hc-.", (bin) => { mkdirSync(join(bin, "hc-.")); writeFileSync(join(bin, "hc-.", "herdr-core"), "", { mode: 0o755 }); writeFileSync(join(bin, HC_POINTER), "hc-.\n"); }, "flat"],
      ["a name the app never gives", (bin) => { mkdirSync(join(bin, "hc-next")); writeFileSync(join(bin, "hc-next", "herdr-core"), "", { mode: 0o755 }); writeFileSync(join(bin, HC_POINTER), "hc-next\n"); }, "flat"],
      ["a linked set folder", (bin) => { mkdirSync(join(bin, "elsewhere")); writeFileSync(join(bin, "elsewhere", "herdr-core"), "", { mode: 0o755 }); symlinkSync(join(bin, "elsewhere"), join(bin, "hc-0.1.24-0a1b2c3d")); writeFileSync(join(bin, HC_POINTER), "hc-0.1.24-0a1b2c3d\n"); }, "flat"],
      ["a linked hc", (bin) => { mkdirSync(join(bin, "hc-0.1.24-0a1b2c3d")); writeFileSync(join(bin, "other"), "", { mode: 0o755 }); symlinkSync(join(bin, "other"), join(bin, "hc-0.1.24-0a1b2c3d", "herdr-core")); writeFileSync(join(bin, HC_POINTER), "hc-0.1.24-0a1b2c3d\n"); }, "flat"],
    ];
    const found = cases.map(([name, plant, want]) => {
      const data = tempDir();
      const bin = join(data, "bin");
      mkdirSync(join(bin, SET), { recursive: true });
      writeFileSync(join(bin, SET, "herdr-core"), "", { mode: 0o755 });
      writeFileSync(join(bin, "herdr-core"), "", { mode: 0o755 });
      writeFileSync(join(bin, HC_POINTER), `${SET}\n`);
      plant(bin);
      const expected = want === "set" ? join(bin, SET, "herdr-core") : join(bin, "herdr-core");
      return { name, shell: shell("app_hc", [data], {}) === expected, ts: selectedHc(bin, "herdr-core") === expected };
    });
    expect(found.filter((one) => !one.shell || !one.ts)).toEqual([]);
  });

  it("before-remove.sh reads the app's files only as the user, inside the part runuser runs", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const rootPart = script.slice(script.indexOf("\nwanted="));
    expect({ readsAsRoot: /app_hc "\$data"|hc-current|hc-session/.test(rootPart.replace(/declare -f [^)]*\)/, "")), handsOn: /declare -f [^)]*\bapp_hc\b/.test(rootPart) }).toEqual({ readsAsRoot: false, handsOn: true });
  });



  it("before-remove.sh hands hc the session it read, never one of its own", () => {
    const commands = readFileSync(SCRIPT, "utf8").split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    expect([...commands.matchAll(/HC_SESSION=(\S+)/g)].map((match) => match[1])).toEqual(['"$session"']);
  });

  it("stop-ovis-core.ps1 takes a session name and names its pipe as sessionSocket does", () => {
    const ps1 = readFileSync(join(DESKTOP, "windows", "stop-ovis-core.ps1"), "utf8");
    const name = /\$session -cnotmatch '([^']+)'/.exec(ps1)?.[1];
    const pipe = /^\s*\$pipe = "(.*)\$\(\$env:USERNAME -replace '([^']+)', ''\)-\$session(\.sock)"$/m.exec(ps1);
    const render = (user: string, session: string) => (pipe ? `${pipe[1]}${user.replace(new RegExp(pipe[2]!, "g"), "")}-${session}${pipe[3]}` : null);
    const cases = [["Jane.Doe-2", "ovis"], ["admin", "ost"], ["user name", "ovis"]] as const;
    const sessions = FILES.map(([text]) => text.replace(/\n+$/, ""));
    expect({
      names: name === undefined ? null : sessions.map((session) => new RegExp(name).test(session) && session !== "." && session !== ".."),
      pipes: cases.map(([user, session]) => render(user, session)),
    }).toEqual({
      names: FILES.map(([text]) => readAppSessionText(text) !== null),
      pipes: cases.map(([user, session]) => sessionSocket(session, { env: { USERNAME: user }, platform: "win32" })),
    });
  });
});

/** what readAppSession makes of a file holding `text` */
function readAppSessionText(text: string): string | null {
  const file = join(tempDir(), "probe");
  writeFileSync(file, text);
  return readAppSession(file);
}

it.skipIf(process.platform === "win32")("sessionSocket on Linux puts a session's socket under the runtime folder, else beside its state, whatever HC_SOCKET names", () => {
  const home = tempDir();
  const env = { HOME: home, HC_SOCKET: join(home, "inherited.sock"), HC_SESSION: "work" };
  expect([
    sessionSocket("ovis", { env: { ...env, XDG_RUNTIME_DIR: "/run/user/1000" }, home, platform: "linux" }),
    sessionSocket("ost", { env, home, platform: "linux", userRuntimeDir: null }),
    sessionSocket("ovis", { env, home, platform: "linux", userRuntimeDir: "/run/user/1000" }),
    sessionSocket("ovis", { env: { ...env, USERNAME: "Jane.Doe-2" }, home, platform: "win32" }),
  ]).toEqual([
    "/run/user/1000/herdr-core/ovis.sock",
    join(home, ".local", "state", "herdr-core", "ost", "ost.sock"),
    "/run/user/1000/herdr-core/ovis.sock",
    "\\\\.\\pipe\\herdr-core-JaneDoe2-ovis.sock",
  ]);
});

/**
 * The desktop app's main process runs this module under Node (apps/desktop/scripts/build.ts bundles it for Node), which
 * has no Bun.TOML: a config that names a socket must still leave the target not known to be the app's.
 */
it.skipIf(process.platform === "win32" || Bun.which("node") === null)("in Node, leaves a target whose hc config names a socket not known to be the app's", async () => {
  const home = tempDir();
  mkdirSync(join(home, "config", "herdr-core"), { recursive: true });
  writeFileSync(join(home, "config", "herdr-core", "config.toml"), `socket = "${join(home, "elsewhere.sock")}"\n`);
  const env = { HOME: home, HC_SESSION: "ovis", XDG_RUNTIME_DIR: join(home, "run"), XDG_CONFIG_HOME: join(home, "config") };
  const script = `const { appCore } = await import(${JSON.stringify(join(import.meta.dir, "app-session.ts"))}); console.log(JSON.stringify(appCore(${JSON.stringify(env)}, "ovis", "linux")));`;
  const node = Bun.spawn([Bun.which("node")!, "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { env: { PATH: process.env["PATH"] }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(node.stdout).text(), new Response(node.stderr).text(), node.exited]);
  expect({ exit, err }).toEqual({ exit: 0, err: "" });
  expect((JSON.parse(out) as { kind: string }).kind).toBe("unknown");
});

it.skipIf(process.platform !== "win32")("on Windows, finds no core where no pipe is listed, and leaves one named like the session's but for its case not known to be the app's", async () => {
  const { createServer } = await import("node:net");
  // a session of this test's own, and a config folder with nothing in it: neither the installed app's pipe nor the user's config
  const session = `ovistest${process.pid}`;
  const env = { ...process.env, HC_SESSION: session, HC_SOCKET: undefined, XDG_CONFIG_HOME: tempDir() };
  expect(appCore(env, session, "win32").kind).toBe("none");
  const user = (process.env["USERNAME"] ?? "").replace(/[^A-Za-z0-9]/g, "");
  const twin = createServer();
  await new Promise<void>((resolve) => twin.listen(`\\\\.\\pipe\\herdr-core-${user}-OVISTEST${process.pid}.sock`, resolve));
  try {
    expect(appCore(env, session, "win32").kind).toBe("unknown");
  } finally {
    await new Promise<void>((resolve) => twin.close(() => resolve()));
  }
});
