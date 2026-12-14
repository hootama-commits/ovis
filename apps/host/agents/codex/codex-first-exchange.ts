/** A new Codex conversation's first prompt and answer, read on screen and in rollouts. */
import { parseCodexTranscript } from "./codex-transcript-parser.ts";
import { normalizeDisplay, spoken } from "./codex-screen-match.ts";

interface CodexExchange { user: string; assistant: string }
export interface CodexFirstExchangeCandidate {
  path: string;
  text: string;
  firstUserMessage?: string | null;
  createdAtMs?: number;
}

export const normalizePrompt = (text: string): string => text.trim().replace(/\s+/g, " ");

export function codexExchanges(text: string): CodexExchange[] {
  const turns = parseCodexTranscript(text, Infinity);
  const exchanges: CodexExchange[] = [];
  let user: string | null = null;
  let assistant: string[] = [];
  const finish = () => {
    if (user !== null) exchanges.push({ user, assistant: assistant.join("\n") });
  };
  for (const turn of turns) {
    const prose = turn.parts.flatMap((part) => spoken(part) ? [part.text] : []).join("\n");
    if (turn.role === "user") {
      finish();
      user = prose;
      assistant = [];
    } else if (user !== null && prose !== "") assistant.push(prose);
  }
  finish();
  return exchanges;
}

export function displayedFirstExchange(screen: string, keepCompletionFooter = false): CodexExchange | null {
  const header = screen.lastIndexOf("OpenAI Codex (v");
  if (header < 0) return null;
  const lines = screen.slice(header).split(/\r?\n/);
  let promptAt = -1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (/^• (?:Model changed|Unrecognized command|Working directory changed)(?:[ \t]|$)/.test(line)) continue;
    if (/^•(?:[ \t]|$)/.test(line)) return null;
    if (/^›[ \t]+/.test(line)) { promptAt = index; break; }
  }
  if (promptAt < 0) return null;
  let answerAt = -1;
  for (let index = promptAt + 1; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (/^›[ \t]+/.test(line)) return null;
    if (/^•(?:[ \t]|$)/.test(line)) { answerAt = index; break; }
  }
  if (answerAt < 0) return null;
  const user = lines.slice(promptAt, answerAt).map((line, index) => index === 0 ? line.slice(1) : line).join("\n");
  // the next prompt sent, or the composer, which Codex marks "»" at Ultra reasoning effort (0.164 on)
  const nextPrompt = lines.findIndex((line, index) => index > answerAt && /^[›»](?:[ \t]|$)/.test(line));
  const responseLines = lines.slice(answerAt, nextPrompt < 0 ? undefined : nextPrompt);
  // Codex's completed-turn footer is terminal chrome, after a blank line and before the composer.
  const footer = responseLines.findIndex((line, index) => index > 0 && responseLines[index - 1]!.trim() === ""
    && /^[ \t]*Worked for <?\d+(?:ms|s|m|h)(?: \d+(?:ms|s|m|h))*(?: • \d{1,2}:\d{2}(?: [AP]M)?)?[ \t]*$/.test(line)
    && responseLines.slice(index + 1).every((after) => after.trim() === ""));
  const response = (footer < 0 || keepCompletionFooter ? responseLines : responseLines.slice(0, footer))
    .map((line) => /^•/.test(line) ? line.slice(1) : line).join("\n");
  return { user, assistant: response };
}

export function matchingCodexExchanges(screen: string, candidates: readonly CodexFirstExchangeCandidate[], answerFloor: number): { candidate: CodexFirstExchangeCandidate; index: number }[] {
  const shown = displayedFirstExchange(screen);
  if (shown === null) return [];
  const prompt = normalizePrompt(shown.user);
  const answer = normalizePrompt(shown.assistant);
  if (prompt === "" || normalizeDisplay(answer).length < answerFloor) return [];
  const matches: { candidate: CodexFirstExchangeCandidate; index: number }[] = [];
  for (const candidate of candidates) {
    for (const [index, exchange] of codexExchanges(candidate.text).entries()) {
      const recordedPrompt = normalizePrompt(exchange.user);
      const recordedAnswer = normalizePrompt(exchange.assistant);
      if (recordedPrompt === prompt && recordedAnswer !== ""
        && (answer.includes(recordedAnswer) || recordedAnswer.includes(answer))) {
        matches.push({ candidate, index });
      }
    }
  }
  return matches;
}
