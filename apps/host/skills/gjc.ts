import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { AgentCommandSource } from "./index.ts";
import type { SlashCommand } from "../../../packages/protocol/protocol.ts";
import { ancestorsToRepoRoot, description, environRecord, walkSkills } from "./walk.ts";

// From GJC's builtin-registry.ts at e9179a14cb19d0f34e0da199f10f89793ddac60a (v0.18.12),
// filtered to Chat-usable builtins (terminal-only TUI overlays/pickers are omitted).
const DESCRIPTIONS = {
  aside: "Run the Aside CLI from the composer",
  "import-session": "Import a Codex or Claude transcript into native GJC history",
  notify: "Notification status, health, test, recovery, and session on/off",
  model: "Select model (opens selector UI)",
  effort: "Show or set model reasoning effort",
  fast: "Toggle priority service tier (OpenAI service_tier=priority, Anthropic speed=fast)",
  routing: "Show or set up sub-agent model autorouting",
  export: "Export this session to an HTML file",
  dump: "Dump the full transcript for review or sharing",
  session: "Show session info or delete the current session transcript/artifacts",
  jobs: "Show async background jobs status",
  context: "Show active context token usage breakdown",
  progress: "Show a read-only project progress overview from durable goal, todo, workflow, agent, and verification state",
  usage: "Show provider usage and limits",
  credential: "Switch this session's active stored account, or list accounts",
  changelog: "Show release notes and changelog entries",
  tools: "Show tools currently visible to the agent",
  provider: "Show provider credential status or set up providers",
  ssh: "Manage SSH hosts (add, list, remove)",
  clear: "Clear context while preserving this session ID",
  star: "Star the current session for easier discovery",
  unstar: "Remove the star from the current session",
  compact: "Compact context and continue this session",
  handoff: "Generate a handoff and continue in a new session",
  "contribute-pr": "Dump redacted session context and write a worker prompt for a separate terminal",
  resume: "Resume a previous session",
  memory: "Inspect and operate memory maintenance",
  rename: "Rename the current session, or regenerate the title from the conversation",
  move: "Move session to a different working directory",
} as const;

const FORMS: NonNullable<AgentCommandSource["forms"]> = {
  model: [
    { match: "bare", interaction: "dialog", dialog: "fallback-gjc-menu" },
    { match: "other", interaction: "none" },
  ],
  effort: [
    { match: "bare", interaction: "dialog", dialog: "fallback-gjc-menu" },
    { match: "other", interaction: "none" },
  ],
  handoff: [{ match: "bare", interaction: "none" }],
  routing: [{ match: "other", interaction: "none" }],
};

// Match the pinned interactive registry: import-session is offered only where its retained-descriptor authority exists.
function activeBuiltin(name: string): boolean {
  return name !== "import-session" || process.platform === "linux";
}
const ACTIVE_BUILTINS = Object.keys(DESCRIPTIONS).filter(activeBuiltin);
const ACTIVE_DESCRIPTIONS = Object.fromEntries(
  ACTIVE_BUILTINS.map((name) => [name, DESCRIPTIONS[name as keyof typeof DESCRIPTIONS]]),
);
const ACTIVE_FORMS = Object.fromEntries(Object.entries(FORMS).filter(([name]) => activeBuiltin(name)));

// Descriptions read from the installed binary's embedded SKILL.md frontmatter.
const BUNDLED = {
  autoresearch: "Goal-directed research missions that interleave web research with data experimentation and end on a structured best-effort verdict",
  "deep-interview": "Socratic deep interview with mathematical ambiguity gating before explicit execution approval",
  ralplan: "Consensus planning entrypoint that auto-gates vague ultragoal requests before execution",
  ultragoal: "Create and execute durable repo-native multi-goal plans over GJC goal mode artifacts.",
} as const;

function settings(agentDir: string): Readonly<Record<string, unknown>> {
  try {
    const config: unknown = Bun.YAML.parse(readFileSync(join(agentDir, "config.yml"), "utf8"));
    return typeof config === "object" && config !== null && !Array.isArray(config) ? Object.fromEntries(Object.entries(config)) : {};
  } catch { return {}; /* missing or invalid YAML uses gjc's defaults */ }
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function customCommandFiles(root: string, origin: "user" | "project"): SlashCommand[] {
  const commands: SlashCommand[] = [];
  const ancestors = new Set<string>();
  const visit = (directory: string): void => {
    let canonical: string;
    try { canonical = realpathSync(directory); } catch { return; }
    if (ancestors.has(canonical)) return;
    ancestors.add(canonical);
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        try {
          const target = statSync(path);
          if (target.isDirectory()) visit(path);
          else if (target.isFile() && entry.name.endsWith(".md")) {
            const name = relative(root, path).slice(0, -3).split(sep).join(":");
            commands.push({ name, description: description(readFileSync(path, "utf8")), source: origin, id: realpathSync(path) });
          }
        } catch { continue; }
      }
    } finally { ancestors.delete(canonical); }
  };
  visit(root);
  return commands;
}

export const source: AgentCommandSource = {
  builtins: ACTIVE_BUILTINS,
  descriptions: ACTIVE_DESCRIPTIONS,
  forms: ACTIVE_FORMS,
  pin: "0.18.12",
  discover({ home, cwd, env }) {
    const environ = environRecord(env);
    const expand = (path: string): string => path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
    const agentDir = expand(environ.GJC_CODING_AGENT_DIR || environ.PI_CODING_AGENT_DIR || join(home, ".gjc", "agent"));
    const configDir = environ.GJC_CONFIG_DIR || environ.PI_CONFIG_DIR || ".gjc";
    const config = settings(agentDir);
    const ancestors = cwd ? ancestorsToRepoRoot(cwd, home) : [];
    const projectRootConfig = cwd ? settings(join(cwd, ".gjc")) : {};
    const projectConfig = record(projectRootConfig.skills);
    const requestedProfile = environ.GJC_PROFILE || environ.PI_PROFILE ||
      (typeof config.profile === "string" ? config.profile : "");
    const profile = requestedProfile !== "default" &&
      /^[a-z0-9][a-z0-9._-]{0,63}$/.test(requestedProfile) &&
      requestedProfile !== "." && requestedProfile !== ".." ? requestedProfile : "";
    const profileAgentDir = profile ? join(agentDir, "profiles", profile, "agent") : agentDir;
    const activeConfig = profile ? { ...config, ...settings(profileAgentDir) } : config;
    const commands = new Map<string, SlashCommand>();
    const addCommands = (root: string, origin: "user" | "project"): void => {
      for (const command of customCommandFiles(root, origin)) {
        if (!commands.has(command.name)) commands.set(command.name, command);
      }
    };
    if (cwd) addCommands(join(cwd, ".gjc", "commands"), "project");
    addCommands(join(profileAgentDir, "commands"), "user");
    const skills = new Map<string, SlashCommand>(Object.entries(BUNDLED).map(([name, description]) => [
      name, { name: `skill:${name}`, description, source: "skill", origin: "bundled", id: `skill:${name}` },
    ]));
    const settingsSkills = { ...record(config.skills), ...record(activeConfig.skills) };
    const enabled = settingsSkills.enabled !== false && projectConfig.enabled !== false;
    const ignored = [...strings(settingsSkills.ignoredSkills), ...strings(projectConfig.ignoredSkills)]
      .map((pattern) => new Bun.Glob(pattern));
    const includedValues = [...strings(settingsSkills.includeSkills), ...strings(projectConfig.includeSkills)];
    const included = includedValues.map((pattern) => new Bun.Glob(pattern));
    const disabledExtensions = [...strings(activeConfig.disabledExtensions), ...strings(projectRootConfig.disabledExtensions)];
    const addConfiguredSkills = (root: string, origin: "user" | "project"): void => {
      for (const skill of walkSkills(root, { depth: "one", looseMarkdown: "none", ignoreFiles: false, requireDescription: true })) {
        const name = skill.name;
        if (!name || ignored.some((glob) => glob.match(name)) ||
          (included.length > 0 && !included.some((glob) => glob.match(name))) ||
          disabledExtensions.includes(`skill:${name}`) || disabledExtensions.includes(name)) continue;
        if (!skills.has(name)) skills.set(name, {
          name: `skill:${name}`, description: skill.description, source: "skill", origin, id: skill.id,
        });
      }
    };
    if (enabled && projectConfig.trustProjectSkills !== false && projectConfig.enablePiProject !== false &&
      settingsSkills.trustProjectSkills !== false && settingsSkills.enablePiProject !== false) {
      for (const ancestor of ancestors) addConfiguredSkills(join(ancestor, ".gjc", "skills"), "project");
    }
    const trustUserSkills = settingsSkills.trustUserSkills !== false && settingsSkills.enablePiUser !== false;
    if (enabled && trustUserSkills) {
      for (const root of [
        join(profileAgentDir, "skills"),
        join(home, configDir, "skills"),
        join(home, ".gjc", "skills"),
      ]) addConfiguredSkills(root, "user");
      if (Array.isArray(settingsSkills.customDirectories)) {
        for (const directory of settingsSkills.customDirectories) {
          if (typeof directory !== "string") continue;
          const expanded = expand(directory);
          addConfiguredSkills(isAbsolute(expanded) ? expanded : join(cwd ?? home, expanded), "user");
        }
      }
    }
    return [...commands.values(), ...skills.values()];
  },
};
