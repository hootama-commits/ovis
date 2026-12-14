import { expect, it } from "bun:test";
import { join } from "node:path";
import { startedByThisPlugin } from "../apps/cli/plugin.ts";
import { windowsArgv } from "../apps/host/platform/windows-processes.ts";

// After herdr plugin update moves a plugin from source to the compiled server (apps/cli/plugin-launch.ts), Stop runs as
// the binary while the server running is Bun's apps/host/managed.ts, and the other way round: each form must recognise
// the other's server as this plugin's, and nothing else.
const checkout = join(import.meta.dir, "..", "plugin checkout");
const env = { OVIS_PLUGIN_CHECKOUT: checkout };
const bun = process.platform === "win32" ? "C:\\Users\\me\\.bun\\bin\\bun.exe" : "/home/me/.bun/bin/bun";
const binary = join(checkout, ".ovis", "server", "releases", "0.5.4-abcd", process.platform === "win32" ? "ovis-server.exe" : "ovis-server");

it("knows the source form's server and the binary's as this plugin's", () => {
  for (const host of ["server", "apps/host"]) {
    expect(startedByThisPlugin(bun, [bun, join(checkout, host, "managed.ts")], env)).toBe(true);
  }
  expect(startedByThisPlugin(binary, [binary, "managed"], env)).toBe(true);
});

it("knows the Rust launcher running either form's launch plan as this plugin's", () => {
  const launcher = join(checkout, "bin", process.platform === "win32" ? "ovis-launcher.exe" : "ovis-launcher");
  for (const host of ["server", "apps/host"]) {
    expect(startedByThisPlugin(launcher, [launcher, bun, join(checkout, host, "launch-plan.ts")], env)).toBe(true);
  }
  expect(startedByThisPlugin(launcher, [launcher, binary, "launch-plan"], env)).toBe(true);
  expect(startedByThisPlugin(launcher, [launcher, binary, "serve"], env)).toBe(false);
  expect(startedByThisPlugin(launcher, [launcher, bun, join(checkout, "server", "managed.ts")], env)).toBe(false);
  expect(startedByThisPlugin(launcher, [launcher], env)).toBe(false);
  const other = join(import.meta.dir, "..", "other", "server", "launch-plan.ts");
  expect(startedByThisPlugin(launcher, [launcher, bun, other], env)).toBe(false);
});

it("recognizes only this checkout's serving or plugin-start command line across the Windows layout change", () => {
  const matches = (relative: string, command = "", base = checkout, executable = bun) => startedByThisPlugin(executable,
    windowsArgv(`"${executable}" "${join(base, relative)}"${command ? ` ${command}` : ""}`), env);
  for (const dir of ["server", "apps/host"]) {
    for (const name of ["managed.ts", "index.ts"]) {
      expect(matches(`${dir}/${name}`)).toBe(true);
      expect(matches(`${dir}/${name}`, "", checkout + "-other")).toBe(false);
    }
  }
  for (const dir of ["scripts", "apps/cli"]) {
    for (const name of ["plugin.ts", "plugin-launch.ts"]) {
      expect(matches(`${dir}/${name}`, "start")).toBe(true);
      for (const other of ["", "stop", "status", "install", "phone-setup"]) expect(matches(`${dir}/${name}`, other)).toBe(false);
      expect(matches(`${dir}/${name}`, "start", checkout + "-other")).toBe(false);
      expect(matches(`${dir}/${name}`, "start", checkout, "other.exe")).toBe(false);
    }
    expect(matches(`${dir}/plugin-link.ts`, "start")).toBe(false);
  }
});

it("takes nothing else for it: another program, another entry, another checkout's binary", () => {
  expect(startedByThisPlugin("/usr/bin/python3", ["/usr/bin/python3", join(checkout, "server", "managed.ts")], env)).toBe(false);
  expect(startedByThisPlugin(binary, [binary, "serve"], env)).toBe(false);
  const elsewhere = join(import.meta.dir, "..", "other", ".ovis", "server", "releases", "x", "ovis-server");
  expect(startedByThisPlugin(elsewhere, [elsewhere, "managed"], env)).toBe(false);
  expect(startedByThisPlugin(bun, [bun, join(checkout, "server", "managed.ts")], {})).toBe(false);
});
