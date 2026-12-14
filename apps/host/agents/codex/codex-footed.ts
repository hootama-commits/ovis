/** A finished Codex answer shown above its turn footer, and which conversation's last turn it is. */
import { normalizeDisplay, markedDisplay, codexScreenParts, answerAnchor, CODEX_TURN_FOOTER, endsInTurnFooter, alnum, completedRowsMatch, completedAnswerMatches, idleTurnFooter, footedAnswer, withoutFences, withoutParens, bareLetters, endedOn, lastTurnOf, finishedOf, askedOf, unfinishedOf, toldOf, underWay, saidBy, saidInLead, askedAsShown, footedView, turnless, wordsEnding, type FootedTurn, cutAtLinkTargets } from "./codex-screen-match.ts";

// Codex 0.174 can open a Markdown document from its label. On a finished turn with its prompt in
// view, compare the full rendering with the paths shown, then with those document targets hidden.
export function footedAnswerMatches(answer: string, screen: string): boolean {
  if (completedAnswerMatches(answer, screen)) return true;
  const labels = new Set(cutAtLinkTargets(answer).map(({ target }) => target.replace(/^<(.*)>$/u, "$1"))
    .filter((path) => /^(?:\/(?!\/)|[A-Za-z]:[\\/])[^?#\x00-\x1f\x7f]*\.(?:md|markdown)$/iu.test(path) && Buffer.byteLength(path) <= 4096));
  return labels.size > 0 && completedAnswerMatches(answer, screen, labels);
}

/**
 * The conversation whose last finished answer the screen shows above the footer of its last turn, where
 * matchCodexTranscript cannot read it (#3262 case 1): an answer longer than the screen, whose start has scrolled
 * off, or one with a code block, whose fences Codex does not draw. A Codex TUI on the shared app-server daemon
 * holds no rollout open and herdr may report no thread for it, so only its screen binds it.
 */
export function footedTailTranscript(screen: string, candidates: { path: string; text: string }[], owners: ReadonlySet<string>, wholeRead: (path: string) => boolean = () => false,
  leads: () => { path: string; text: string }[] = () => []): string | null {
  const header = screen.lastIndexOf("OpenAI Codex (v");
  const lines = footedView(header < 0 ? screen : screen.slice(header)).split("\n").map((line) => line.replace(/\r$/, ""));
  const footer = idleTurnFooter(lines);
  if (footer === null) return null;
  let above = footer - 1;
  while (above >= 0 && !CODEX_TURN_FOOTER.test(lines[above]!)) above--;
  const parts = codexScreenParts(lines.slice(above + 1, footer - 1).join("\n"));
  const block = parts.at(-1);
  if (block === undefined || block.prompt || block.tool) return null;
  const rows = block.text.split("\n");
  let start = rows.length - 1;
  while (start >= 0 && /^(?:\s|$)/.test(rows[start]!)) start--;
  const whole = start >= 0;
  if (whole ? !rows[start]!.startsWith("• ") : header >= 0 || above >= 0 || parts.length !== 1) return null;
  const drawn = whole ? rows.slice(start).join("\n").slice(2) : block.text;
  const shown = markedDisplay(drawn);
  const letters = normalizeDisplay(shown);
  if (letters.length < 64 || new Set(letters).size < 12) return null;
  if (candidates.some((candidate) => finishedOf(candidate).some(endsInTurnFooter))) return null;
  const fits = (answer: string) => { const recorded = markedDisplay(withoutFences(answer)); return whole ? recorded === shown : recorded.endsWith(shown); };
  const found = candidates.filter((candidate) => { const answer = endedOn(candidate); return answer !== null && fits(answer); });
  const own = found[0];
  if (found.length !== 1 || own === undefined || !owners.has(own.path)) return null;
  const footed = whole ? footedAnswer(lines.join("\n")) : null;
  if (footed !== null) {
    const turn = footedTurnOwner(footed, candidates, [], owners, fits);
    if (turn === null || turn.path !== own.path || !askedAsShown(turn.asked, footed.rows) || turn.askedElsewhere(true)) return null;
  }
  if (candidates.some((candidate) => underWay(candidate, wholeRead))) return null;
  const anchor = letters.slice(-160);
  const bare = bareLetters(drawn).slice(-160);
  if (bare.length < 48) return null;
  // Where no prompt on screen tells whose turn this is, a read that holds every word of the end shown counts too:
  // the pane's own answer may be drawn with no stretch of its record left (saidAnywhere), and another
  // conversation that ended on the text as drawn would be the only one that fits
  // (its letters alone, outside parentheses, as `bare` is read: a list Codex numbers itself shows figures its record
  // does not hold, and what Codex draws in parentheses after a link may be in no record, a "mailto:")
  const words = footed === null ? wordsEnding(withoutParens(drawn), anchor.length, /[^\p{L}]+/u) : null;
  if (candidates.some((candidate) => candidate.path !== own.path && saidBy(candidate, anchor, bare, words))) return null;
  return leads().some((lead) => lead.path !== own.path && saidInLead(lead.text, anchor, bare, words)) ? null : own.path;
}

export function footedShortTranscript(screen: string, candidates: { path: string; text: string }[], owners: ReadonlySet<string>, whole: (path: string) => boolean = () => false): string | null {
  const footed = footedAnswer(footedView(screen.slice(Math.max(0, screen.lastIndexOf("OpenAI Codex (v")))));
  if (footed === null) return null;
  const shown = alnum(footed.text);
  if (shown === "" || footed.prompts.length === 0) return null;
  const weighed = candidates.filter((candidate) => !(turnless(candidate) && whole(candidate.path)));
  const turn = footedTurnOwner(footed, weighed, [], owners);
  if (turn === null || answerAnchor(turn.answer) !== null) return null;
  if (!askedAsShown(turn.asked, footed.rows) || !completedRowsMatch(turn.answer, footed.text)) return null;
  if (turn.askedElsewhere(true)) return null;
  return weighed.some((candidate) => candidate.path !== turn.path && finishedOf(candidate).some((answer) => alnum(answer) === shown)) ? null : turn.path;
}

export function footedTurnOwner(footed: { text: string; prompts: readonly string[] }, candidates: { path: string; text: string }[], displays: readonly string[], footerOwners: ReadonlySet<string> | null,
  fits: (answer: string) => boolean = (answer) => alnum(answer) === alnum(footed.text) || (answer.includes("](") && footedAnswerMatches(answer, footed.text))): FootedTurn | null {
  if (candidates.some((candidate) => toldOf(candidate).footerEnded || finishedOf(candidate).some(endsInTurnFooter))) return null;
  const readings = footed.prompts.map(alnum);
  if (readings.length === 0) return null;
  const endsAsShown = (asked: string) => readings.some((reading) => asked.endsWith(reading));
  const maybe = candidates.filter((candidate) => {
    const last = lastTurnOf(candidate);
    return last !== null && fits(last.answer) && (last.asked === null || endsAsShown(alnum(last.asked)));
  });
  const owner = maybe.length === 1 && (footerOwners === null || footerOwners.has(maybe[0]!.path)) ? maybe[0]! : null;
  const ownerLast = owner === null ? null : lastTurnOf(owner);
  if (owner === null || ownerLast?.asked == null) return null;
  const askedElsewhere = (unread: boolean) => candidates.some((candidate) => {
    if (candidate.path === owner.path) return false;
    const last = lastTurnOf(candidate);
    if (last !== null && (last.asked === null || endsAsShown(alnum(last.asked)))) return true;
    const prompts = askedOf(candidate);
    const { users, lastAnswer } = toldOf(candidate);
    if (prompts.length === 0 && users.length === 0) return unread || unfinishedOf(candidate) && [lastAnswer].some((answer) => {
      if (answer === undefined) return false;
      const found = answerAnchor(answer);
      return found === null || displays.some((display) => display.includes(found.anchor)) || footedAnswerMatches(answer, footed.text);
    });
    if (last !== null && prompts.at(-1) === last.asked) return users.length > 0 && endsAsShown(users.join(""));
    return prompts.some((asked) => endsAsShown(alnum(asked))) || users.some((_, at) => endsAsShown(users.slice(0, at + 1).join("")));
  });
  return { path: owner.path, asked: ownerLast.asked, answer: ownerLast.answer, askedElsewhere };
}
