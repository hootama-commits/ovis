import claude from "./agents/claude.json";
import codex from "./agents/codex.json";
import omo from "./agents/omo.json";
import omp from "./agents/omp.json";
import opencode from "./agents/opencode.json";
import pi from "./agents/pi.json";

export interface VersionWindow {
  below: string;
  from: string;
}

export interface PresetLaunch {
  args: string[];
  pinned: string;
}

export interface TerminalWire {
  approvals?: {
    hook?: string;
    server?: "codex" | (string & {});
  };
  input: {
    box: "agent" | "claude" | (string & {});
    max_chars: number;
    multiline?: "bracketed" | (string & {});
    refuse_prefixes: string[];
  };
  interrupt: null | {
    only_when: "working";
  };
  launch: {
    binary: string;
    fork_args?: string[];
    mode_args: string[];
    preset_args?: {
      "accept-edits"?: PresetLaunch;
      auto?: PresetLaunch;
    };
    resume_args?: string[];
    via?: "codex-server" | (string & {});
    write_args?: string[];
  };
  mode: {
    none?: true;
    pinned?: string;
    told_by?: "hook" | (string & {});
  };
  note?: string;
  screen_end?: null;
  sdk?: "codex-server" | "opencode-service" | (string & {});
  tested: {
    agent: VersionWindow;
    multiline?: VersionWindow;
    sdk?: VersionWindow;
  };
  transcript: null | {
    reader: string;
  };
  turn_end: string[];
  wire: "terminal";
}

export interface AgentDescription {
  id: string;
  label?: string;
  wires: TerminalWire[];
}

/**
 * Per-agent capability descriptions in `packages/protocol/agents/`, keyed by catalog id.
 */
export const AGENT_DESCRIPTIONS: readonly AgentDescription[] = [claude, codex, opencode, omo, omp, pi] as AgentDescription[];

const byId = new Map(AGENT_DESCRIPTIONS.map(description => [description.id, description]));
export const terminalWire = (id: string): TerminalWire | null => byId.get(id)?.wires.find(wire => wire.wire === "terminal") ?? null;
