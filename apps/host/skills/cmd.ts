import { join, resolve } from "node:path";
import type { AgentCommandContext, AgentCommandSource } from "./index.ts";
import {
  ancestorsToRepoRoot, BARE_NONE, createWalkBudget, customCommandSteps, expandHome, formMap, plainObject,
  readSkillText, stringList, walkSkillSteps,
} from "./walk.ts";
import type { WalkBudget } from "./walk.ts";
import type { CommandForm, SlashCommand } from "../../../packages/protocol/protocol.ts";

/** Full Command Code 1.84.0 builtin + alias set, used by discover() to prefix shadowed skills with `skill:`. */
const ALL_BUILTIN_NAMES: readonly string[] = [
  "init", "import", "goal", "memory", "resume", "fork", "worktree", "clone", "rename", "name", "rewind", "tree",
  "clear", "theme", "language", "share", "unshare", "taste", "learn-taste", "skills", "agents", "design", "mcp",
  "model", "effort", "connect", "compact", "compact-mode", "config", "context", "ide", "terminal-setup", "login",
  "logout", "learn", "feedback", "trace", "session-file", "copy", "export", "changelog", "hotkeys", "todos", "loop",
  "rc", "plan", "mode", "mode:default", "mode:accept-edits", "mode:plan", "plans", "plan-review", "review",
  "pr-comments", "add-dir", "status", "statusline", "usage", "upgrade", "extra", "update", "reload", "mods", "help",
  "exit", "new", "sessions", "quit", "issue", "courses",
];

const descriptions: Readonly<Record<string, string>> = {
  init: "Initialize AGENTS.md for this project",
  import: "Import your setup (skills, agents, commands, MCP, memory) from another coding agent",
  goal: "Set an objective for the agent to work towards",
  resume: "Resume a past conversation",
  fork: "Fork the conversation into a new session",
  worktree: "Create, list, or switch isolated git worktrees",
  clone: "Clone the current branch into a new session and switch to it",
  rename: "Rename the current session",
  name: "Alias of /rename; bare /name shows the current name",
  clear: "Start a new session with empty context; previous stays on disk, resumable with /resume",
  theme: "Switch themes; `auto` matches your terminal background",
  language: "Switch the interface language (English / 简体中文)",
  model: "Switch between Command Code models",
  effort: "Set reasoning effort for the current model",
  compact: "Compact the conversation history",
  "session-file": "Show the current session id and path to the on-disk session file",
  export: "Export session — /export [html|jsonl|md] or a file path",
  loop: "Re-run a task on fixed intervals, or let the agent pace itself",
  rc: "Remote-control this session from Telegram or Discord",
  plan: "Enter plan mode; /plan <task> plans that task",
  mode: "Show or switch the permission mode — /mode [default|accept-edits|plan]",
  "mode:default": "Switch to default mode (prompt before edits/commands)",
  "mode:accept-edits": "Switch to accept edits mode (accept edits automatically)",
  "mode:plan": "Switch to plan mode (read-only, no side effects)",
  review: "Review a pull request (optional PR number)",
  "add-dir": "Manage additional directory scope",
  statusline: "Configure Command Code's statusline UI",
  mods: "List loaded mods and panes",
};

const aliases = ["new"] as const;
const OTHER_NONE: CommandForm[] = [{ match: "other", interaction: "none" }];
const forms: NonNullable<AgentCommandSource["forms"]> = {
  ...formMap(["mode:default", "mode:accept-edits", "mode:plan", "clear", "compact", "init", "new"], BARE_NONE),
  ...formMap(["add-dir", "effort", "language", "mode", "model", "theme"], OTHER_NONE),
  ...formMap(["name", "rename"], [{ match: "bare", interaction: "unknown" }, { match: "other", interaction: "none" }]),
  goal: [{ match: "bare", interaction: "unknown" }, { match: { sub: "status" }, interaction: "unknown" }, { match: { sub: "clear" }, interaction: "none" }, { match: "other", interaction: "none" }],
  plan: [{ match: "bare", interaction: "none" }, { match: "other", interaction: "none" }],
  rc: [{ match: { sub: "off" }, interaction: "none" }, { match: "other", interaction: "unknown" }],
  statusline: [{ match: { sub: "off" }, interaction: "none" }, { match: { sub: "on" }, interaction: "none" }, { match: { sub: "reset" }, interaction: "none" }],
};

const builtins = Object.keys(descriptions);
const formsByName = forms;
const bundledSkills = ["agent-browser", "command-code-knowledge", "config", "design", "loop", "mod-builder", "skill-builder"];
const bundledDescriptions: Readonly<Record<string, string>> = {
  "agent-browser": "Browser automation CLI for AI agents. Use when the user needs to interact with websites, including navigating pages, filling forms, clicking buttons, taking screenshots, extracting data, testing web apps, or automating any browser task.",
  "command-code-knowledge": "Authoritative Command Code product knowledge — slash commands, CLI options, permissions, skills, custom agents, MCP servers, hooks, memory, headless mode, plan mode, checkpoints, sessions, the model catalog, custom/BYOK providers, taste, pricing, and troubleshooting.",
  config: "Inspect or change validated Command Code settings. Use when asked about configuration, current values, themes, permission defaults, feature models, taste learning, sharing defaults, or when a setting change would help complete the task.",
  design: "Design partner for frontend interfaces. One command covers every visual discipline: color, typography, layout, motion, interaction, accessibility, responsive behavior, voice, surface, review, and refinement.",
  loop: "Re-run a task on fixed intervals, or let the agent pace itself. Use for polling deploys, watching builds or pull requests.",
  "mod-builder": "Build a Command Code mod (a loadable plugin) end to end — a TypeScript file that registers tools, slash commands, lifecycle hooks, event observers, input interception, custom renderers, flags, or a model provider through the ModApi.",
  "skill-builder": "Author a new Agent Skill for Command Code end to end — scaffold the directory, write valid SKILL.md frontmatter, structure the instructions for progressive disclosure, and verify the skill loads.",
};

const readSettings = (path: string): Record<string, unknown> => {
  try { return plainObject(JSON.parse(readSkillText(path))); } catch { return {}; }
};

function* skillsAt(root: string, origin: NonNullable<SlashCommand["origin"]>, disabled: ReadonlySet<string>, budget: WalkBudget): Generator<SlashCommand | null> {
  try {
    for (const skill of walkSkillSteps(root, { depth: "recursive", looseMarkdown: "root", ignoreFiles: false, requireDescription: true, uniqueFolders: true, budget })) {
      if (!skill) { yield null; continue; }
      if (skill.fields["user-invocable"] === false || disabled.has(skill.name)) { yield null; continue; }
      yield { name: skill.name, description: skill.description, source: "skill", origin, id: skill.id };
    }
  } catch { return; }
}

function* commandsAt(root: string, origin: SlashCommand["source"], budget: WalkBudget): Generator<SlashCommand | null> {
  try {
    for (const command of customCommandSteps(root, origin, budget, undefined, true)) {
      if (!command) { yield null; continue; }
      const folder = command.name.includes(":") ? command.name.slice(0, command.name.lastIndexOf(":")).split(":").at(-1) : "";
      yield {
        ...command,
        name: command.name.split(":").at(-1)!,
        description: folder ? `${folder} · ${command.description}` : command.description,
      };
    }
  } catch { return; /* an unreadable command root lists nothing, as Command Code's own loader skips it */ }
}

function discover(ctx: AgentCommandContext): SlashCommand[] {
  const budget = createWalkBudget();
  const { home, cwd } = ctx;
  const agentDir = join(home, ".commandcode");
  const directories = cwd ? ancestorsToRepoRoot(cwd, home) : [];
  const repoRoot = directories.at(-1) ?? cwd ?? home;
  const userSettings = readSettings(join(agentDir, "settings.json"));
  const projectSettingsDir = join(repoRoot, ".commandcode");
  const projectSettings = cwd ? readSettings(join(projectSettingsDir, "settings.json")) : {};
  const projectLocalSettings = cwd ? readSettings(join(projectSettingsDir, "settings.local.json")) : {};
  const disabled = new Set([
    ...stringList(userSettings.disabledSkills),
    ...stringList(projectSettings.disabledSkills),
    ...stringList(projectLocalSettings.disabledSkills),
  ]);
  const projectSkillsConfig = Array.isArray(projectLocalSettings.skills) ? projectLocalSettings.skills : projectSettings.skills;
  const projectDefinesSkills = Array.isArray(projectLocalSettings.skills) || Array.isArray(projectSettings.skills);
  const configured = stringList(projectDefinesSkills ? projectSkillsConfig : userSettings.skills);
  const extraRoots = new Set(configured.map((path) => resolve(repoRoot, expandHome(path, home))));
  const personalRoots = [
    { path: join(agentDir, "skills"), origin: "user" as const },
    { path: join(home, ".agents", "skills"), origin: "user" as const },
  ];
  // Command Code 1.84.0 createSkillRegistry: project, user, extra, bundled; first name wins.
  const roots = [
    ...directories.flatMap((directory) => [
      { path: join(directory, ".commandcode", "skills"), origin: "project" as const },
      { path: join(directory, ".agents", "skills"), origin: "project" as const },
    ]),
    ...personalRoots,
    ...[...extraRoots].map((path) => ({ path, origin: projectDefinesSkills ? "project" as const : "user" as const })),
  ];
  const commandRoots = [
    { path: join(agentDir, "commands"), origin: "user" as const },
    ...directories.map((directory) => ({ path: join(directory, ".commandcode", "commands"), origin: "project" as const })),
  ];
  const candidates = [
    ...commandRoots.map(({ path, origin }) => ({
      walk: commandsAt(path, origin, budget), command: true, personal: false, rows: new Array<SlashCommand>(), cut: false,
    })),
    ...roots.map((location) => ({
      walk: skillsAt(location.path, location.origin, disabled, budget),
      command: false, personal: personalRoots.some((root) => root === location), rows: new Array<SlashCommand>(), cut: false,
    })),
  ];
  const spent = (): boolean => budget.folders <= 0 || budget.entries <= 0 || budget.reads <= 0;
  const advance = (walks: typeof candidates): typeof candidates => walks.filter((candidate) => {
    const step = candidate.walk.next();
    if (step.done) { candidate.cut = spent(); return false; }
    // Only a command found before the bound was spent is safe: after that the walk may have skipped a
    // folder or entries holding a same-name command that Command Code reaches first.
    if (step.value && !(candidate.command && spent())) candidate.rows.push(step.value);
    return true;
  });
  const reserved = { folders: budget.folders / 2, entries: budget.entries / 2, reads: budget.reads / 2 };
  let personal = candidates.filter((candidate) => candidate.personal);
  while (personal.length && budget.folders >= reserved.folders && budget.entries >= reserved.entries && budget.reads >= reserved.reads) personal = advance(personal);
  let pending = candidates;
  while (pending.length) pending = advance(pending);
  // Once a command root is cut short, any name may be one of its unlisted commands, which Command Code
  // runs first: lower-priority command roots list nothing, and skills keep only their /skill: form.
  let unresolved = false;
  const discovered = candidates.flatMap((candidate, index) => {
    if (index >= commandRoots.length) return candidate.rows;
    const rows = unresolved ? [] : candidate.rows;
    unresolved ||= candidate.cut;
    return rows;
  });
  const shadowed = new Set([...ALL_BUILTIN_NAMES, ...discovered.filter((row) => row.source !== "skill").map(({ name }) => name)].map((name) => name.toLocaleLowerCase()));
  const bundled = bundledSkills.filter((name) => !disabled.has(name)).map((name): SlashCommand => ({
    name,
    description: bundledDescriptions[name] ?? name,
    source: "skill",
    origin: "bundled",
    id: `command-code@1.84.0:skill:${name}`,
  }));
  const seen = new Set(ALL_BUILTIN_NAMES.map((name) => name.toLocaleLowerCase()));
  return [...discovered, ...bundled].map((row) => row.source === "skill" && (unresolved || shadowed.has(row.name.toLocaleLowerCase())) ? { ...row, name: `skill:${row.name}` } : row).filter((row) => {
    const key = row.name.toLocaleLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const source: AgentCommandSource = {
  builtins: [...builtins, ...aliases],
  chatPaletteHidden: ["mode:accept-edits", "mode:default", "mode:plan", "plan"],
  descriptions: {
    ...descriptions,
    new: descriptions.clear!,
  },
  forms: {
    ...formsByName,
    new: formsByName.clear!,
  },
  pin: "1.84.0",
  skillsOverrideBuiltins: false,
  discover,
};
