import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * install.sh's own functions, cut out of it and run under /bin/sh with a HOME of their own and
 * stand-in tools on the PATH (herdr, herdr-core, hc, curl, systemctl and the like), so nothing on
 * this PC is installed, started, downloaded or registered.
 */

export const ROOT = join(import.meta.dir, "..");
export const INSTALLER = readFileSync(join(ROOT, "install.sh"), "utf8");

export function fn(name: string): string {
  const match = new RegExp(`^${name}\\(\\) \\{.*\\}$`, "m").exec(INSTALLER) ?? new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, "m").exec(INSTALLER);
  if (!match) throw new Error(`install.sh defines no ${name}()`);
  return match[0];
}

function constant(name: string): string {
  const line = new RegExp(`^${name}=.*$`, "m").exec(INSTALLER)?.[0];
  if (!line) throw new Error(`install.sh sets no ${name}`);
  return line;
}

const CONSTANTS = ["PLUGIN", "LEGACY_PLUGIN", "APP_DIR", "OVIS_HOME", "SERVICE", "AGENT_LABEL"];

export interface Pc {
  home: string;
  bin: string;
  env: Record<string, string>;
}

export interface Sandbox {
  /** a HOME of its own, with `tools` (name to shell body) first on its PATH, before /usr/bin and /bin minus herdr and hc */
  pc: (tools?: Record<string, string>) => Pc;
  sh: (call: string, env: Record<string, string>, timeout?: number) => { code: number; out: string; ms: number };
  cleanup: () => void;
}

/** usual_hc_dirs with its folders outside HOME left out: an hc this PC has in /opt/homebrew/bin and the like is not the test's */
const HOME_HC_DIRS = `usual_hc_dirs() { printf '%s\\n' "$HOME/.local/bin" "$HOME/.local/share/mise/shims" "$HOME/.nix-profile/bin" "$HOME/.cargo/bin"; }`;

export function installerSandbox(functions: readonly string[], prefix: string, constants: readonly string[] = []): Sandbox {
  const hidden = functions.includes("usual_hc_dirs") ? `${HOME_HC_DIRS}\n` : "";
  const prelude = `set -eu\n${[...CONSTANTS, ...constants].map(constant).join("\n")}\n${functions.map(fn).join("\n")}\n${hidden}`;
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const system = join(dir, "system");
  mkdirSync(system);
  const linked = new Set(["herdr", "herdr-core", "hc"]);
  for (const from of ["/usr/bin", "/bin"].filter((folder) => existsSync(folder))) {
    for (const name of readdirSync(from)) {
      if (linked.has(name) || !existsSync(join(from, name))) continue;
      linked.add(name);
      symlinkSync(join(from, name), join(system, name));
    }
  }
  return {
    pc: (tools = {}) => {
      const home = mkdtempSync(join(dir, "home-"));
      const bin = join(home, "tools");
      mkdirSync(bin);
      for (const [name, body] of Object.entries(tools)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return { home, bin, env: { HOME: home, PATH: `${bin}:${system}`, OVIS_RUNTIME: "", XDG_CONFIG_HOME: "", OVIS_HC_BIN: "", HC_SESSION: "", HC_SOCKET: "" } };
    },
    sh: (call, env, timeout = 20_000) => {
      const started = performance.now();
      const run = Bun.spawnSync(["/bin/sh", "-c", `${prelude}${call}`], { env, stdout: "pipe", stderr: "pipe", timeout });
      return { code: run.exitCode ?? -1, out: run.stdout.toString() + run.stderr.toString(), ms: performance.now() - started };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
