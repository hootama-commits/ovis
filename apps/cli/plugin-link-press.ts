/**
 * `add` by the account's one-press admission (apps/cli/plugin-link.ts): this PC waits for Add pressed on a device of
 * the account, takes that admission with its own key's proof, then lets in the first device that opens it once its
 * six digits are typed here.
 */
import { shortAccount } from "./plugin-cli.ts";
import { type LinkOptions, POLL_MS, DWELL_MS, PRESS_MS, PRESS_POLL_MS, PRESS_BACKOFF_MS, waitFor, LocalError, AwayError, type Api, relayOnline, plainLabel, cli, remaining, step, loginClosing } from "./plugin-link-local.ts";
import { SIX_DIGITS, typing, lockRefusal, type OwnJoin, approvedWords, cannotSign, answeredJoin, clockTime, firstJoinLead } from "./plugin-link-answers.ts";
import type { Device } from "./plugin-link-codes.ts";

/**
 * Whether this PC takes the account's admission from this terminal (POST /api/account/one-press): asked with no
 * account, which it refuses as `invalid_account` before it asks the account service anything. `not-own`: it does not
 * count this terminal as the PC itself (`owner_only`: a forwarded port, say). `off`: anything else (its Step 2 off, an
 * Ovis from before the route).
 */
export async function takesPress(api: Api): Promise<"press" | "off" | "not-own"> {
  try {
    await api("POST", "/api/account/one-press", { body: {} });
    return "off";
  } catch (error) {
    if (!(error instanceof LocalError)) throw error;
    return error.status === 400 && error.code === "invalid_account" ? "press" : error.code === "owner_only" ? "not-own" : "off";
  }
}

/**
 * What became of this PC's listing as a run without its add ends: taken off by this run; `gone`, a device of the
 * account removed it (No); `kept`, still listed, as this sign-in may remove only a listing it made and nobody admitted
 * (a device pressed Add just now, or an earlier run listed it); `failed`, not known.
 */
export type Unlisted = "removed" | "gone" | "kept" | "failed";

export interface Pressing {
  readonly signedIn: string;
  readonly name: string;
  /** when an earlier run listed this PC, which the account's devices offer Add for from then on; null for this run's listing */
  readonly listedAt: number | null;
  /** the account listed this PC as its own before this run (a device pressed Add before): no device offers Add for it any more */
  readonly confirmed: boolean;
  readonly unlist: () => Promise<Unlisted>;
  /** names the account that signed in as the one this PC's relay pass is asked under, which asks for the pass again */
  readonly named: () => Promise<void>;
  /** ends the sign-in, which nothing needs once this PC is added, after a listing a renewal took away went back */
  readonly signOut: () => Promise<void>;
  /** how the run names itself and what led to it: `ovis add`'s sign-in when unset (`ovis join` has an invite instead) */
  readonly words?: PressWords;
  /** told how the run ended, before it returns (`ovis join --json`) */
  readonly report?: (end: PressEnd) => void;
  /** when the account's devices stop offering Add for this PC, by the account service's own word (`ovis join`'s card_until) */
  readonly until?: number;
  /** with `confirmed`: how many asks find no admission before the run gives up (1 when unset) */
  readonly noneTries?: number;
  /** at the end of the wait, asks for the admission once more before the listing is taken off: an Add pressed in its last seconds */
  readonly askBeforeUnlist?: true;
  /**
   * Stopped (Ctrl+C), the listing is taken off first, within the ten seconds a stopped run has (plugin.ts stopOnSignals):
   * this PC's account is read with a short bound first, so a PC that just took its admission is not taken off
   */
  readonly stopFast?: true;
}

export interface PressWords {
  /** the command that is run again to finish, as typed */
  readonly command: string;
  /** what to do to start over once nothing is left of this run */
  readonly anew: string;
  /** the account this PC was to join, after "the one" and "the account": "you signed in to" */
  readonly chosen: string;
  /** the lines said as the wait for Add begins, with the time it lasts */
  readonly waiting: (name: string, lasts: string) => string;
  /** the last lines once this PC is added */
  readonly closing: string;
  /** said when no Add is offered for this PC and no admission waits for it */
  readonly noneWaiting: string;
}

/**
 * How a press ended: added (relay online or not); in another account; or not added, with whether the account still
 * lists this PC (null: not known). `late`: the listing was past its ten minutes before the wait began; `none_waiting`: no
 * Add is offered for it and none waited.
 */
export type PressEnd =
  | { readonly kind: "added"; readonly online: boolean }
  | { readonly kind: "elsewhere"; readonly account: string }
  | { readonly kind: "not_added"; readonly why: "late" | "none_waiting" | "timeout" | "stopped" | "failed"; readonly listed: boolean | null };

const listedAfter = (off: Unlisted): boolean | null => off === "kept" ? true : off === "failed" ? null : false;

/** How long `add` waits, once this PC is added, for the first device that opens it to ask for its six digits. */
const FIRST_JOIN_MS = 10 * 60_000;

/**
 * The end of `add` at a terminal, once this PC is in the account. A PC added in one press has no member yet, so the
 * first device that opens it sends a first join, which nobody but this PC may let in (docs/relay.md, "A PC with
 * no screen"), and a PC with no screen has no window to do that in: its terminal stands in, as `ovis approve` does.
 * For up to ten minutes it reads this PC's waiting joins (GET /api/relay/joins), asks about each first join by its
 * device, the account and when it asked, and lets it in once the six digits that device shows are typed here (POST
 * /api/relay/join, which compares them and ends that join at one wrong entry; the device may ask again). It never shows
 * the digits. A line answers only the question it was typed under, and only once that was on the screen long enough to
 * read (DWELL_MS); what the terminal held as a question first showed is discarded, as `asking` does. Enter by itself,
 * the input ending, Ctrl+C and the ten minutes end it, as does a device that got in through the account meanwhile (a
 * member or a row of the account's list that GET /api/devices did not show before, or such a row it showed that signs
 * in during the wait); each end says how to let a device in later. False, with nothing shown, where
 * this PC lists no joins to its terminal (an Ovis from before the route), or the run stopped before the first question.
 */
async function watchFirstJoins(options: LinkOptions, api: Api, watched: { readonly name: string; readonly account: string; readonly hint: string }): Promise<boolean> {
  const { out, signal } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;
  const { name, account, hint } = watched;
  const joins = async (): Promise<OwnJoin[]> => (await api<{ joins: OwnJoin[] }>("GET", "/api/relay/joins")).joins;
  // the devices that open this PC through its account; null when that could not be read just now
  const throughAccount = async (): Promise<Device[] | null> => {
    try { return (await api<{ devices: Device[] }>("GET", "/api/devices")).devices.filter((device) => device.account !== undefined || device.through_account === true); }
    catch (error) { if (signal.aborted) throw error; return null; }
  };
  try {
    await joins();
  } catch (error) {
    if (signal.aborted || error instanceof LocalError && (error.status === 404 || error.status === 405)) return false;
    if (!(error instanceof LocalError || error instanceof AwayError)) throw error;
  }
  // The devices that could open it already, and how far each was used: one that comes after them got in by itself, and
  // so did a row of the account's list that signs in after them. One press reads the account's list before it answers,
  // so the phone that pressed Add is usually such a row already, and it signs in with no join. GET /api/devices tells
  // that by the day it last signed in (`last_seen_at`, null before its first) and, to this PC's own window, by a session
  // that is up (`connection.since`). Taken at the next look when this read was not answered
  interface Usage { readonly seen: string | null; readonly since: string | null }
  const usage = (device: Device): Usage => ({ seen: device.last_seen_at ?? null, since: device.connection?.since ?? null });
  // a session that ended, or a day that went back, is no sign-in
  const signedIn = (before: Usage, device: Device): boolean => device.through_account === true
    && ((device.last_seen_at ?? null) !== null && device.last_seen_at !== before.seen || (device.connection?.since ?? null) !== null && device.connection?.since !== before.since);
  let known: ReadonlyMap<string, Usage> | null;
  try {
    const rows = await throughAccount();
    known = rows === null ? null : new Map(rows.map((device) => [device.id, usage(device)]));
  } catch { return false; }
  const stopAt = now() + FIRST_JOIN_MS;
  interface Question { readonly prompt: string; shownAt: number | null }
  const intro: Question = { prompt: `Open ${name} from My PCs on your phone. If the phone shows six digits, type them here (Enter to finish without): `, shownAt: null };
  let asked: (Question & { readonly id: string; readonly label: string; readonly join: OwnJoin }) | null = null;
  const current = (): Question => asked ?? intro;
  const seen = new Set<string>();
  let onScreen: Question | null = null;
  let atPrompt = false;
  // why the next line handed over answers nothing, whatever it says: it may have been begun under a question that is gone
  let held: string | null = null;
  let away = false;
  const say = (text: string): void => { out(atPrompt ? `\n${text}` : text); atPrompt = false; };
  const show = (): void => {
    const question = current();
    if (atPrompt && onScreen === question) return;
    if (question.shownAt === null) {
      // what was typed before this question and not sent would come with the Enter pressed at it
      let emptied = false;
      try { emptied = options.discard?.() === true; } catch {}
      if (!emptied) held ??= "this terminal's input could not be emptied as the question showed, so it may have been typed before it.";
      question.shownAt = now();
    }
    say(question.prompt);
    atPrompt = true;
    onScreen = question;
  };
  show();
  const keys = typing(options.lines, signal, current, now);
  try {
    for (;;) {
      for (const line of keys.take()) {
        atPrompt = false;
        const question = current();
        if (held !== null) { say(`That line answered nothing: ${held} Answer again.\n`); held = null; continue; }
        if (line.under !== question) { say("That line answered nothing: it was typed before the question shown now. Answer again.\n"); continue; }
        if (question.shownAt === null || line.at - question.shownAt < DWELL_MS) {
          say("That line answered nothing: it came before the question could be read. Answer again.\n");
          question.shownAt = now();
          continue;
        }
        const typed = line.text.normalize("NFKC").replace(/\s/g, "");
        if (typed === "") { say(`Finished without letting a device in. ${hint}`); return true; }
        if (asked === null) { say(`That line answered nothing: no device is asking to open this PC yet. Open ${name} from My PCs on your phone; what it asks shows here.\n`); continue; }
        const { id, label } = asked;
        if (!SIX_DIGITS.test(typed)) { say(`That line answered nothing: type all six digits ${label} shows, or press Enter by itself to finish without. Answer again.\n`); continue; }
        try {
          const answer = await api<{ held_why?: unknown } | undefined>("POST", "/api/relay/join", { body: { id, digits: typed } });
          say(approvedWords(label, cannotSign(answeredJoin(asked.join, answer ?? {})), cli(options)));
          return true;
        } catch (error) {
          if (signal.aborted || !(error instanceof LocalError || error instanceof AwayError)) throw error;
          asked = null;
          if (error instanceof AwayError) {
            // asked about again while it still waits, never answered by itself, nor by a line typed meanwhile
            seen.delete(id);
            held = "the answer before it may not have reached the Ovis on this PC, and it may have been typed meanwhile.";
            say(`Your answer may not have reached the Ovis on this PC. ${label} is asked about again if it is still waiting.\n`);
          } else if (error.code === "locked" || error.code === "strict") {
            say(`${lockRefusal(error.code)}${hint}`);
            return true;
          } else {
            say(error.code === "wrong_digits" ? `That is not the number ${label} shows, so it was not let in. Have ${label} ask again: its request shows here.\n`
              : error.code === "relay_pairing_gone" ? `${label} is no longer waiting.\n` : `Could not let ${label} in: ${error.reason}\n`);
          }
        }
      }
      if (signal.aborted) break;
      if (keys.ended) { say(`The terminal's input ended. ${hint}`); return true; }
      try {
        const waiting = (await joins()).filter((join) => join.digits !== undefined);
        if (away) { away = false; say("The Ovis on this PC answers again.\n"); }
        if (asked !== null && !waiting.some((join) => join.id === asked!.id)) {
          say(`${asked.label} is no longer waiting.\n`);
          if (asked.shownAt !== null) held = "a request went away while it may have been typed.";
          asked = null;
        }
        const next: OwnJoin | undefined = asked === null ? waiting.find((join) => !seen.has(join.id)) : undefined;
        if (next !== undefined) {
          seen.add(next.id);
          const label = plainLabel(next.label);
          asked = { id: next.id, label, join: next, prompt: `${firstJoinLead(next, account)} Type the six digits ${label} shows (one wrong entry ends this request), or press Enter to finish without: `, shownAt: null };
        }
        const rows = await throughAccount();
        if (rows !== null && known === null) known = new Map(rows.map((row) => [row.id, usage(row)]));
        // the device named may not be the phone in hand: the way to let that one in is said too
        const came = rows?.find((row) => { const before = known!.get(row.id); return before === undefined || signedIn(before, row); });
        if (came !== undefined) { say(`${plainLabel(came.label)} can open this PC now: it got in through your account. ${hint}`); return true; }
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof AwayError) {
          if (!away) say("The Ovis on this PC is not answering (is it restarting?). Waiting for it…\n");
          away = true;
        } else if (error instanceof LocalError) {
          say(`${error.code === "locked" || error.code === "strict" ? lockRefusal(error.code) : `Could not read which devices ask to open this PC: ${error.reason}\n`}${hint}`);
          return true;
        } else throw error;
      }
      if (now() >= stopAt) { say(`Stopped watching after 10 minutes. ${hint}`); return true; }
      show();
      const early = new AbortController();
      const pause = wait(Math.min(POLL_MS, Math.max(0, stopAt - now())), AbortSignal.any([signal, early.signal]));
      const first = await Promise.race([pause.then(() => "waited" as const), keys.arrived().then(() => "typed" as const)]);
      if (first === "typed") { pause.catch(() => undefined); early.abort(); }
    }
  } catch (error) {
    // the PC is added whatever went wrong here: that is not to be told as a failed add
    if (!signal.aborted) { say(`Stopped waiting for a device: ${error instanceof Error ? error.message : String(error)}. ${hint}`); return true; }
  }
  say(`Stopped. ${hint}`);
  return true;
}

/**
 * The end of `add`, once the person at this PC confirmed the account that signed in (or named it with --account): a
 * device signed in to that account presses Add on this PC's card ("Add this PC to your account?",
 * apps/web/src/components/UnconfirmedPcNotices.tsx), which is the account's one-press admission of it. This PC takes that
 * admission with its own key's proof (POST /api/account/one-press, apps/host/account/one-press.ts), asked every few seconds
 * until it has it, for as long as the card offers Add. Then its relay comes online. A run that ends otherwise (Ctrl+C,
 * the ten minutes, an error) first reads which account this PC is in: one in the account that signed in is said to be,
 * one in another account is reported, and for one in none the command tries to take its listing off that account's
 * list, which this sign-in may do only for a listing it made and nobody admitted, and says what is left.
 */
export async function addByPress(options: LinkOptions, api: Api, press: Pressing): Promise<number> {
  const { out, signal } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;
  const name = plainLabel(press.name);
  const words = press.words ?? addWords(options);
  const { command, anew, chosen } = words;
  const ended = (end: PressEnd, code: number): number => { press.report?.(end); return code; };
  const mine = shortAccount(press.signedIn);
  const startedAt = now();
  const stopAt = press.until ?? Math.min(startedAt + PRESS_MS, press.listedAt === null ? Infinity : press.listedAt + PRESS_MS);
  if (stopAt <= startedAt) {
    out(`An earlier ${command} listed this PC in your account at ${clockTime(press.listedAt!)}, more than 10 minutes ago, so your devices no longer offer Add for it. On a device of your account, choose No or Remove from my account on its card, then run ${command} again.\n`);
    return ended({ kind: "not_added", why: "late", listed: true }, 1);
  }
  // a terminal that went away takes no write: what is owed to this PC (its listing) comes first, then a word that may fail
  const tell = (text: string): void => { try { out(text); } catch {} };
  // `none`: this PC said it is in no account; otherwise that was not known
  const left = (off: Unlisted, finish: string, none: boolean): string => {
    const where = none ? "; it is in no account" : "";
    const said = {
      removed: `This PC was taken off your account's list${where}. ${anew}`,
      gone: `Your account no longer lists this PC (a device chose No)${where}. ${anew}`,
      kept: `${none ? "This PC is in no account yet, but your account still lists it." : "Your account still lists this PC."} ${finish}`,
      failed: `This PC${none ? " is in no account, but it" : ""} could not be taken off your account's list just now: choose No on its card on a device of your account, or run ${command} again.`,
    }[off];
    return none ? said : `${said} The Ovis on this PC did not say whether it is in an account: ${cli(options)} status says.`;
  };
  // the account this PC is in, read on a signal of its own (Ctrl+C aborted the run's): null for none, undefined when it did not answer
  const where = async (ms = 5_000): Promise<string | null | undefined> => {
    try { return (await api<{ account: string | null }>("GET", "/api/account/status", { signal: AbortSignal.timeout(ms) })).account; }
    catch { return undefined; }
  };
  // this PC took the admission: from here on it is in the account, whatever stops the run
  let bound = false;
  const added = async (): Promise<number> => {
    // in the account, which lists it now: its relay pass is asked for again (it was refused while unlisted), and the relay comes online
    await press.named();
    let online = true;
    try { await relayOnline(options, api); } catch (error) {
      if (signal.aborted || !(error instanceof LocalError || error instanceof AwayError)) throw error;
      online = false;
    }
    // what follows reads this PC only: the sign-in ends here, not with the run up to ten minutes later
    await press.signOut();
    // the first device that opens this PC asks for six digits only this PC may let in (a first join): here, at a
    // terminal, they are typed in the same run; elsewhere it is said where to type them
    const hint = `If your phone asks for six digits when you open ${name}, run ${cli(options)} approve on this PC and type them.\n`;
    if (!online) {
      out(`Added: this PC is in your account (${mine}), but its Ovis relay did not come online within 30 seconds. Your devices can open ${name} from My PCs once it does (${cli(options)} status says when).\n${hint}${words.closing}`);
      return ended({ kind: "added", online: false }, 0);
    }
    out("Added. ");
    const watched = options.terminal === true && options.isTty === true && await watchFirstJoins(options, api, { name, account: press.signedIn, hint });
    out(`${watched ? "" : `Open ${name} from My PCs.\n${hint}`}${words.closing}`);
    return ended({ kind: "added", online: true }, 0);
  };
  // in another account than the one this PC was to join: taken off that one's list, and both named
  const elsewhere = async (account: string): Promise<number> => {
    const off = await press.unlist();
    tell(`This PC joined another Ovis account (${shortAccount(account)}), not the one ${chosen} (${mine}). ${off === "removed" || off === "gone" ? `It is not on the list of the account ${chosen}.` : `It could not be taken off the list of the account ${chosen}; remove it there.`} If that was not you, open Settings → PCs & devices on this PC and choose Revoke all.\n`);
    return ended({ kind: "elsewhere", account }, 1);
  };
  // one ask: `added` once this PC took the admission, `none` while there is none, `slow` when the account service did
  // not answer this PC, `away` when this PC did not answer, `joined` when this PC is in an account by now
  const take = async (): Promise<"added" | "none" | "slow" | "away" | "joined"> => {
    try {
      await api("POST", "/api/account/one-press", { body: { account: press.signedIn } });
      bound = true;
      return "added";
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof AwayError) return "away";
      if (!(error instanceof LocalError)) throw error;
      if (error.code === "no_admission") return "none";
      if (error.code === "account_unavailable") return "slow";
      if (error.code === "in_account") return "joined";
      throw error;
    }
  };
  // in an account by now: the one this PC was to join (an answer of an earlier ask was lost, or a device paired meanwhile), or another
  const joined = async (): Promise<number | null> => {
    const account = await where();
    if (account === null || account === undefined) return null;
    return account === press.signedIn ? await added() : await elsewhere(account);
  };
  let away = false;
  let slow = false;
  let nones = 0;
  // from here on this PC is listed, so a run stopped anywhere below (this first request included) tries to unlist it
  try {
    // the window the listing opened takes digits approved here, which this way does not ask for
    await api("POST", "/api/relay/link/close").catch((error: unknown) => { if (signal.aborted || !(error instanceof LocalError || error instanceof AwayError)) throw error; });
    out(words.waiting(name, remaining(stopAt - startedAt)));
    for (;;) {
      const got = await take();
      if (got === "added") return await added();
      // an Add pressed before this run is taken at once, within its ten minutes; after them nothing offers Add again
      if (got === "none" && press.confirmed && ++nones >= (press.noneTries ?? 1)) {
        out(words.noneWaiting);
        return ended({ kind: "not_added", why: "none_waiting", listed: true }, 1);
      }
      if (got === "joined") {
        const end = await joined();
        if (end !== null) return end;
      }
      if (got === "away" && !away) out("The Ovis on this PC is not answering (is it restarting?). Waiting for it…\n");
      if (got !== "away" && away) out("The Ovis on this PC answers again.\n");
      away = got === "away";
      if (got === "slow" && !slow) out("The account service did not answer this PC just now. Still waiting…\n");
      slow = got === "slow";
      if (now() >= stopAt) break;
      await wait(Math.min(slow ? PRESS_BACKOFF_MS : PRESS_POLL_MS, stopAt - now()), signal);
    }
    // the time is up. A bind whose answer was lost is found first; then an Add that landed as it ran out keeps the
    // listing from being taken off, and is taken by one more ask
    const account = await where();
    if (account === press.signedIn) return await added();
    if (account !== null && account !== undefined) return await elsewhere(account);
    if (press.askBeforeUnlist) {
      const got = await take();
      if (got === "added") return await added();
      if (got === "joined") {
        const end = await joined();
        if (end !== null) return end;
      }
    }
    const off = await press.unlist();
    if (off === "kept") {
      const got = await take();
      if (got === "added") return await added();
      if (got === "joined") {
        const end = await joined();
        if (end !== null) return end;
      }
    }
    tell(`Nobody pressed Add for ${name} within 10 minutes of its listing. ${left(off, `On a device of your account, choose No or Remove from my account on its card, then run ${command} again.`, account === null)}\n`);
    return ended({ kind: "not_added", why: "timeout", listed: listedAfter(off) }, 1);
  } catch (error) {
    if (!signal.aborted && !(error instanceof LocalError || error instanceof AwayError)) throw error;
    if (signal.aborted && press.stopFast) {
      const account = bound ? press.signedIn : await where(1_000);
      if (account === press.signedIn) {
        tell(`Stopped. This PC is in Ovis account ${mine} all the same: your devices can open ${name} from My PCs once its relay is online. If that is not your account, run ${cli(options)} logout now.\n`);
        return ended({ kind: "added", online: false }, 0);
      }
      if (account !== null && account !== undefined) return await elsewhere(account);
      const off = await press.unlist();
      tell(`Stopped. ${left(off, `A device may have pressed Add just now. Run ${command} again to finish adding it.`, account === null)}\n`);
      return ended({ kind: "not_added", why: "stopped", listed: listedAfter(off) }, 1);
    }
    const reason = error instanceof LocalError ? error.reason : error instanceof Error ? error.message : String(error);
    const lead = signal.aborted ? "Stopped." : `Could not add this PC: ${reason.replace(/[.\s]*$/, ".")}`;
    // this PC may have taken the admission meanwhile (a Ctrl+C as an ask answered, or during the relay's wait)
    const account = await where();
    if (account === press.signedIn) {
      tell(`${lead} This PC is in Ovis account ${mine} all the same: your devices can open ${name} from My PCs once its relay is online. If that is not your account, run ${cli(options)} logout now.\n`);
      return ended({ kind: "added", online: false }, 0);
    }
    if (account !== null && account !== undefined) return await elsewhere(account);
    const off = await press.unlist();
    const finish = `Run ${command} again to finish adding it.`;
    tell(`${lead} ${left(off, signal.aborted ? `A device may have pressed Add just now. ${finish}` : finish, account === null)}\n`);
    return ended({ kind: "not_added", why: signal.aborted ? "stopped" : "failed", listed: listedAfter(off) }, 1);
  }
}

/** `ovis add`'s words for the press: a sign-in on this PC chose the account. */
function addWords(options: LinkOptions): PressWords {
  const command = `${cli(options)} add`;
  return {
    command, anew: `Run ${command} to try again.`, chosen: "you signed in to", closing: loginClosing(options),
    waiting: (name, lasts) => [
      ...step([`This PC is listed in your account as ${name}.`]),
      "",
      "2/2  Press Add on a device of your account",
      ...step([`Open Ovis on your phone or another PC and press Add for ${name}.`, `Waiting… (up to ${lasts}, Ctrl+C to stop)`]),
      "",
    ].join("\n"),
    noneWaiting: `Your account lists this PC already, so your devices offer no Add for it, and no Add pressed in the last 10 minutes waits for it. Run ${command} --approve, then choose Add on this PC in Ovis on a device of your account and compare its number here.\n`,
  };
}
