import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The guards both uninstallers run before they may stop a core (README.md "Removing the app"): hc's config must be
 * known to name no socket of its own, and on Linux a listener's holder must serve the session by its own environment.
 * The shell runs here; the PowerShell, which runs only on Windows, is held to the same answers through its own patterns.
 */
const SCRIPT = join(import.meta.dir, "linux", "before-remove.sh");
const PS1 = join(import.meta.dir, "windows", "stop-ovis-core.ps1");

const dirs: string[] = [];
const children: Bun.Subprocess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-uninstall-guards-"));
  dirs.push(dir);
  return dir;
}

/** hc config texts (null: no file, "<dir>": a folder in its place), and whether an uninstaller must take them as maybe naming a socket */
const CONFIGS: [string, string | null, boolean][] = [
  ["no config", null, false],
  ["other keys only", "level = 1\ntheme = \"dark\"\n", false],
  ["comments and blank lines", "# socket = \"/x\"\n\n  # more\nlevel = 1\n", false],
  ["socket under a table", "level = 1\n[ui]\nsocket = \"/x\"\n", false],
  ["a bare socket key", "socket = \"/x\"\n", true],
  ["an indented bare socket key", "  socket=\"/x\"\n", true],
  ["a double-quoted socket key", "\"socket\" = \"/x\"\n", true],
  ["a single-quoted socket key", "'socket' = \"/x\"\n", true],
  ["an escaped socket key", "\"soc\\u006bet\" = \"/x\"\n", true],
  ["a dotted key", "a.socket = \"/x\"\n", true],
  ["a multiline string that hides a table", "note = \"\"\"\n[x]\n\"\"\"\nsocket = \"/y\"\n", true],
  ["a literal multiline string", "note = '''\nx\n'''\n", true],
  ["an array over several lines", "list = [\n  1,\n]\n", true],
  ["a folder in its place", "<dir>", true],
  ["a nested array whose inner line looks like a table", "list = [\n  [1]\n]\nsocket = \"/configured\"\n", true],
  ["an inline table", "ui = { socket = \"/x\" }\n", true],
  ["scalars of every allowed kind, with comments", "name = \"a#b\" # c\nescaped = \"a\\\"b\"\nraw = 'x'\nn = 1_000\nf = -1.5e3\non = true\noff = false # no\n", false],
  ["lines ending in CRLF", "level = 1\r\ntheme = \"dark\"\r\n", false],
  ["a basic string left open", "name = \"open\nsocket = \"/x\"\n", true],
  ["a hexadecimal integer", "n = 0x10\n", true],
  ["a key with no value", "name =\n", true],
];

function configFile(text: string | null): string {
  const path = join(tempDir(), "config.toml");
  if (text === "<dir>") mkdirSync(path);
  else if (text !== null) writeFileSync(path, text);
  return path;
}

/** before-remove.sh's own functions `names`, defined, then `command` run with `args` in `env`: its exit code */
function shell(names: string[], command: string, args: string[], env: Record<string, string> = {}): number {
  const define = names.map((name) => `eval "$(sed -n '/^${name}() {$/,/^}$/p' "$0")"`).join("; ");
  return Bun.spawnSync(["bash", "-c", `${define}; ${command} "$@"`, SCRIPT, ...args], { env: { PATH: "/usr/bin:/bin", ...env } }).exitCode;
}

describe.skipIf(process.platform === "win32")("hc's config, read before any stop", () => {
  it.each(CONFIGS)("before-remove.sh takes %s as maybe naming a socket: %p", (_, text, names) => {
    expect(shell(["config_names_socket"], "config_names_socket", [configFile(text)]) === 0).toBe(names);
  });

  it.each(CONFIGS)("stop-ovis-core.ps1's patterns take %s as maybe naming a socket: %p", (_, text, names) => {
    const ps1 = readFileSync(PS1, "utf8");
    // the script's own pattern assigned to `$<name>` (a PowerShell single-quoted string, '' for a quote), or one that matches nothing
    const pattern = (name: string): RegExp => new RegExp((new RegExp(`^\\s*\\$${name} = '((?:[^']|'')+)'$`, "m").exec(ps1)?.[1] ?? "(?!)").replaceAll("''", "'"));
    const [blank, table, plain] = [pattern("blank"), pattern("table"), pattern("plain")];
    const path = configFile(text);
    const lines = text === null || text === "<dir>" ? [] : readFileSync(path, "utf8").split(/\r?\n/);
    // each line passes or ends the read: a table counts only after every line before it passed
    let maybe = text === "<dir>";
    for (const line of lines) {
      if (blank.test(line)) continue;
      if (table.test(line)) break;
      const key = plain.exec(line)?.[1];
      if (key === undefined || key === "socket") {
        maybe = true;
        break;
      }
    }
    const uses = ["blank", "table", "plain"].every((name) => new RegExp(`-c?(?:not)?match \\$${name}\\b`).test(ps1));
    expect({ maybe, uses }).toEqual({ maybe: names, uses: true });
  });
});

describe.skipIf(process.platform !== "linux")("a listener's holder, judged by its own environment", () => {
  /** a process of the test's own with `env`, alive until the test ends */
  function holder(env: Record<string, string>): number {
    const child = Bun.spawn(["cat"], { env, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    children.push(child);
    return child.pid;
  }

  it("serves the session it names in HC_SESSION, and no other, whatever a value with a line break inside holds", () => {
    const home = tempDir();
    const socket = join(home, "run", "herdr-core", "ovis.sock");
    const peer = (env: Record<string, string>) => shell(["config_names_socket", "session_socket", "peer_serves"], "peer_serves", [String(holder({ HOME: home, HC_SOCKET: socket, ...env })), "ovis", socket]) === 0;
    expect({
      own: peer({ HC_SESSION: "ovis" }),
      other: peer({ HC_SESSION: "work" }),
      faked: peer({ HC_SESSION: "work", NOTE: "a\nHC_SESSION=ovis" }),
      fakedFirst: peer({ NOTE: "a\nHC_SESSION=ovis\nHC_SOCKET=" + socket }),
    }).toEqual({ own: true, other: false, faked: false, fakedFirst: false });
  });
});
