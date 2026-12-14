/**
 * The questions `link`, `approve` and `pair --approve` ask at this PC's terminal about a device that wants in
 * (apps/cli/plugin-link.ts): a line answers only the request it was typed under, and approves it only with that
 * request's own digits (`answerOf`).
 */
import { shortAccount } from "./plugin-cli.ts";
import { DWELL_MS, plainLabel } from "./plugin-link-local.ts";

export const SIX_DIGITS = /^[0-9]{6}$/;

/** `local_only`: asked under this PC's own add screen (GET /api/relay/pairings), by the device that adds this PC to the account. */
export interface AskingDevice { readonly label: string; readonly digits: string; readonly intent?: string; readonly local_only?: boolean }

/**
 * The question a terminal asks about a device that wants in: its six digits, to compare with that device's screen,
 * and what to type. The answer that approves carries the request's own digits (`answerOf`), so it names the request
 * it is for. `whole`: its last three digits are another request's too, so they name neither, and all six are asked for.
 * A device that adds this PC from its add screen shows an input for them instead (AddPcSheet): its person types them
 * there, as this PC's own window asks (RelayPairingPrompt).
 */
export function approvalPrompt(device: AskingDevice, whole = false): string {
  const what = device.local_only === true ? "add this PC to your account" : device.intent === "account" ? "join your account" : "pair with this PC";
  // digits that are not six digits approve nothing (`answerOf`): the question does not ask for them
  if (!SIX_DIGITS.test(device.digits)) return `${plainLabel(device.label)} wants to ${what}, but its request came without six digits to compare, so it cannot be approved here. Press Enter to decline: `;
  const digits = `${device.digits.slice(0, 3)} ${device.digits.slice(3)}`;
  const adding = device.local_only === true;
  const here = adding ? " here" : "";
  const all = `Another request's digits end in ${device.digits.slice(3)} too, so type all six (${device.digits})${here} to approve, or press Enter to decline: `;
  const three = `${device.digits.slice(3)}${here} to approve, or press Enter to decline: `;
  const shows = adding ? `${plainLabel(device.label)} wants to ${what}. Type ${digits} on that device, or check that it shows the same number`
    : `${plainLabel(device.label)} wants to ${what}. Approve it only if its screen shows ${digits}`;
  return whole ? `${shows}. ${all}` : adding ? `${shows}, then type ${three}` : `${shows}. Type ${three}`;
}

/**
 * What a line typed at the prompt of the request that shows `digits` answers. Only those six digits approve it, with
 * or without the space between the halves, or the last three: a line begun for another request, or typed ahead of
 * any, does not carry this one's digits. With `whole`, only all six do: the last three are another request's too
 * (once in a thousand pairs), and a line typed for that one would carry them. Only an empty line (Enter by itself) declines it. Anything else is no answer
 * (null), a `y` typed out of habit and a mistyped digit among them: a decline ends the request for good, so it is not
 * read into a line that was not one, and the question is asked again. A request whose digits are not six digits is
 * approved by nothing (a bare Enter must never match digits that are missing).
 *
 * install.sh looks for this function by its name (`add_reads_answers`): its `--add` runs the add step only on a
 * release that has it. Keep the words `export function answerOf`.
 */
export function answerOf(line: string, digits: string, whole = false): "approve" | "decline" | null {
  // NFKC first: an input method left in its wide mode types the digits full-width (２２２), and they are the same digits
  const typed = line.normalize("NFKC").replace(/\s/g, "");
  if (typed === "") return "decline";
  if (!SIX_DIGITS.test(digits)) return null;
  return typed === digits || (!whole && typed === digits.slice(3)) ? "approve" : null;
}

function answer(lines: AsyncIterator<string>, signal: AbortSignal): Promise<IteratorResult<string>> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    lines.next().then((value) => { signal.removeEventListener("abort", stop); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", stop); reject(error); });
  });
}

export const NO_LINES: AsyncIterator<string> = { next: () => Promise.resolve({ value: undefined, done: true }) };

interface Line {
  readonly text: string;
  readonly under: object | null;
  readonly at: number;
}

/**
 * The terminal's lines, read one after another for as long as the waiting lasts. A terminal keeps a line typed while
 * nothing reads and hands it to the next read, so a read begun with a request's prompt would take a line typed before
 * it as that request's answer. With one read always open, every line is taken when it comes and marked with what was
 * asked about just then (`under`), and the one who waits takes them without waiting for one.
 */
export function typing(lines: AsyncIterator<string>, signal: AbortSignal, under: () => object | null, now: () => number) {
  const got: Line[] = [];
  let ended = false;
  let failed: unknown;
  let wake: (() => void) | null = null;
  const next = (): void => {
    answer(lines, signal).then((reply) => {
      if (reply.done) ended = true;
      else {
        got.push({ text: reply.value, under: under(), at: now() });
        next();
      }
      wake?.();
    }, (error: unknown) => { failed = error; ended = true; wake?.(); });
  };
  next();
  return {
    take: (): Line[] => got.splice(0),
    get ended() { return ended; },
    get failed() { return failed; },
    arrived: (): Promise<void> => new Promise((resolve) => { if (got.length > 0 || ended) resolve(); else wake = resolve; }),
  };
}

export interface WaitingDevice extends AskingDevice { readonly id: string }

export interface AnswerInput {
  readonly lines: AsyncIterator<string>;
  /**
   * `lines` is a terminal a person types at. Anything else (a pipe, a file, a closed stdin) answers nothing, whenever
   * its lines come: nobody compared the digits a line of `yes | ovis add` arrives under. Unset counts as not one.
   */
  readonly terminal?: boolean;
  /**
   * Discards what the terminal holds and nobody read: the lines sent, and what was typed and not sent. True when it
   * did. Called as a request's prompt first shows, so what was typed before the prompt is no part of its answer.
   * Where there is none, or it fails, the first line after the prompt answers nothing instead.
   */
  readonly discard?: () => boolean;
  readonly out: (text: string) => void;
  readonly signal: AbortSignal;
  readonly now?: () => number;
}


/**
 * The one who asks about requests at a terminal, one at a time, and tells which line answers which: `ovis add` and
 * `pair --approve` both ask through it. Only a line typed under the prompt of the request asked about, once that was
 * on the screen long enough to compare its digits (DWELL_MS), answers it. Every other line is dropped and said to
 * be, and none of them is ever kept for a later request.
 *
 * The terminal is read a line at a time (canonical mode), so when a line was begun is not seen, only when its Enter
 * came. What that leaves open is closed from outside: what the terminal holds is discarded as a request's prompt
 * first shows (`discard`), and the first line handed over after a request left the screen, after an answer was lost,
 * or after a prompt whose terminal could not be emptied, answers nothing (`held`). The cost: digits typed before a
 * prompt are discarded though the screen still shows them, so an Enter pressed at it is an empty line and declines
 * (docs/relay.md says so). What remains: keys pressed in
 * the moment after a prompt showed, before the person read it, are part of the line sent at it. Such a line
 * approves only if it is that request's own digits, and declines only if it is empty.
 */
export function asking(input: AnswerInput) {
  const { out } = input;
  const now = input.now ?? Date.now;
  const terminal = input.terminal === true;
  // the request asked about: one at a time. `shownAt`: when its prompt, with its digits, first was on the screen
  // `whole`: only all six of its digits approve it, from the start or since another request showed the same last three (`beside`)
  let open: { readonly id: string; readonly label: string; readonly digits: string; readonly device: WaitingDevice; whole: boolean; prompt: string; shownAt: number | null } | null = null;
  const seen = new Map<string, string>();
  let reply: "approve" | "decline" | null = null;
  let three = false;
  let atPrompt = false;
  // A request left the screen unanswered. The terminal hands a line over only when Enter is pressed, and it is
  // marked then: what was typed at that request's prompt and not sent comes with the next Enter, under whatever
  // is asked by then. So the next line handed over answers nothing, whenever it comes and whatever it says.
  // The same after an answer the server did not take (`lost`), and after a prompt shown at a terminal whose input
  // could not be discarded (`show`). Its value: why that line is dropped
  let held: string | null = null;
  const emptied = (): boolean => { try { return input.discard?.() === true; } catch { return false; } };
  // What is not a terminal is never read: it has ended, as far as answers go
  const keys = typing(terminal ? input.lines : NO_LINES, input.signal, () => open !== null && open.shownAt !== null ? open : null, now);
  let endSaid = !terminal;
  if (endSaid) out("This is not run in a terminal, so no request can be answered here: each is declined as it shows. Run this in a terminal to approve one (over ssh, run ssh -t).\n");
  const say = (text: string): void => { out(atPrompt ? `\n${text}` : text); atPrompt = false; };
  // The lines that came since the last look: the first after a request went away unanswered (`held`), one typed while
  // nothing was asked, before the prompt showed, or right as it did (a key pressed twice) answers nothing
  const sort = (): void => {
    let dropped: string | null = null;
    for (const line of keys.take()) {
      atPrompt = false;
      if (held !== null) {
        dropped = `${held}${open === null ? "" : " Answer again for the request shown now."}`;
        held = null;
        continue;
      }
      if (open !== null && line.under === open && open.shownAt !== null) {
        if (line.at - open.shownAt >= DWELL_MS) {
          if (reply !== null) continue;
          reply = answerOf(line.text, open.digits, open.whole);
          three = reply === "approve" && answerOf(line.text, open.digits, true) === null;
          // neither the digits nor Enter by itself: it declines nothing, and the question is asked again
          if (reply === null) {
            const typed = line.text.normalize("NFKC").replace(/\s/g, "");
            // Digits of another value, well formed: the strongest sign that this request is not the device the person
            // holds. It is said in so many words, with what declines, since the prompt shown again names this
            // request's digits and typing those approves it. (With `whole`, its own last three are not such a line.)
            dropped = SIX_DIGITS.test(open.digits) && /^(?:[0-9]{3}|[0-9]{6})$/.test(typed) && typed !== open.digits.slice(3)
              ? `${typed} are not this request's digits: ${open.label} shows ${open.digits.slice(0, 3)} ${open.digits.slice(3)}. If the device you are adding shows other digits than those, this request is not that device's: press Enter by itself to decline it, and do not type the digits below.`
              : `${!SIX_DIGITS.test(open.digits) ? "this request cannot be approved here" : open.whole ? "only all six digits shown approve this request" : "only the digits shown approve a request"}, and only Enter by itself declines it. Answer again.`;
          }
          continue;
        }
        if (reply === null) dropped = "it came as the request showed, too soon to have compared its digits. Compare them, then answer again.";
        continue;
      }
      dropped = open === null ? "no request is waiting for an answer."
        : "it was typed before the request shown now was asked about. Answer again for that one.";
    }
    if (dropped !== null) say(`That line answered nothing: ${dropped}\n`);
  };
  return {
    say,
    get open(): { readonly id: string; readonly label: string } | null { return open; },
    look(): void {
      sort();
      if (keys.failed !== undefined) throw keys.failed;
      if (keys.ended && !endSaid) {
        endSaid = true;
        say("The terminal's input ended (Ctrl+D): no request can be answered here any more, so each is declined as it shows. Run this again to answer them.\n");
      }
    },
    /**
     * Asks about a request from now on; its prompt goes out with `show`. `waiting`: the requests that wait now. When
     * another of them, or one asked about earlier in this run, shows the same last three digits, a line typed for
     * that one would carry them: this one then asks for all six, and only all six approve it.
     */
    ask(device: WaitingDevice, waiting: readonly WaitingDevice[]): void {
      const others = [...waiting.filter((other) => other.id !== device.id).map((other) => other.digits), ...[...seen].filter(([id]) => id !== device.id).map(([, digits]) => digits)];
      const whole = SIX_DIGITS.test(device.digits) && others.some((digits) => SIX_DIGITS.test(digits) && digits.slice(3) === device.digits.slice(3));
      seen.set(device.id, device.digits);
      open = { id: device.id, label: plainLabel(device.label), digits: device.digits, device, whole, prompt: approvalPrompt(device, whole), shownAt: null };
      reply = null;
    },
    get byThree(): boolean { return open !== null && !open.whole && reply === "approve" && three; },
    /**
     * `waiting`: the requests that wait now. A request asked about with its last three digits is asked about with
     * all six from the moment another one that ends in the same three waits beside it: a line typed for that one
     * would carry them. Three digits typed and not yet sent approve nothing then; all six, or a decline, stand.
     */
    beside(waiting: readonly WaitingDevice[]): void {
      if (open === null || open.whole || !SIX_DIGITS.test(open.digits)) return;
      const shown = open;
      if (!waiting.some((other) => other.id !== shown.id && SIX_DIGITS.test(other.digits) && other.digits.slice(3) === shown.digits.slice(3))) return;
      sort();
      shown.whole = true;
      shown.prompt = approvalPrompt(shown.device, true);
      const taken = reply === "approve" && three;
      if (taken) reply = null;
      if (reply !== null || shown.shownAt === null) return;
      const why = `nother request's digits end in ${shown.digits.slice(3)} too`;
      say(taken ? `That line answered nothing: a${why}, so only all six digits approve ${shown.label} now.\n` : `A${why}: only all six digits approve ${shown.label} now.\n`);
    },
    /** The request asked about ran out, was answered elsewhere, or the server restarted: its prompt ends, and so does a line typed for it. */
    gone(): void {
      if (open === null) return;
      const shown = open;
      say(`${shown.label} is no longer waiting.\n`);
      open = null;
      reply = null;
      sort();
      // what was typed at its prompt and not sent is still in the terminal: the next line handed over is dropped
      if (shown.shownAt !== null) held = "a request went away while it may have been typed.";
    },
    /**
     * The answer just taken did not reach the PC's server, or whether it did is not known. Until that was said, the
     * person may have typed on, for that request or the one they expected next: the next line handed over answers
     * nothing, whichever request is asked about by then (that one again, or another when the server took the answer).
     */
    lost(): void {
      held = "the answer before it may not have reached the Ovis on this PC, and it may have been typed meanwhile.";
    },
    get ended(): boolean { return keys.ended; },
    show(): void {
      sort();
      if (open !== null && !atPrompt && reply === null) {
        if (open.shownAt === null) {
          // What was typed before this prompt and not sent would come with the Enter pressed at it: it is discarded
          // now, once for a request (what is typed under its prompt stays when the prompt is shown again). Where it
          // cannot be, the first line after the prompt may have been begun before it, and answers nothing
          if (terminal && !keys.ended && !emptied()) held ??= "this terminal's input could not be emptied as the request showed, so it may have been begun before that.";
          open.shownAt = now();
        }
        out(open.prompt);
        atPrompt = true;
      }
    },
    get answered(): boolean { return open !== null && open.shownAt !== null && (reply !== null || keys.ended); },
    /**
     * The answer to the request asked about, which is then asked about no more: what was typed at its prompt
     * (`answerOf`); an input that ended (Ctrl+D), or is no terminal, declines.
     */
    answer(): { readonly id: string; readonly label: string; readonly decision: "approve" | "decline" } | null {
      if (open === null || open.shownAt === null || (reply === null && !keys.ended)) return null;
      const { id, label } = open;
      const decision = reply ?? "decline";
      open = null;
      reply = null;
      atPrompt = false;
      return { id, label, decision };
    },
    arrived: keys.arrived,
  };
}

/** What `ovis approve` says when its input is no terminal: it answers nothing, and declines nothing either. */
const NOT_A_TERMINAL = "This is not run in a terminal, so no request can be answered here. Nothing was declined: the requests keep waiting. Run this in a terminal to answer them (over ssh, run ssh -t).\n";

export interface ApproveOptions extends AnswerInput {
  readonly decide: (id: string, decision: "approve" | "decline") => Promise<"taken" | "gone" | "away">;
  /**
   * The requests that wait now (`GET /api/relay/pairings`), read again before an approval typed as the last three
   * digits is sent: one that came since the command started may end in the same three. It throws when the PC's
   * server gives no answer. Without it, only the requests the command started with are compared.
   */
  readonly list?: () => Promise<readonly WaitingDevice[]>;
}

/**
 * `pair --approve`: asks about each request that waits, one by one, as `ovis add` does (`asking`): a line counts only
 * for the request whose prompt it was typed under, and only once that was on the screen long enough to compare its
 * digits, so a line typed ahead or twice answers none of the requests that follow. The exit code.
 */
export async function approveWaiting(pairings: readonly WaitingDevice[], options: ApproveOptions): Promise<number> {
  const { out, signal } = options;
  // What is not a terminal answers nothing, so nothing is sent for it either: the requests keep waiting, the person's
  // own phone among them, for a run at a terminal or the app. (A decline ends a request for good; `ovis add --approve`,
  // whose run opened the window those requests came through, declines them as they show.)
  if (options.terminal !== true) {
    out(NOT_A_TERMINAL);
    return 1;
  }
  const desk = asking(options);
  for (const pairing of pairings) {
    desk.ask(pairing, pairings);
    for (;;) {
      desk.look();
      // Three digits approve a request only while no other waiting one ends in them: one may have come since the
      // command read the list, so it is read once more before such an approval is sent (as `ovis add --approve` does)
      if (desk.byThree && options.list !== undefined) {
        let waiting: readonly WaitingDevice[] | null = null;
        try { waiting = await options.list(); } catch {}
        if (waiting === null) {
          // not known whether another request shares them: the three digits approve nothing, and it is asked again
          out(`The waiting requests could not be read again just now, so the last three digits approved nothing. ${plainLabel(pairing.label)} is asked about again.\n`);
          desk.ask(pairing, pairings);
          continue;
        }
        desk.beside(waiting);
      }
      const answer = desk.answer();
      if (answer !== null) {
        const sent = await options.decide(answer.id, answer.decision);
        if (sent === "taken") out(answer.decision === "approve" ? "Approved.\n" : "Declined.\n");
        else if (sent === "gone") out(`${answer.label} is no longer waiting.\n`);
        else {
          if (desk.ended) { out("Your answer may not have reached the Ovis on this PC. Run this again once it answers.\n"); return 1; }
          // asked about again, never answered by itself, and not by a line typed meanwhile
          out(`Your answer may not have reached the Ovis on this PC. ${answer.label} is asked about again.\n`);
          desk.lost();
          desk.ask(pairing, pairings);
          continue;
        }
        break;
      }
      desk.show();
      if (desk.answered) continue;
      await new Promise<void>((resolve, reject) => {
        const stop = () => reject(signal.reason);
        if (signal.aborted) { stop(); return; }
        signal.addEventListener("abort", stop, { once: true });
        desk.arrived().then(() => { signal.removeEventListener("abort", stop); resolve(); }, reject);
      });
    }
  }
  return 0;
}

/** What a locked or strict PC says to its terminal (apps/host/lock-boundary.ts): nothing is approved here then. */
export function lockRefusal(code: "locked" | "strict"): string {
  return code === "locked"
    ? "This PC is locked, so no device can be approved from its terminal. Unlock it on its own screen, then run this again.\n"
    : "This PC cannot read its safety log, so no device can be approved from its terminal. Open it on its own screen, then run this again.\n";
}

/**
 * An account join waiting on this PC's own window (`GET /api/relay/joins`). A members join comes without its digits.
 * A first join (`digits`: asked while this PC had no member to approve it, as a PC added in one press has) comes with
 * them, for the own window's card to show; this terminal never shows them, and asks for them typed all the same.
 */
/** `list_held`: a block here keeps it out, as an Ovis from before `held_why` says it. */
export interface OwnJoin { readonly id: string; readonly label: string; readonly asked_at?: string; readonly digits?: string; readonly list_held?: boolean; readonly held_why?: string }

/**
 * Why this PC keeps that one device out (GET /api/relay/joins): a block here (`held`), or what `held_why` names
 * (apps/host/services/access/devices.ts KeptOut); `kept_out` for a reason this command does not know yet.
 */
type CannotSign = "held" | "freeze" | "account_hold" | "account_removed" | "untrusted" | "closed" | "locked" | "kept_out";

/** `held_why` as this command says it. A Revoke here keeps out no key approved here, so the joins never name one. */
const HELD_WHY: Readonly<Record<string, CannotSign>> = {
  block: "held", freeze: "freeze", account_hold: "account_hold", account_removed: "account_removed", untrusted: "untrusted", closed: "closed", locked: "locked",
};

/**
 * What a terminal says once this PC took the approval of `label`: it is let in at once. `cannot`: why the approval
 * here lets nobody in: this PC keeps that very device out (CannotSign). `command`: how this command is typed here.
 */
export function approvedWords(label: string, cannot: CannotSign | null = null, command = "ovis"): string {
  switch (cannot) {
    case "held":
      return `${label} was not let in here: a device was blocked on this PC, and until that block is lifted this PC keeps out every device that came after it. Lift the block on a device of your account that is older than it and signs in with two-step sign-in, or run ${command} recover on this PC, which lists the block with the command that lifts it. ${label} can open this PC after that.\n`;
    case "freeze":
      return `${label} was not let in here: your Ovis account keeps out every device that came after a device it blocked, and this PC keeps to that. Lift the block on a device of your account that is older than it and signs in with two-step sign-in, or run ${command} recover on this PC, which lists the block with the command that lifts it. ${label} can open this PC after that.\n`;
    case "account_hold":
      return `${label} was not let in here: your Ovis account holds new devices or this one back on this PC for now, and approving it here does not change that.\n`;
    case "account_removed":
      return `${label} was not let in here: its key was removed from your Ovis account, and this PC lets no removed key in, whoever approves it here.\n`;
    case "untrusted":
      return `${label} was not let in here: this PC holds an earlier pairing of its key whose time it cannot trust, and keeps that key out.\n`;
    case "closed":
      return `${label} was not let in: this PC cannot trust its account records right now, and lets no new device in. Open it on its own screen, or run ${command} recover there, then have ${label} ask again.\n`;
    case "locked":
      return `${label} was not let in: this PC is locked, and lets in only a device approved on its own screen. Unlock it there, then have ${label} ask again.\n`;
    case "kept_out":
      return `${label} was not let in here: this PC keeps it out, whoever approves it here.\n`;
    case null:
      return `${label} is let in; it opens this PC in a moment.\n`;
  }
}

/** Why this PC keeps this join out, as GET /api/relay/joins says of it; null when nothing does. */
export const cannotSign = (join: OwnJoin): CannotSign | null => join.held_why !== undefined ? Object.hasOwn(HELD_WHY, join.held_why) ? HELD_WHY[join.held_why]! : "kept_out"
  : join.list_held === true ? "held" : null;

/**
 * What `POST /api/relay/join` made of the six digits typed: `away` when its answer did not come. An approval this PC
 * took names what keeps that device out as it was taken (`held_why`, null: nothing), in place of `approved`, which
 * an Ovis that does not say it answers.
 */
export type JoinOutcome = "approved" | { readonly held_why: string | null } | "wrong_digits" | "gone" | "locked" | "strict" | "away";

/**
 * The join as an approval of it was answered: what keeps it out is what that answer says, which may have changed since
 * the join was listed (null: nothing does). An answer that does not say leaves the join as listed.
 */
export function answeredJoin(join: OwnJoin, answer: { readonly held_why?: unknown }): OwnJoin {
  if (answer.held_why !== null && typeof answer.held_why !== "string") return join;
  const { held_why: _listed, list_held: _held, ...rest } = join;
  return answer.held_why === null ? rest : { ...rest, held_why: answer.held_why };
}

export interface JoinOptions extends AnswerInput {
  readonly approve: (id: string, digits: string) => Promise<JoinOutcome>;
  /** this PC's account, which a first join's admission came from (GET /api/account/status); null or unset when not known */
  readonly account?: string | null;
  /** how this command is typed here, for a run at a terminal */
  readonly command?: string;
}

export const clockTime = (at: number): string => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** How a first join is named at this terminal: its device, the account its admission came from, and when it asked. */
export function firstJoinLead(join: OwnJoin, account: string | null | undefined): string {
  const asked = join.asked_at === undefined ? Number.NaN : Date.parse(join.asked_at);
  const about = [...typeof account === "string" ? [`from Ovis account ${shortAccount(account)}`] : [], ...Number.isFinite(asked) ? [`asked at ${clockTime(asked)}`] : []];
  return `${plainLabel(join.label)} asks to open this PC${about.length === 0 ? "" : ` (${about.join(", ")})`}.`;
}

/**
 * `ovis approve` for the account joins this PC's own window lists: the PC's terminal is the PC itself, so it asks as
 * that window does (apps/web/src/components/OwnJoins.tsx OwnJoinCard). A join a member could also approve (#28) and a first
 * join, which nobody but this PC may let in (docs/relay.md, "Who gets in"), are both let in only by all six
 * digits the new device shows, typed here: none are shown, three are not enough. The PC compares them
 * (pairing-approvals.ts decideTyped), and one wrong entry ends that join; the device may ask again. Enter by itself
 * leaves it waiting until its own deadline. A locked or strict PC refuses, and nothing more is asked. What is not a
 * terminal answers nothing, and names each first join with the way to let it in. The exit code.
 */
export async function approveJoins(joins: readonly OwnJoin[], options: JoinOptions): Promise<number> {
  const { out } = options;
  const command = options.command ?? "ovis approve";
  if (options.terminal !== true) {
    for (const join of joins) {
      if (join.digits !== undefined) out(`${firstJoinLead(join, options.account)} Run ${command} in a terminal on this PC and type the six digits ${plainLabel(join.label)} shows.\n`);
    }
    out(NOT_A_TERMINAL);
    return 1;
  }
  for (const join of joins) {
    const label = plainLabel(join.label);
    const first = join.digits !== undefined;
    const prompt = first ? `${firstJoinLead(join, options.account)} Type the six digits ${label} shows (one wrong entry ends this request), or press Enter to skip: `
      : `${label} asks to join your account. Type all six digits its screen shows to let it in (one wrong entry ends this request), or press Enter by itself to leave it waiting: `;
    for (;;) {
      const line = await askLine(options, prompt);
      if (line === null) { out("The terminal's input ended: nothing more is approved here.\n"); return 1; }
      const typed = line.normalize("NFKC").replace(/\s/g, "");
      if (typed === "") { out(`${label} is left waiting until its time runs out.\n`); break; }
      if (!SIX_DIGITS.test(typed)) { out(`That line answered nothing: only all six digits ${label} shows let it in. Answer again.\n`); continue; }
      const answer = await options.approve(join.id, typed);
      const outcome = typeof answer === "string" ? answer : "approved";
      if (outcome === "locked" || outcome === "strict") { out(lockRefusal(outcome)); return 1; }
      if (outcome === "away") { out("Your answer may not have reached the Ovis on this PC. Run this again once it answers.\n"); return 1; }
      const answered = outcome === "approved" ? answeredJoin(join, typeof answer === "string" ? {} : answer) : join;
      out(outcome === "approved" ? first || cannotSign(answered) !== null ? approvedWords(label, cannotSign(answered), command.replace(/ approve$/, "")) : `Approved: ${label} joins your account once it confirms.\n`
        : outcome === "wrong_digits" ? first ? `That is not the number ${label} shows, so it was not let in. To try again, have ${label} ask again, then run ${command} again.\n`
          : `That is not the number ${label} shows. It was not let in; it can ask again.\n`
        : `${label} is no longer waiting.\n`);
      break;
    }
  }
  return 0;
}

/**
 * One line typed at the terminal in answer to `prompt`; null when none can come (the input ended). What was typed
 * before the prompt is discarded as it shows, and a line that comes too soon after it to have been read (DWELL_MS: one
 * typed ahead where the input cannot be discarded, or a key pressed twice) answers nothing, and the prompt is shown
 * again. For a run that reads nothing else meanwhile: it reads one line at a time, and leaves no read open.
 */
export async function askLine(options: AnswerInput, prompt: string): Promise<string | null> {
  const now = options.now ?? Date.now;
  // Where the terminal's input cannot be emptied (Windows, no C library found), a line begun before the prompt comes
  // with the first Enter pressed at it, however late: that first line answers nothing, as `asking` does for a request
  let held = (() => { try { return options.discard?.() !== true; } catch { return true; } })();
  let shownAt = now();
  options.out(prompt);
  for (;;) {
    const reply = await answer(options.lines, options.signal);
    if (reply.done) { options.out("\n"); return null; }
    if (held) {
      held = false;
      shownAt = now();
      options.out(`That line answered nothing: this terminal's input could not be emptied as the question showed, so it may have been typed before it. Answer again.\n${prompt}`);
      continue;
    }
    if (now() - shownAt >= DWELL_MS) return reply.value;
    shownAt = now();
    options.out(`That line answered nothing: it came before the question could be read. Answer again.\n${prompt}`);
  }
}
