import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { CommandForm, SlashCommand } from "../../../packages/protocol/protocol.ts";
import type { AgentCommandSource } from "./index.ts";
import {
  createWalkBudget, customCommands, environValue, plainObject, readJsoncObject, walkSkills,
} from "./walk.ts";

/**
 * Devin CLI 3000.11.92, cross-checked against https://cli.devin.ai/docs/changelog: imported
 * skill roots default on and read_config_from only disables providers set to false. Native roots are
 * one level deep; imported Claude/Copilot skills recurse. Invocation names are directory names.
 * MCP configuration follows Devin's documented mcp_config.json/mcpServers layout; prompts are
 * exposed only when declared on disk, without connecting to a server.
 */
const descriptions = {
  mode: "Show or switch mode",
  "accept-edits": "Switch to accept edits mode",
  autonomous: "Switch to autonomous mode",
  bypass: "Switch to bypass mode",
  clear: "Clear conversation history", cloud: "Switch this session to run in Devin cloud",
  continue: "Resume the most recent session or a given session", copy: "Copy the last response to clipboard",
  dangerous: "Switch to bypass mode", exit: "Exit the application", feedback: "Rate the last response",
  fork: "Fork the current session",
  "list-sessions": "List recent sessions",
  normal: "Switch to normal mode", quit: "Exit the application",
  "rename-session": "Rename the current session",
  "rm-session": "Delete a session",
  smart: "Switch to smart mode",
  title: "Rename the current session", update: "Check for and install updates",
  upgrade: "Upgrade your subscription plan", yolo: "Switch to bypass mode",
  workspace: "List workspace directories",
  "add-dir": "Add an additional workspace directory", "undo-add-dir": "Remove a workspace directory",
  "remove-dir": "Remove a workspace directory", ask: "Switch to Ask mode",
  plan: "Switch to Plan mode or plan with a prompt", code: "Switch to Code mode or run a prompt",
  compact: "Force conversation compaction", fast: "Switch to the fastest available model",
  loop: "Run a prompt then auto-review the diff in a loop",
  goal: "Set a goal the agent keeps working on until it is done",
  share: "Share this conversation with your team on Devin",
  pickup: "Pick up a Devin session", ssh: "Connect to a workspace over SSH",
  "bypass-permissions": "Switch to bypass permissions mode",
  debug: "Show debugging information", rename: "Rename the session",
  resume: "Resume a session",
  "declarative-repo-setup": "Set up repository instructions for Devin",
  "upload-secrets": "Upload repository secrets to Devin",
} as const;

const forms: Record<string, CommandForm[]> = {
  mode: [{ match: "other", interaction: "none" }],
};

function importSettings(value: unknown): Map<string, boolean> {
  // Devin expects a structured object; arrays and other invalid values behave as no overrides.
  return new Map(Object.entries(plainObject(value)).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
}

function mcpPrompts(configs: readonly Record<string, unknown>[]): SlashCommand[] {
  const prompts = new Map<string, SlashCommand>();
  const servers = new Map<string, Record<string, unknown>>();
  for (const file of configs) {
    for (const [server, raw] of Object.entries(plainObject(file.mcpServers))) {
      servers.set(server, plainObject(raw));
    }
  }
  for (const [server, serverConfig] of servers) {
    if (serverConfig.disabled === true || !Array.isArray(serverConfig.prompts)) continue;
    for (const prompt of serverConfig.prompts) {
      if (typeof prompt !== "string" || !prompt) continue;
      const name = `mcp__${server}__${prompt}`;
      prompts.set(name, { name, description: `MCP prompt ${prompt} from ${server}`, source: "plugin", origin: "plugin", id: name });
    }
  }
  return [...prompts.values()];
}

const config = (path: string): Record<string, unknown> => existsSync(path) ? readJsoncObject(path) : {};

export const source: AgentCommandSource = {
  builtins: Object.keys(descriptions),
  chatPaletteHidden: ["accept-edits", "ask", "autonomous", "bypass", "bypass-permissions", "code", "dangerous", "fast", "normal", "plan", "smart", "yolo"],
  descriptions,
  pin: "3000.11.92",
  forms,
  discover({ home, cwd, repoRoot, env }) {
    const budget = createWalkBudget();
    const configHome = environValue(env, "XDG_CONFIG_HOME") ?? join(home, ".config");
    const dataHome = environValue(env, "XDG_DATA_HOME") ?? join(home, ".local", "share");
    const project = repoRoot ?? cwd;
    const userConfig = config(join(configHome, "devin", "config.json"));
    const projectConfig = config(project ? join(project, ".devin", "config.json") : "");
    const defaultImports = ["claude", "windsurf", "copilot", "cursor"].map((provider) => [provider, true] as const);
    const userImports = new Map<string, boolean>(defaultImports);
    for (const [name, enabled] of importSettings(userConfig.read_config_from)) userImports.set(name, enabled);
    const projectImports = new Map(userImports);
    for (const [name, enabled] of importSettings(projectConfig.read_config_from)) {
      if (!enabled) projectImports.set(name, false);
    }
    const found: { namespace: string; command: SlashCommand }[] = [];
    const add = (root: string, namespace: string, origin: SlashCommand["origin"], recursive = false, plugin = false): void => {
      for (const skill of walkSkills(root, { depth: recursive ? "recursive" : "one", looseMarkdown: "none", ignoreFiles: false, requireDescription: false, budget })) {
        if (Array.isArray(skill.fields.triggers) && !skill.fields.triggers.includes("user")) continue;
        const name = basename(dirname(skill.path));
        found.push({ namespace, command: { name: plugin ? `${namespace}:${name}` : name, description: skill.description, source: "skill", origin, id: skill.id } });
      }
    };
    // Native source roots share a precedence tier: first directory wins within each scope.
    for (const [base, origin] of [[home, "user"], [project, "project"]] as const) {
      if (!base) continue;
      const imports = origin === "user" ? userImports : projectImports;
      const start = found.length;
      add(origin === "user" ? join(configHome, "devin", "skills") : join(base, ".devin", "skills"), "devin", origin);
      add(origin === "user" ? join(configHome, "cognition", "skills") : join(base, ".cognition", "skills"), "cognition", origin);
      add(join(base, ".agents", "skills"), "agents", origin);
      const seen = new Set<string>();
      for (let index = start; index < found.length;) {
        const item = found[index];
        if (!item) break;
        if (seen.has(item.command.name)) found.splice(index, 1);
        else { seen.add(item.command.name); index++; }
      }
      if (imports.get("windsurf")) add(origin === "user" ? join(home, ".codeium", "windsurf", "skills") : join(base, ".windsurf", "skills"), "windsurf", origin);
      if (imports.get("cursor")) add(origin === "user" ? join(home, ".cursor", "skills") : join(base, ".cursor", "skills"), "cursor", origin, true);
      if (imports.get("claude")) {
        add(join(base, ".claude", "skills"), "claude", origin, true);
        if (origin === "project") {
          const root = join(base, ".claude", "commands");
          for (const command of customCommands(root, "skill", budget,
            (fields) => !Array.isArray(fields.triggers) || fields.triggers.includes("user"))) {
            found.push({ namespace: "claude", command: { ...command, origin } });
          }
        }
      }
      if (imports.get("copilot")) add(origin === "user" ? join(environValue(env, "COPILOT_HOME") ?? join(home, ".copilot"), "skills") : join(base, ".github", "skills"), "copilot", origin, true);
    }
    const mcpConfigs = [
      userConfig,
      projectConfig,
      config(join(configHome, "devin", "mcp_config.json")),
      ...(project ? [
        config(join(project, ".devin", "mcp_config.json")),
        config(join(project, ".devin", "mcp_config.local.json")),
      ] : []),
    ];
    for (const command of mcpPrompts(mcpConfigs)) found.push({ namespace: "devin", command });
    const pluginRoot = join(dataHome, "devin", "cli", "plugins");
    const visited = new Set<string>();
    const plugins = (directory: string): void => {
      if (!existsSync(directory)) return;
      const canonical = realpathSync(directory);
      if (visited.has(canonical)) return;
      visited.add(canonical);
      const manifestPath = [".devin-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"].map((path) => join(directory, path)).find(existsSync);
      if (manifestPath) {
        const manifest = config(manifestPath);
        if (typeof manifest.name !== "string") return;
        const roots = manifest.skills === undefined ? ["skills"] : typeof manifest.skills === "string" ? [manifest.skills] : Array.isArray(manifest.skills) ? manifest.skills : [];
        for (const root of roots) if (typeof root === "string") {
          const path = join(directory, root);
          if (!relative(directory, path).split(sep).includes("..")) add(path, manifest.name, "plugin", false, true);
        }
        return;
      }
      for (const entry of readdirSync(directory)) {
        const path = join(directory, entry);
        try { if (statSync(path).isDirectory()) plugins(path); }
        catch { continue; }
      }
    };
    plugins(pluginRoot);
    // An imported skill that is the same file as a native one (~/.claude/skills linked to Devin's own
    // root) is that native skill: listed once under its native name, as Devin lists it.
    const native = new Set(["devin", "cognition", "agents"]);
    const nativeFiles = new Set(found.filter((item) => native.has(item.namespace)).map((item) => item.command.id));
    const listed = found.filter((item) => native.has(item.namespace) || item.command.id === undefined || !nativeFiles.has(item.command.id));
    const namespaces = new Map<string, Set<string>>();
    for (const { namespace, command } of listed) {
      const sources = namespaces.get(command.name) ?? new Set<string>();
      sources.add(namespace);
      namespaces.set(command.name, sources);
    }
    const result = new Map<string, SlashCommand>();
    for (const { namespace, command } of listed) {
      const name = (namespaces.get(command.name)?.size ?? 0) > 1 ? `${namespace}:${command.name}` : command.name;
      // Project overrides user only within the same source namespace.
      result.set(name, { ...command, name });
    }
    return [...result.values()];
  },
};
