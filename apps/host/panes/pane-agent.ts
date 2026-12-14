import type { VersionSource } from "../agents/common/agent-version.ts";
import { paneContext, typingRoots } from "../agents/common/pane-context.ts";
import { opencodeSessionVersion } from "../agents/opencode/opencode.ts";
import { type NativeTranscript, paneProcessRoots } from "./transcript-paths.ts";

export function versionSourceOf(transcript: NativeTranscript): VersionSource | null {
  if (transcript.source === "opencode-transcript") return { path: transcript.path, sessionId: transcript.session, readVersion: opencodeSessionVersion };
  if (transcript.source === "claude-transcript" || transcript.source === "codex-transcript") return { path: transcript.path };
  return null;
}

export async function paneAgentOf(paneId: string): Promise<string | null> {
  return (await paneContext(paneId, typingRoots(await paneProcessRoots(paneId, null)))).agent;
}
