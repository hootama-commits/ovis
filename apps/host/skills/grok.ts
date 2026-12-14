import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { AgentCommandSource } from "./index.ts";
import { canonicalFile, description, environValue, readFrontmatter, walkSkills } from "./walk.ts";
import type { SlashCommand } from "../../../packages/protocol/protocol.ts";

/**
 * Grok 1.0.62 catalog, based on the pinned xai-org/grok-build sources.
 * https://github.com/xai-org/grok-build/tree/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/
 * crates/codegen/xai-grok-pager/src/slash/commands and
 * crates/codegen/xai-grok-shell/src/session/slash_commands.rs
 * (documented at crates/codegen/xai-grok-pager/docs/user-guide/{04-slash-commands,08-skills}.md).
 * We do not run Grok to inspect or verify the documented behavior.
 */
interface GrokCommand {
  readonly description: string;
  /** Mirrors SlashCommand::visible() == false. */
  readonly hidden?: true;
  /** Mirrors LISTED_IN_COMPLETIONS == cfg!(debug_assertions); false in the pinned release CLI. */
  readonly releaseHidden?: true;
}

/** Chat-usable Grok 1.0.62 builtins (plus hidden commands for suppression); pager-only commands are omitted from Chat. */
const GROK_COMMANDS: Readonly<Record<string, GrokCommand>> = {
  resume: { description: "Resume a previous session" },
  gboom: { description: "Hidden easter egg", hidden: true },
  debug: { description: "Toggle debug overlays", releaseHidden: true },
  "hooks-trust": { description: "Trust this project for hook execution", hidden: true },
  "hooks-list": { description: "Show hooks loaded in this session", hidden: true },
  "hooks-add": { description: "Add a custom hook file or directory", hidden: true },
  "hooks-remove": { description: "Remove a custom hook file or directory path", hidden: true },
  "hooks-untrust": { description: "Remove trust for the current project", hidden: true },
  "reload-plugins": { description: "Reload plugins from disk (alias for /plugins reload)", hidden: true },
  "deep-research": { description: "Research with bounded parallel agents, cross-check evidence, and write a cited report" },
  goal: { description: "Set, manage, or check an autonomous goal" },
};

/** All Grok 1.0.62 builtin and alias names, used by discover() to namespace colliding skills. */
const ALL_GROK_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(GROK_COMMANDS),
  "tutorial", "tour", "onboarding", "settings", "config", "preferences", "prefs", "dashboard", "agents-dashboard",
  "sessions", "workflows", "hooks", "plugins", "plugin", "marketplace", "skills", "btw", "voice", "new", "clear",
  "effort", "context-window", "model", "m", "context", "compact", "fork", "loop", "plan", "view-plan", "show-plan",
  "plan-view", "remember", "memory", "mem", "flush", "dream", "recap", "summarize", "rewind", "undo", "jump",
  "expand", "edit-prompt", "queue", "session-info", "status", "info", "share", "rename", "title", "history",
  "transcript", "log", "export", "copy", "find", "usage", "cost", "tasks", "mcps", "workflow", "personas",
  "config-agents", "agents", "theme", "t", "auto", "always-approve", "yolo", "vim-mode", "multiline", "ml",
  "compact-mode", "timestamps", "toggle-mouse-reporting", "timeline", "cd", "imagine", "imagine-video", "docs",
  "howto", "guides", "release-notes", "changelog", "announcements", "feedback", "privacy", "doctor", "terminal-setup",
  "terminal-check", "terminal-info", "import-claude", "login", "logout", "home", "welcome", "delete", "help",
  "quit", "exit", "minimal", "fullscreen", "full",
]);

const GROK_DESCRIPTIONS = Object.fromEntries(Object.entries(GROK_COMMANDS).map(([name, command]) => [name, command.description]));
// Catalog the pinned official release build. Per-command flags above copy the pager modules'
// `visible()` and release-profile gate rather than a separately maintained hidden-name set.
const RELEASE_BUILD = true;
const GROK_AGENT_HIDDEN = Object.entries(GROK_COMMANDS)
  .filter(([, command]) => command.hidden || (RELEASE_BUILD && command.releaseHidden))
  .map(([name]) => name);

function absolute(path: unknown, home: string): string | null {
  if (typeof path !== "string") return null;
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path.startsWith("/") ? resolve(path) : null;
}

function skillsTable(configDir: string, home: string): { paths: string[]; ignore: string[] } {
  try {
    const table = (Bun.TOML.parse(readFileSync(join(configDir, "config.toml"), "utf8")) as { skills?: { paths?: unknown; ignore?: unknown } }).skills;
    const list = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap((entry) => absolute(entry, home) ?? []) : []);
    return { paths: list(table?.paths), ignore: list(table?.ignore) };
  } catch { return { paths: [], ignore: [] }; }
}

interface Root {
  readonly path: string;
  readonly origin: NonNullable<SlashCommand["origin"]>;
  readonly scope: string;
  readonly commands: boolean;
}

function pluginRoots(root: string, installed: boolean): Root[] {
  const result: Root[] = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (statSync(path).isDirectory()) result.push({ path: join(path, "skills"), origin: "plugin", scope: entry.name, commands: false });
    }
  } catch {}
  if (installed) {
    try {
      const plugins = (JSON.parse(readFileSync(join(root, "installed_plugins.json"), "utf8")) as {
        plugins?: Record<string, Array<{ installPath?: unknown }>>;
      }).plugins ?? {};
      for (const [name, versions] of Object.entries(plugins)) {
        for (const version of versions) {
          if (typeof version.installPath === "string") result.push({
            path: join(version.installPath, "skills"), origin: "plugin", scope: name.split("@")[0]!, commands: false,
          });
        }
      }
    } catch {}
  }
  return result;
}

/** Grok's legacy command roots contain flat markdown files, not SKILL.md directories. */
function legacyCommands(root: string, origin: Root["origin"]): SlashCommand[] {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".md")) return [];
    const path = join(root, entry.name);
    try {
      return [{
        name: entry.name.slice(0, -3),
        description: readFileSync(path, "utf8").trim().split(/\r?\n/).find((line) => line.trim()) ?? "",
        source: origin === "plugin" ? "plugin" : origin === "user" ? "user" : "project",
        origin,
        id: canonicalFile(path),
      }];
    } catch { return []; }
  });
}

export const source: AgentCommandSource = {
  builtins: Object.keys(GROK_DESCRIPTIONS),
  descriptions: GROK_DESCRIPTIONS,
  pin: "1.0.62",
  agentHidden: GROK_AGENT_HIDDEN,
  discover({ home, cwd, repoRoot, env }) {
    const grokHome = absolute(environValue(env, "GROK_HOME"), home) ?? join(home, ".grok");
    const cursorEnabled = environValue(env, "GROK_CURSOR_SKILLS_ENABLED") !== "false";
    const claudeEnabled = environValue(env, "GROK_CLAUDE_SKILLS_ENABLED") !== "false";
    const { paths, ignore } = skillsTable(grokHome, home);
    const directories: string[] = [];
    if (cwd) {
      const repo = resolve(repoRoot ?? cwd);
      for (let directory = resolve(cwd); ; directory = dirname(directory)) {
        directories.push(directory);
        if (directory === repo || directory === dirname(directory)) break;
      }
    }
    const tiers = [...new Set(directories)];
    const roots: Root[] = [];
    const add = (path: string, scope: string, origin: Root["origin"], commands = false): void => {
      roots.push({ path, scope, origin, commands });
    };

    for (const [index, directory] of tiers.entries()) {
      const local = index === 0;
      const repo = repoRoot != null && directory === resolve(repoRoot);
      const scope = local ? "local" : repo ? "repo" : "local";
      add(join(directory, ".grok", "skills"), scope, "project");
      add(join(directory, ".grok", "commands"), scope, "project", true);
      add(join(directory, ".agents", "skills"), scope, "project");
      add(join(directory, ".agents", "commands"), scope, "project", true);
      if (claudeEnabled) {
        add(join(directory, ".claude", "skills"), scope, "project");
        add(join(directory, ".claude", "commands"), scope, "project", true);
      }
      if (cursorEnabled) add(join(directory, ".cursor", "skills"), scope, "project");
    }
    add(join(grokHome, "skills"), "user", "user");
    add(join(grokHome, "commands"), "user", "user", true);
    if (claudeEnabled) {
      add(join(home, ".claude", "skills"), "user", "user");
      add(join(home, ".claude", "commands"), "user", "user", true);
    }
    if (cursorEnabled) add(join(home, ".cursor", "skills"), "user", "user");
    add(join(home, ".agents", "skills"), "user", "user");
    add(join(home, ".agents", "commands"), "user", "user", true);
    for (const path of paths) add(path, "user", "user");
    add(join(grokHome, "bundled", "skills"), "bundled", "bundled");
    for (const directory of tiers) {
      roots.push(...pluginRoots(join(directory, ".grok", "plugins"), false));
      roots.push(...pluginRoots(join(directory, ".claude", "plugins"), false));
    }
    roots.push(...pluginRoots(join(grokHome, "plugins"), false));
    roots.push(...pluginRoots(join(home, ".claude", "plugins"), true));

    const candidates: Array<{ key: string; scope: string; row: SlashCommand }> = [];
    const addCandidate = (key: string, scope: string, row: SlashCommand): void => {
      candidates.push({ key, scope, row });
    };
    for (const root of roots) {
      if (root.commands) {
        for (const command of legacyCommands(root.path, root.origin)) {
          if (!ignore.some((path) => resolve(path) === resolve(root.path))) {
            addCandidate(command.name, root.scope, command);
          }
        }
        continue;
      }
      let rootIsFile = false;
      try { rootIsFile = statSync(root.path).isFile(); } catch {}
      const skills = rootIsFile
        ? (() => {
          const fields = readFrontmatter(root.path);
          if (!fields || typeof fields.description !== "string" || !fields.description.trim()) return [];
          const name = typeof fields.name === "string" && fields.name.trim() ? fields.name : basename(dirname(root.path));
          return [{ name, description: description(readFileSync(root.path, "utf8")), path: root.path, fields, id: canonicalFile(root.path) }];
        })()
        : walkSkills(root.path, { depth: "recursive", looseMarkdown: "none", ignoreFiles: false, requireDescription: true });
      for (const skill of skills) {
        if (skill.fields["user-invocable"] === false) continue;
        const directory = dirname(skill.path);
        if (ignore.some((path) => directory === path || directory.startsWith(path + sep))) continue;
        addCandidate(skill.name, root.scope, {
          name: skill.name,
          description: skill.description,
          source: "skill",
          origin: root.origin,
          id: skill.id,
        });
      }
    }
    const grouped = new Map<string, typeof candidates>();
    for (const candidate of candidates) grouped.set(candidate.key, [...(grouped.get(candidate.key) ?? []), candidate]);
    const result: SlashCommand[] = [];
    for (const [key, rows] of grouped) {
      // a same-named local, repo or user skill overrides the bundled copy; a plugin skill overrides
      // nothing and keeps its plugin:name, so only native skills contest the bare name
      const overridden = rows.some((candidate) => candidate.scope !== "bundled" && candidate.row.origin !== "plugin");
      const scopes = new Map<string, (typeof rows)[number]>();
      for (const candidate of rows) if (!scopes.has(candidate.scope) && !(overridden && candidate.scope === "bundled")) scopes.set(candidate.scope, candidate);
      const native = [...scopes.values()].filter((candidate) => candidate.row.origin !== "plugin").length;
      const collision = native > 1 || ALL_GROK_NAMES.has(key);
      for (const [scope, candidate] of scopes) {
        const name = `${scope}:${key}`;
        result.push({ ...candidate.row, name: collision || candidate.row.origin === "plugin" ? name : key });
      }
    }
    return result;
  },
};
