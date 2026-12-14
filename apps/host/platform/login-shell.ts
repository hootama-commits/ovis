import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { userHome } from "../../../packages/protocol/user-home.ts";
import { COMPILED } from "./entries.ts";

export const isExecutableFile = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
};

const LOGIN_PATH_START = "__OVIS_LOGIN_PATH__";
const LOGIN_PATH_END = "__OVIS_LOGIN_PATH_END__";
/** The fixed text the login shell runs: no request's kind or argument is ever part of it. printenv prints PATH joined by `:` in fish too. */
const LOGIN_PATH_SCRIPT = `printf '\\n%s\\n' ${LOGIN_PATH_START}; printenv PATH; printf '%s\\n' ${LOGIN_PATH_END}`;
const ALIASES_START = "__OVIS_ALIASES__";
const ALIASES_END = "__OVIS_ALIASES_END__";
const ALIAS_NAME = "__OVIS_ALIAS__";
/**
 * What zsh's or bash's `alias` builtin prints for each fixed name, which only prints the alias and runs nothing.
 * `|| true`: a missing alias fails, which a profile's `set -e` would make the whole run fail.
 */
const aliasScript = (names: readonly string[]): string =>
  `printf '%s\\n' ${ALIASES_START}; ${names.map((name) => `printf '%s\\n' '${ALIAS_NAME} ${name}'; alias ${name} || true; `).join("")}printf '%s\\n' ${ALIASES_END}`;
const LOGIN_ENV_START = "__OVIS_LOGIN_ENV__";
const LOGIN_ENV_END = "__OVIS_LOGIN_ENV_END__";
/**
 * The same for the whole environment, printed as JSON by this server's own runtime: `env` prints one
 * `NAME=value` per line, which a value holding a newline or an exported bash function
 * (`BASH_FUNC_f%%=() {…`) cannot be read back from. It reads no .env and no bunfig.toml (whose
 * preload would run in the home folder it starts in). Single quotes read the same in fish. The compiled
 * binary is Bun only with BUN_BE_BUN set, through `env`: csh and fish before 3.1 take no `NAME=value command`.
 */
const loginEnvScript = (runtime: string): string =>
  `printf '\\n%s\\n' ${LOGIN_ENV_START}; ${COMPILED ? "env BUN_BE_BUN=1 " : ""}'${runtime}' --no-env-file --config=/dev/null -e 'process.stdout.write(JSON.stringify(process.env))'; printf '\\n%s\\n' ${LOGIN_ENV_END}`;

export function loginShell(env: Record<string, string | undefined> = process.env): string | null {
  let account: string | null = null;
  try { account = userInfo().shell; } catch { }
  for (const shell of [env["SHELL"], account]) if (shell && isAbsolute(shell) && isExecutableFile(shell)) return shell;
  return null;
}

export function parseLoginPath(output: string): string | null {
  const lines = output.split(/\r?\n/);
  const start = lines.lastIndexOf(LOGIN_PATH_START);
  if (start === -1 || lines[start + 2] !== LOGIN_PATH_END) return null;
  const path = lines[start + 1]!.trim();
  return path === "" ? null : path;
}

/**
 * The path each name's alias expands to, as zsh (`claude=…`) or bash (`alias claude='…'`) printed it between the
 * markers, kept only where that is one plain absolute word or one under `~/`, read in `home`: an alias with
 * arguments, a variable or anything else a shell would expand is no path.
 */
export function parseLoginAliases(output: string, home: string): Record<string, string> {
  const lines = output.split(/\r?\n/);
  const start = lines.lastIndexOf(ALIASES_START);
  const end = lines.lastIndexOf(ALIASES_END);
  const aliases: Record<string, string> = {};
  if (start === -1 || end < start) return aliases;
  let name: string | null = null;
  for (const line of lines.slice(start + 1, end)) {
    if (line.startsWith(`${ALIAS_NAME} `)) { name = line.slice(ALIAS_NAME.length + 1); continue; }
    const printed = /^(?:alias )?([^=]+)=(.*)$/.exec(line);
    if (name === null || printed?.[1] !== name || Object.hasOwn(aliases, name)) continue;
    const word = /^'([^']*)'$/.exec(printed[2]!)?.[1] ?? printed[2]!;
    if (!/^~?\/[\w./+@%,:-]*$/.test(word)) continue;
    if (word.startsWith("/")) aliases[name] = word;
    else if (isAbsolute(home)) aliases[name] = join(home, word.slice(2));
  }
  return aliases;
}

/**
 * The variables the probe printed as JSON between its markers, those named as a shell variable can
 * be (an exported bash function's `BASH_FUNC_f%%` is not one); null when there is no such object.
 */
export function parseLoginEnv(output: string): Record<string, string> | null {
  const start = output.lastIndexOf(`\n${LOGIN_ENV_START}\n`);
  const end = output.lastIndexOf(`\n${LOGIN_ENV_END}\n`);
  if (start === -1 || end < start) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(output.slice(start + LOGIN_ENV_START.length + 2, end)); } catch { return null; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[0])));
}

/** `aliases`: the interactive shell's, of the agents' fixed names, when it has any (parseLoginAliases). */
export type LoginPathResult = { path: string; aliases?: Record<string, string> } | { path: null; reason: string };

export interface LoginPathProbe {
  (signal: AbortSignal, profileRevision?: number | null): Promise<LoginPathResult>;
  profileRevision?: () => Promise<number>;
  reread?: () => void;
  problem?: () => string | null;
}

/**
 * A shell SIGKILL cannot end (blocked in the kernel, say on a hung home) is answered for `graceMs`
 * after the kill and reaped when it exits.
 */
export function loginPathProbe(options: LoginShellOptions & { aliases?: readonly string[] }): LoginPathProbe {
  // only zsh and bash: fish and csh print an alias another way, and an older fish cannot read `||`
  const names = ["zsh", "bash"].includes(basename(options.shell)) ? (options.aliases ?? []).filter((name) => /^[a-z0-9][a-z0-9._-]*$/i.test(name)) : [];
  const home = userHome(options.env ?? process.env);
  const probe = loginShellProbe(options, names.length === 0 ? LOGIN_PATH_SCRIPT : `${LOGIN_PATH_SCRIPT}; ${aliasScript(names)}`, (output) => {
    const path = parseLoginPath(output);
    return path === null ? null : { path, aliases: parseLoginAliases(output, home) };
  }, "PATH");
  return async (signal) => {
    const result = await probe(signal);
    if (result.value === null) return { path: null, reason: result.reason };
    const { path, aliases } = result.value;
    return Object.keys(aliases).length === 0 ? { path } : { path, aliases };
  };
}

export function loginEnvProbe(options: LoginShellOptions, runtime: string = process.execPath): (signal: AbortSignal) => Promise<{ value: Record<string, string> } | { value: null; reason: string }> {
  if (runtime.includes("'")) return async () => ({ value: null, reason: `${runtime} cannot be quoted for the login shell` });
  return loginShellProbe({ maxBytes: 256 * 1024, ...options }, loginEnvScript(runtime), parseLoginEnv, "environment");
}

export interface LoginShellOptions { shell: string; env?: Record<string, string | undefined>; cwd?: string; timeoutMs?: number; maxBytes?: number; graceMs?: number; interactive?: boolean }

function loginShellProbe<T>(options: LoginShellOptions, script: string, read: (output: string) => T | null, what: string): (signal: AbortSignal) => Promise<{ value: T } | { value: null; reason: string }> {
  const { shell, env = process.env, cwd, timeoutMs = 2000, maxBytes = 64 * 1024, graceMs = 500, interactive = false } = options;
  type Result = { value: T } | { value: null; reason: string };
  return (signal) => new Promise<Result>((resolve) => {
    if (signal.aborted) { resolve({ value: null, reason: "stopped" }); return; }
    const child = spawn(shell, interactive ? ["-l", "-i", "-c", script] : ["-l", "-c", script], { env, ...(cwd ? { cwd } : {}), stdio: ["ignore", "pipe", "pipe"], detached: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: string | null = null;
    let exited = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const done = (result: Result): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal.removeEventListener("abort", stopped);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(result);
    };
    const answer = (): void => {
      const value = read(Buffer.concat(chunks).toString("utf8"));
      done(value === null ? { value: null, reason: `${shell} -l printed no ${what} between its markers` } : { value });
    };
    const kill = (reason: string): void => {
      if (failure !== null) return;
      failure = `${shell} -l ${reason}`;
      if (exited) { done({ value: null, reason: failure }); return; }
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      // the answer never waits on an exit SIGKILL may not bring; the exit handler still reaps it
      const killed = failure;
      grace = setTimeout(() => done({ value: null, reason: `${killed}, and did not end after SIGKILL` }), graceMs);
    };
    const stopped = (): void => kill("was stopped");
    const timer = setTimeout(() => kill(`timed out after ${timeoutMs} ms`), timeoutMs);
    signal.addEventListener("abort", stopped, { once: true });
    const count = (chunk: Buffer): boolean => {
      bytes += chunk.length;
      if (bytes > maxBytes) kill(`printed over ${maxBytes} bytes`);
      return failure === null;
    };
    child.stdout!.on("data", (chunk: Buffer) => { if (count(chunk)) chunks.push(chunk); });
    child.stderr!.on("data", count);
    // a shell that cannot be run never exits: its error is the answer
    child.on("error", (error: NodeJS.ErrnoException) => done({ value: null, reason: `${shell} could not run: ${error.code ?? error.message}` }));
    child.on("exit", (code, exitSignal) => {
      exited = true;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { }
      if (failure !== null) { done({ value: null, reason: failure }); return; }
      if (code !== 0) { done({ value: null, reason: `${shell} -l ended with ${code === null ? exitSignal : `exit ${code}`}` }); return; }
      // stdout may still hold output at exit: it is read until close, bounded, as a process outside
      // the group (one the profile moved to a session of its own) may keep the pipe open
      grace = setTimeout(answer, graceMs);
    });
    child.on("close", () => { if (exited && failure === null) answer(); });
  });
}
