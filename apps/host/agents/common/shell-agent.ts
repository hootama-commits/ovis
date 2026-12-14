import { stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { PaneShell } from "../../platform/shell-quote.ts";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { loginPathProbe, type LoginPathProbe, type LoginPathResult, type LoginShellOptions } from "../../platform/login-shell.ts";
import { AGENT_CATALOG } from "../../../../packages/protocol/agent-catalog.ts";

/** The agents' fixed names (the catalog's binaries) an interactive shell is asked for an alias of (#3727). */
const CATALOG_NAMES = [...new Set(AGENT_CATALOG.flatMap((entry) => entry.detect.binaries))];

/**
 * Set in the environment of every shell agentPathProbe runs: a profile line that starts something
 * that outlives the shell (`eval "$(ssh-agent -s)"`, `tmux new -d`) can skip it there:
 * `[ -n "$OVIS_PATH_PROBE" ] || eval "$(ssh-agent -s)"`.
 */
export const PATH_PROBE_MARKER = "OVIS_PATH_PROBE";

function shellProfiles(shell: string, env: Record<string, string | undefined>): string[] {
  const home = userHome(env);
  const files = (dir: string, names: readonly string[]): string[] => isAbsolute(dir) ? names.map((name) => join(dir, name)) : [];
  switch (basename(shell)) {
    case "zsh":
      return files(env["ZDOTDIR"] || home, [".zshenv", ".zprofile", ".zshrc", ".zlogin"]);
    case "bash":
      return files(home, [".bash_profile", ".bash_login", ".profile", ".bashrc"]);
    case "fish": {
      const config = env["XDG_CONFIG_HOME"];
      return files(config && isAbsolute(config) ? config : isAbsolute(home) ? join(home, ".config") : "", [
        "fish/config.fish", "fish/fish_variables", "fish/conf.d",
      ]);
    }
    default:
      return files(home, [".profile"]);
  }
}

/**
 * How long the interactive shell may take: a .zshrc that loads nvm, Oh My Zsh or conda often takes
 * over the plain login shell's 2 s, the more so while a Mac is still starting its apps.
 */
export const INTERACTIVE_TIMEOUT_MS = 10_000;

/**
 * The PATH a pane's shell starts an agent from: that of an interactive login shell (`-l -i -c`), which
 * also reads what only an interactive shell reads (zsh's .zshrc, where installers and nvm add their
 * folders), then the plain login shell's folders it does not name. A run that read no PATH is run
 * again behind a lookup that comes `rereadGapMs` or more after it ended, which gets the miss at once:
 * a slow first start must not hide the agents only .zshrc names until the server restarts, and a
 * .zshrc that is always slow must not hold every lookup up.
 */
export function agentPathProbe(options: LoginShellOptions & { rereadGapMs?: number; aliases?: readonly string[] }): LoginPathProbe & { reread: () => void; problem: () => string | null } {
  const env: Record<string, string | undefined> = { ...(options.env ?? process.env), [PATH_PROBE_MARKER]: "1" };
  // an alias is set where a pane's shell reads it, the interactive shell's profile (.zshrc, .bashrc)
  const interactive = loginPathProbe({ ...options, env, interactive: true, timeoutMs: options.timeoutMs ?? INTERACTIVE_TIMEOUT_MS, aliases: options.aliases ?? CATALOG_NAMES });
  const login = loginPathProbe({ ...options, env, aliases: [] });
  const gapMs = options.rereadGapMs ?? REREAD_GAP_MS;
  const profiles = shellProfiles(options.shell, env);
  const mtimes = new Map<string, number | null>();
  let revision = 0;
  let checking: Promise<number> | null = null;
  const profileRevision = (): Promise<number> => {
    if (checking !== null) return checking;
    const { promise, resolve } = Promise.withResolvers<number>();
    // A slow home mount must not hold up PATH lookup or queue up more stat calls.
    const timer = setTimeout(() => resolve(revision), 500);
    checking = promise;
    void Promise.all(profiles.map(async (file) => {
      let mtime: number | null;
      try { mtime = (await stat(file)).mtimeMs; }
      catch (error) {
        if ((error instanceof Error && "code" in error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) mtime = null;
        else return; // an I/O failure is not evidence the file disappeared
      }
      const previous = mtimes.get(file);
      if (previous !== undefined && previous !== mtime) revision++;
      mtimes.set(file, mtime);
    })).then(() => {
      clearTimeout(timer);
      checking = null;
      resolve(revision);
    });
    return promise;
  };
  let kept: LoginPathResult | null = null;
  let reading: Promise<LoginPathResult> | null = null;
  let queued: Promise<LoginPathResult> | null = null;
  let stale = false;
  let startedAt = -Infinity;
  let endedAt = -Infinity;
  let readRevision = -1;
  let logged: string | null = null;
  const rc = (signal: AbortSignal, wanted: number | null, reread: boolean): Promise<LoginPathResult> => {
    if (reread || (wanted !== null && readRevision !== -1 && wanted > readRevision)) {
      if (queued !== null) return queued;
      const run: Promise<LoginPathResult> = (reading ?? Promise.resolve()).then(async () => {
        const wait = startedAt + gapMs - Date.now();
        // fixed wait: the gap is a rate limit on running the user's .zshrc, not a wait for a condition
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        if (queued === run) queued = null;
        return start(signal);
      });
      queued = run;
      return run;
    }
    if (queued !== null) return queued;
    if (kept !== null && kept.path === null) {
      if (reading === null && Date.now() >= endedAt + gapMs) void start(signal);
      return Promise.resolve(kept);
    }
    if (reading !== null) return reading;
    if (kept !== null) return Promise.resolve(kept);
    if (wanted === null) {
      // Passive lookups may populate a cold cache, but never rerun a profile on an edit.
      reading = profileRevision().then(() => start(signal));
      return reading;
    }
    return start(signal);
  };
  const start = (signal: AbortSignal): Promise<LoginPathResult> => {
    // Compare with the revision at start, not at finish: the shell may already have read an edited file.
    readRevision = revision;
    startedAt = Date.now();
    const run = interactive(signal).then((result) => {
      endedAt = Date.now();
      if (signal.aborted) { stale = true; return result; }
      kept = result;
      const reason = result.path === null ? result.reason : null;
      if (reason !== null && reason !== logged) console.warn(`agents: interactive shell PATH not read (${reason}); agents only it puts on PATH are not offered`);
      if (reason === null && logged !== null) console.log("agents: interactive shell PATH read after an earlier miss");
      logged = reason;
      return result;
    }).finally(() => { if (reading === run) reading = null; });
    reading = run;
    return run;
  };
  const probe = async (signal: AbortSignal, wanted?: number | null): Promise<LoginPathResult> => {
    const reread = wanted !== null && stale;
    if (reread) stale = false;
    const interactivePath = wanted === undefined ? profileRevision().then((value) => rc(signal, value, reread)) : rc(signal, wanted, reread);
    const [shown, plain] = await Promise.all([interactivePath, login(signal)]);
    if (shown.path === null && plain.path === null) return { path: null, reason: `${plain.reason}; interactive: ${shown.reason}` };
    const named = new Set<string>();
    const path = [shown.path, plain.path].flatMap((part) => part?.split(":") ?? []).filter((dir) => !named.has(dir) && named.add(dir)).join(":");
    return shown.path !== null && shown.aliases !== undefined ? { path, aliases: shown.aliases } : { path };
  };
  return Object.assign(probe, {
    profileRevision,
    reread: () => { stale = true; },
    problem: () => kept !== null && kept.path === null ? kept.reason : null,
  });
}

export const REREAD_GAP_MS = 5_000;

let sharedProbe: { shell: string; probe: LoginPathProbe } | null = null;
export function defaultAgentPathProbe(shell: string): LoginPathProbe {
  if (sharedProbe?.shell !== shell) sharedProbe = { shell, probe: agentPathProbe({ shell }) };
  return sharedProbe.probe;
}

export function paneShell(argv0: string): PaneShell {
  const name = argv0.split(/[\\/]/).pop()!.toLowerCase();
  if (name === "powershell.exe" || name === "pwsh.exe" || name === "powershell" || name === "pwsh") return "powershell";
  if (name === "cmd.exe") return "cmd";
  return "posix";
}
