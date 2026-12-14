/**
 * OpenCode ships two TUIs and the scan follows the one the pane runs: `context.version` 2.x reads
 * the v2 shape, anything else (including no version) keeps v1. Upstream, pinned:
 * - v1.19.3 packages/tui/src/app.tsx (slashName entries), component/prompt/index.tsx (editor, skills,
 *   move), routes/session/index.tsx (undo, redo), feature-plugins/system/diff-viewer.tsx (diff);
 *   packages/opencode/src/command/index.ts at e3c4eb24 (init and review).
 * - v2.0.32 packages/tui/src/app.tsx at 843a6c51 (slash entries: open, clear, highlights, pair,
 *   reload, settings, update, restart), component/prompt/index.tsx (cd, worktrees), session-frame.tsx (terminal),
 *   feature-plugins/system/stats.tsx (stats), feature-plugins/prompt/btw.tsx (btw); move is gone.
 * - https://opencode.ai/v2/docs/skills/ and /commands/ for the v2 skill ids, @ trigger and directories.
 * `builtins` holds the names both versions share; a source has one static list, so the version-only ones
 * (the v1 and v2 additions) come from discover with their own provenance.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { CommandForm, SlashCommand } from "../../../packages/protocol/protocol.ts";
import type { AgentCommandSource } from "./index.ts";
import { ancestorsToRepoRoot, description, environRecord, MAX_WALK_FOLDERS, parseJsonc, readConfigText, readSkillText, walkSkills } from "./walk.ts";

const BUNDLED_DESCRIPTION = "Use ONLY when the user is editing or creating opencode's own configuration: opencode.json, opencode.jsonc, files under .opencode/, or files under ~/.config/opencode/. Also use when creating or fixing opencode agents, subagents, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring opencode itself.";
const DESCRIPTIONS = {
  exit: "Exit the app",
  init: "guided AGENTS.md setup",
  new: "New session", redo: "Redo",
  review: "review changes [commit|branch|pr], defaults to uncommitted",
  undo: "Undo previous message",
} as const;
const FORMS: Record<string, CommandForm[]> = {
  undo: [{ match: "bare", interaction: "none" }],
  redo: [{ match: "bare", interaction: "none" }],
};
const V1_PIN = "1.19.3";
const V2_PIN = "2.0.32";
type Builtin = { name: string; description: string; forms?: CommandForm[] };
const V1_BUILTINS: readonly Builtin[] = [
  { name: "compact", description: "Compact session" },
  { name: "move", description: "Move to another project dir" },
  { name: "update", description: "Update OpenCode" },
];
const V2_BUILTINS: readonly Builtin[] = [
  { name: "cd", description: "Change working directory" },
  { name: "clear", description: "Clear session" },
  { name: "compact", description: "Compact session" },
  { name: "highlights", description: "Show release highlights" },
  { name: "pair", description: "Pair device" },
  { name: "reload", description: "Reload configuration" },
  { name: "rename", description: "Rename session" },
  { name: "restart", description: "Restart service" },
  { name: "stats", description: "Usage statistics" },
  { name: "terminal", description: "New terminal" },
  { name: "update", description: "Update OpenCode" },
];
/**
 * Terminal-only builtins omitted from Chat, kept so discover() still filters the custom commands and skills they
 * shadow; like the extras, each version filters only the names its own TUI registers.
 */
const OMITTED_BUILTINS: readonly string[] = [
  "agents", "connect", "debug", "diff", "editor", "help", "mcps", "models", "sessions", "skills", "status", "themes",
  "variants", "copy", "export", "fork", "timeline",
];
const V1_OMITTED: readonly string[] = ["org", "rename", "thinking", "timestamps", "warp", "workspaces"];
const V2_OMITTED: readonly string[] = ["btw", "open", "plugins", "settings", "worktrees"];

/**
 * The names and aliases OpenCode 2.2.2's TUI runs itself before it asks its server (`argumentSlash` in
 * prompt/index.tsx; every `slash: { name, aliases }` of packages/tui/src at 098aa7fd). A server command of the same
 * name never runs from that TUI.
 */
const V2_TUI_COMMANDS = new Set([
  "agents", "btw", "cd", "clear", "compact", "connect", "copy", "debug", "diff", "editor", "exit", "quit", "q", "export",
  "fork", "help", "highlights", "mcps", "models", "new", "open", "projects", "project", "pair", "web", "plugins", "redo",
  "reload", "rename", "restart", "sessions", "resume", "continue", "settings", "skills", "stats", "status", "terminal",
  "themes", "timeline", "undo", "update", "usage", "variants", "thinking", "effort", "worktrees",
]);
export const openCodeTuiCommand = (name: string): boolean => V2_TUI_COMMANDS.has(name);

const majorMinor = (version: string): string => version.split(".").slice(0, 2).join(".");
const isV2 = (version: string | null | undefined): boolean => Number(/^(\d+)(?:\.|$)/.exec(version ?? "")?.[1] ?? 1) >= 2;
const canonical = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

function configCommands(path: string, source: "user" | "project", key: string): SlashCommand[] {
  try {
    // bounded and regular files only: a FIFO or a huge file here would hold the server's one thread
    const config: unknown = parseJsonc(readConfigText(path));
    if (typeof config !== "object" || config === null || !(key in config)) return [];
    const commands = (config as Record<string, unknown>)[key];
    if (typeof commands !== "object" || commands === null || Array.isArray(commands)) return [];
    return Object.entries(commands).flatMap(([name, value]): SlashCommand[] => {
      if (typeof value !== "object" || value === null || !("template" in value) || typeof value.template !== "string") return [];
      return [{ name, description: "description" in value && typeof value.description === "string" ? value.description : "", source }];
    });
  } catch { return []; }
}

export const MAX_COMMAND_FILES = 1024;

function commandFiles(root: string): { name: string; path: string }[] {
  const files: { name: string; path: string }[] = [];
  const ancestors = new Set<string>();
  let folders = 0;
  const visit = (directory: string): void => {
    // the link guard covers the current branch only: sibling links to shared folders make an acyclic
    // tree exponential, and this runs on the server's thread, so it shares the skill walk's bound
    if (++folders > MAX_WALK_FOLDERS) return;
    const real = canonical(directory);
    if (ancestors.has(real)) return;
    ancestors.add(real);
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        try {
          const target = statSync(path);
          if (files.length >= MAX_COMMAND_FILES) return;
          if (target.isDirectory()) visit(path);
          else if (target.isFile() && entry.name.endsWith(".md")) files.push({ name: relative(root, path).slice(0, -3).split(sep).join("/"), path });
        } catch { continue; }
      }
    } catch { } finally { ancestors.delete(real); }
  };
  visit(root);
  return files;
}

export const source: AgentCommandSource = {
  builtins: Object.keys(DESCRIPTIONS),
  descriptions: DESCRIPTIONS,
  forms: FORMS,
  pin: [V1_PIN, V2_PIN],
  discover(ctx) {
    const v2 = isV2(ctx.version);
    const env = environRecord(ctx.env);
    const config = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(ctx.home, ".config"), "opencode");
    const projects = ctx.cwd ? ancestorsToRepoRoot(ctx.cwd, ctx.home).reverse() : [];
    const commands = new Map<string, SlashCommand>();
    const directories: readonly (readonly [string, "user" | "project"])[] = [
      [config, "user"],
      ...projects.flatMap((directory): [string, "project"][] => [[directory, "project"], [join(directory, ".opencode"), "project"]]),
    ];
    const descriptions = new Map<string, string>();
    for (const [directory, source] of directories) {
      // File commands override config commands at the same root.
      for (const filename of ["opencode.json", "opencode.jsonc"]) {
        for (const command of configCommands(join(directory, filename), source, v2 ? "commands" : "command")) commands.set(command.name, command);
      }
      if (source === "project" && basename(directory) !== ".opencode") continue;
      // the singular directory is legacy in v2 and still read; the plural one wins a clash
      for (const kind of ["command", "commands"]) {
        for (const { name, path } of commandFiles(join(directory, kind))) {
          const id = canonical(path);
          let text = descriptions.get(id);
          if (text === undefined) {
            try { text = description(readSkillText(path)); } catch { continue; }
            descriptions.set(id, text);
          }
          commands.set(name, { name, description: text, source, id });
        }
      }
    }
    const skills = new Map<string, SlashCommand>([["customize-opencode", {
      name: "customize-opencode", description: BUNDLED_DESCRIPTION, source: "skill", origin: "bundled", ...(v2 ? { trigger: "@" as const } : {}),
    }]]);
    const disabled = (key: string) => env[key] === "1" || env[key] === "true";
    const external = !disabled("OPENCODE_DISABLE_EXTERNAL_SKILLS");
    // the Claude flags remove only the .claude roots; .agents stays
    const claude = external && !disabled("OPENCODE_DISABLE_CLAUDE_CODE_SKILLS") && !disabled("OPENCODE_DISABLE_CLAUDE_CODE");
    const roots: { path: string; origin: "user" | "project" }[] = [];
    if (external) {
      const kinds = [...(claude ? [".claude"] : []), ".agents"];
      const place = (directory: string, kind: string) => roots.push({ path: join(directory, kind, "skills"), origin: directory === ctx.home ? "user" : "project" });
      // v2 registers every .claude root before every .agents root; v1 goes directory by directory
      if (v2) for (const kind of kinds) for (const directory of [ctx.home, ...projects]) place(directory, kind);
      else for (const directory of [ctx.home, ...projects]) for (const kind of kinds) place(directory, kind);
    }
    for (const directory of [config, ...projects.map((directory) => join(directory, ".opencode"))]) {
      for (const kind of v2 ? ["skills"] : ["skill", "skills"]) roots.push({ path: join(directory, kind), origin: directory === config ? "user" : "project" });
    }
    for (const { path, origin } of roots) {
      for (const skill of walkSkills(path, { depth: "recursive", looseMarkdown: v2 ? "root" : "none", ignoreFiles: false, requireDescription: false })) {
        const text = skill.fields.description;
        if (v2) {
          // v2: the path names the skill; the frontmatter name is only a label and nothing is validated
          const id = basename(skill.path) !== "SKILL.md" ? basename(skill.path, ".md") : dirname(skill.path) === path ? "SKILL" : basename(dirname(skill.path));
          skills.set(id, { name: id, description: typeof text === "string" ? text.trim() : "", source: "skill", trigger: "@", origin, id: canonical(skill.path) });
          continue;
        }
        // v1 needs a string name that matches its directory; the description is optional
        const name = skill.fields.name;
        if (typeof name !== "string" || name !== basename(dirname(skill.path)) || name.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) ||
          (text !== undefined && typeof text !== "string") || (typeof text === "string" && text.length > 1024)) continue;
        skills.set(name, { name, description: typeof text === "string" ? text.trim() : "", source: "skill", origin, id: canonical(skill.path) });
      }
    }
    // Commands win over skills, including builtins; custom builtin overrides keep just one row.
    const pin = v2 ? V2_PIN : V1_PIN;
    const extras: SlashCommand[] = (v2 ? V2_BUILTINS : V1_BUILTINS).map(({ name, description, forms }) => ({
      name, description, source: "builtin", visibility: "offered", forms: forms ?? [{ match: "bare", interaction: "unknown" }],
      provenance: { transport: "static", verified: !!ctx.version && majorMinor(ctx.version) === majorMinor(pin) },
    }));
    const builtinNames = new Set<string>([...source.builtins, ...extras.map((row) => row.name), ...OMITTED_BUILTINS, ...(v2 ? V2_OMITTED : V1_OMITTED)]);
    return [
      ...extras,
      ...[...commands.values()].filter((command) => !builtinNames.has(command.name)),
      ...[...skills.values()].filter((skill) => v2 ? true : !commands.has(skill.name) && !builtinNames.has(skill.name)),
    ];
  },
};
