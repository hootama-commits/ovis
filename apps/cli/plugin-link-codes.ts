/**
 * The codes a device takes from this PC's terminal (apps/cli/plugin-link.ts): `link --code`, the code to type and
 * the relay QR code, and `link --qr`, the one QR code that adds this PC to the account that signed in.
 */
import { decodeOffer } from "../../packages/mux/relay-offer.ts";
import { shortAccount } from "./plugin-cli.ts";
import { type LinkOptions, POLL_MS, WAITING_MS, DWELL_MS, MAX_CODES, ALONE_MS, SWEEP_MS, CLEAR_ROUNDS, CLEAR_READS, CLEAR_RETRY_MS, SCREEN_ON, SCREEN_OFF, SCREEN_CLEAR, waitFor, qr, LocalError, AwayError, type ForAccount, NO_CODE_STARTED, CODE_ENDED, OLDER_PC, type Mine, mineOf, onMachine, type Api, relayOnline, plainLabel, groups, cli, appHost, remaining, loginClosing } from "./plugin-link-local.ts";
import { NO_LINES, typing } from "./plugin-link-answers.ts";

export async function linkWithCode(options: LinkOptions, api: Api): Promise<number> {
  const { out, signal } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;
  await relayOnline(options, api);
  // the code this run made, as its answers named it: only that one is taken back, not one started since. A refusal of
  // both made nothing, and leaves whatever is pending alone
  let mine: Mine | null = null;
  try {
    for (;;) {
      // the code first: it starts a new pairing, which the offer then carries (RelayPanel CompactRelay);
      // the offer comes whether the code did or not, since its QR code still pairs
      let code: ({ code: string; expires_at: string; server_id: string; app?: string } & ForAccount) | null = null;
      let refused = "";
      let offer: { url: string; expires_at: string } & ForAccount;
      try {
        try {
          code = await api<{ code: string; expires_at: string; server_id: string; app?: string } & ForAccount>("POST", "/api/relay/code");
          // this run's from here on, by its id. One from an Ovis that names none is told only by the QR code that carries it
          mine = mineOf(undefined, code.pairing?.id);
        } catch (error) {
          if (!(error instanceof LocalError) || onMachine(error)) throw error;
          refused = error.reason;
        }
        // the QR code carries this round's code while it is pending, else one of its own: never one made elsewhere
        offer = await api<{ url: string; expires_at: string } & ForAccount>("POST", "/api/relay/offer", { headers: { "x-ovis-pairing": code?.pairing?.id ?? "new" } });
      } catch (error) {
        if (!onMachine(error)) throw error;
        out(`This PC runs the machine profile, which takes devices through its Ovis account, not with a code. Run ${cli(options)} add to add this machine to your Ovis account; every device of that account can then use it.\n`);
        return 1;
      }
      const decoded = decodeOffer(offer.url);
      if (decoded === null) throw new LocalError("The relay's pairing link did not parse.");
      mine = mineOf(decoded.code, offer.pairing?.id) ?? mine;
      // a code to type that the QR code does not carry ended as the QR code was made: it is not shown
      if (code !== null && offer.pairing !== undefined && code.pairing?.id !== offer.pairing.id) {
        code = null;
        refused = "it ended as the QR code was made";
      }
      const until = Math.min(code === null ? Infinity : Date.parse(code.expires_at), Date.parse(offer.expires_at));
      const left = remaining(Math.max(0, until - now()));
      out([
        "",
        ...code !== null
          ? [`Code to type: ${code.code}   (works once, expires in ${left})`, `On the other device, open ${code.app === undefined ? appHost(options, offer.url) : new URL(code.app).host}, choose Pair with a code and type it,`, "or scan this QR code with the phone's camera:"]
          : [`No code to type this time (${refused}).`, `Scan this QR code with the phone's camera (expires in ${left}):`],
        "",
        qr(offer.url),
        `That device then shows an ID: pair only if it matches this PC's ID, every group: ${groups(code?.server_id ?? decoded.server_id)}`,
        "A new one comes when this one runs out. Press Ctrl+C to stop.",
        "",
      ].join("\n"));
      await wait(Math.max(1_000, until - now()), signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    if (mine !== null) await takeBack(api, out, mine);
  }
  return 0;
}

/**
 * Takes back what --code made, however it ends (Ctrl+C, an error): the six-digit code the QR code
 * carries, and with it the typed code bound to it. With a signal of its own, since Ctrl+C aborted the
 * command's. `mine` names the pairing it made, so one started since (in Settings, on another device)
 * stays.
 */
async function takeBack(api: Api, out: (text: string) => void, mine: Mine): Promise<void> {
  const ended = await endCode(api, mine);
  if (ended === "both") out("Stopped: the code and the QR code no longer work.\n");
  else if (ended === "gone") out("Stopped: the code had already ended on this PC.\n");
  else if (ended === "typed") out("Stopped: the code no longer works. The QR code works until it runs out, as this Ovis cannot take it back.\n");
  else out(`Stopped, but taking the code back was not confirmed (${ended.failed}): it may work until it runs out.\n`);
}

async function endCode(api: Api, mine: Mine): Promise<"both" | "gone" | "typed" | { readonly failed: string }> {
  const signal = AbortSignal.timeout(5_000);
  try {
    const answer = await api<{ cancelled?: boolean }>("POST", "/api/devices/pair/cancel", { signal, body: mine });
    return answer.cancelled === false ? "gone" : "both";
  } catch (error) {
    try {
      if (!(error instanceof LocalError && error.status === 404)) throw error;
      await api("POST", "/api/relay/code/cancel", { signal });
      return "typed";
    } catch (failure) {
      return { failed: failure instanceof Error ? failure.message : String(failure) };
    }
  }
}

export interface Device {
  readonly id: string; readonly label: string; readonly created_at: string; readonly via_relay?: true; readonly account?: string;
  /** on a member another member brought in: that member's id. A member without it linked itself */
  readonly added_by?: string;
  /** let in by the list of the account this PC is in, never by a code: that account vouches for it */
  readonly through_account?: true;
  /** on a row `through_account`: the day it last signed in here (null before its first sign-in) */
  readonly last_seen_at?: string | null;
  /** to this PC's own window: while one of its sessions is up, and since when */
  readonly connection?: { readonly since: string };
}

/**
 * Who put this PC in `account`: the member that linked itself, never a device that only holds the code, nor one of
 * the account's devices that member then brought in (`added_by`), whose rows are the newer ones. The one that came
 * since `known` was read; without one, the one paired before (it linked itself meanwhile). Null when that is not one
 * device: no row is a member, several linked themselves, or this Ovis does not tell who brought a member in.
 */
function addedBy(devices: readonly Device[], known: ReadonlySet<string>, account: string): Device | null {
  const linked = devices.filter((device) => device.account === account && device.added_by === undefined);
  const came = linked.filter((device) => !known.has(device.id));
  const one = came.length > 0 ? came : linked;
  return one.length === 1 ? one[0]! : null;
}

const labels = (devices: readonly Device[]): string => devices.map((device) => plainLabel(device.label)).join(", ");

/** What became of a device whose removal was asked for: `joined` when the account that signed in vouches for it by now, so it stays. */
interface Outcome { readonly device: Device; readonly result: "removed" | "gone" | "joined" | { readonly failed: string } }

function removals(outcomes: readonly Outcome[], unkept: boolean): string {
  const removed = outcomes.filter(({ result }) => result === "removed").map(({ device }) => device);
  const one = removed.length === 1;
  return [
    ...removed.length === 0 ? [] : [` ${labels(removed)} paired with this PC since the code was shown and ${one ? "was" : "were"} removed${unkept ? `: nobody kept ${one ? "it" : "them"}` : ""}.`],
    ...outcomes.flatMap(({ device, result }) => typeof result === "string" ? [] : [` ${plainLabel(device.label)} could not be removed (${result.failed}): revoke it in Settings → PCs & devices on this PC.`]),
  ].join("");
}

interface Joining {
  readonly signedIn: string;
  readonly status: () => Promise<{ account: string | null; enrolling?: boolean }>;
  /** `--print`, or no terminal: the QR code is written as lines that stay, not on a screen of its own */
  readonly plain: boolean;
  readonly unlist: () => Promise<boolean>;
  /** names the account that signed in as the one this PC's relay pass is asked under, whatever was named since */
  readonly name: () => Promise<void>;
  readonly tend: () => Promise<void>;
}

/**
 * The end of `add`: one QR code (and its code to type) that a device signed in to the account scans. That device is
 * paired by the code alone, links itself as this PC's first member, lists the PC and enrolls it
 * (apps/web/src/lib/relay/accountController.ts): nothing is approved here. So the code is a key to this PC, and is kept like
 * one: on a screen of its own that goes when a device got in, when the run stops and on Ctrl+C; taken back however
 * the run ends; three codes at most; and never shown again once a device paired. It ends well only once this PC is
 * in the account that signed in, with that account's other devices in, and names the device that added it.
 *
 * The code is asked for for the account that signed in (`x-ovis-expect-account`; docs/relay.md, "Who gets
 * in"), and is taken only when the PC's answer repeats that account. A device that pairs with such a code is in
 * no list until it linked itself into that account (one of another account, or signed in to none, is turned away),
 * and the PC ends the code itself once it is in the account: so a device that shows in the list did not come by that
 * code, and ends nothing. The code's id tells, at every look, whether it is still the pending one; one that ended
 * otherwise ends the run, which says why. With an older Ovis on this PC the command says so on each QR code's screen
 * (once with --print), and keeps what follows.
 *
 * The code admits whoever holds it, through the relay or at this PC's own address, so every device that came since
 * the first code is one it let in. One whose row names the account that signed in here is taken as that account's:
 * it is not asked about. That is the device's own word, not a proof: the first member of an account on a PC links
 * itself, by a record its own key signed, and names its account in it (docs/account.md, rule 4), and the account
 * service keeps no device keys to check that against (rule 7). A changed client that learned the account's id could
 * so pass as its device (docs/account.md, "What this does not protect against"). Any other device is named and asked
 * about, and removed unless the person types keep,
 * whether or not this PC joined that account meanwhile by another device. Nothing else keeps one: a run that ends
 * with such a device unanswered for (Ctrl+C, a SIGTERM, the terminal closing, the 30 minutes, an error) removes it.
 * A PC that ended in another account than the one that signed in was put there by a device the code let in, which
 * anyone signed in to any account can be: every device that came since the first code is then removed without a
 * question, that account's members among them, since a PC with no screen has no other place to revoke them. Each
 * look reads the account and the devices before a code is renewed, so no code is made once a device got in.
 */
export async function addByQr(options: LinkOptions, api: Api, joining: Joining): Promise<number> {
  const { out, signal } = options;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;
  // the devices a code may have let in: one the account's own list let in came by no code, and that account vouches for it
  const devices = async (within?: AbortSignal): Promise<Device[]> => (await api<{ devices: Device[] }>("GET", "/api/devices", within === undefined ? {} : { signal: within })).devices
    .filter((device) => !device.through_account);
  const startedAt = now();
  const stopAt = startedAt + WAITING_MS;
  // the window the listing opened is for approving here, which this way does not do: nothing is taken through it.
  // A server that does not answer just now keeps it for its ten minutes, in which nothing is approved here either
  await api("POST", "/api/relay/link/close").catch((error: unknown) => { if (signal.aborted || !(error instanceof LocalError || error instanceof AwayError)) throw error; });
  // the devices this PC had before any code was shown: no code is shown until they are known
  let known: ReadonlySet<string>;
  for (;;) {
    try { known = new Set((await devices()).map((device) => device.id)); break; } catch (error) {
      if (signal.aborted || !(error instanceof AwayError) || now() >= stopAt) throw error;
      await wait(POLL_MS, signal);
    }
  }
  let minted = 0;
  let mine: Mine | null = null;
  // the last look read that code as live: a device that paired with it in time may still be linking, so it is neither
  // renewed nor taken back for the 30 minutes until it is not
  let linking = false;
  // this PC makes its codes for the account that signed in (`ForAccount`), and the id of the one out; `lost`: the id of
  // one this PC no longer knew, which was said. `older`: an Ovis from before that, said once with --print (each of
  // its QR codes says it on its own screen otherwise)
  let tied = false;
  let pinned: string | null = null;
  let lost: string | null = null;
  let older = false;
  const forAccount = { headers: { "x-ovis-expect-account": joining.signedIn } };
  let card: { readonly url: string; readonly typed: string | null; readonly typedApp: string; readonly refused: string; readonly serverId: string; readonly until: number } | null = null;
  let screen = false;
  let drawnFor = "";
  let atPrompt = false;
  const say = (text: string): void => { out(atPrompt ? `\n${text}` : text); atPrompt = false; };
  const sizeNow = () => joining.plain ? null : options.size?.() ?? null;
  const draw = (): void => {
    if (card === null) return;
    const size = sizeNow();
    drawnFor = size === null ? "" : `${size.columns}x${size.rows}`;
    const left = remaining(Math.max(0, card.until - now()));
    const code = qr(card.url).replace(/\n+$/, "").split("\n");
    const width = Math.max(...code.map((row) => row.length));
    const head = ["2/2  Let this PC in", "", "Scan this QR code with a device that is signed in to this Ovis account. It adds this PC to the account; there is no number to type.", ...!tied && !joining.plain ? [OLDER_PC] : [], ""];
    const tail = [
      ...card.typed !== null
        ? [`Code to type: ${card.typed}   (works once, expires in ${left})`, `Or, on that device, open ${card.typedApp}, choose Pair with a code and type it.`]
        : [`No code to type this time (${card.refused}). The QR code expires in ${left}.`],
      `No device in the account yet? Open ${appHost(options, card.url)} on your phone, sign in, then scan.`,
      `That device then shows an ID: pair only if it matches this PC's ID, every group: ${groups(card.serverId)}`,
      "Anyone who can read this screen can pair with this PC while the code is shown.",
      `${minted < MAX_CODES ? "A new one comes when this one runs out. " : ""}Press Ctrl+C to stop.`,
    ];
    const rows = (lines: readonly string[], columns: number): number => lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / columns)), 0);
    // the other screen keeps nothing that scrolled off it: a code that does not fit is not drawn until the window grew
    const fits = size === null || (size.columns >= width && size.rows > rows(head, size.columns) + code.length + rows(tail, size.columns));
    const text = [...head, ...fits ? code : [`This window is too small for the QR code (it needs ${width} columns and ${code.length + head.length + tail.length + 1} rows). Make it larger and the code is drawn, or type the code.`, ""], ...tail];
    if (joining.plain) { out(["", ...text, ""].join("\n")); return; }
    out(`${screen ? "" : SCREEN_ON}${SCREEN_CLEAR}${text.join("\n")}\n`);
    screen = true;
  };
  // A terminal that went away (its window closed, the ssh session dropped) takes no write, and one that fails can
  // end the process on the spot (plugin.ts). So as a run ends, what it owes this PC comes before any word: the code is
  // taken back (`retract`) and the devices nobody kept are removed (`sweep`), and only then is the screen left
  // (`leave`) and anything said, by a write that may fail (`tell`)
  const tell = (text: string): void => { try { say(text); } catch {} };
  const retract = async (): Promise<Awaited<ReturnType<typeof endCode>> | null> => {
    card = null;
    if (mine === null) return null;
    const owned = mine;
    mine = null;
    return await endCode(api, owned);
  };
  const leave = (ended: Awaited<ReturnType<typeof retract>>, used: boolean): void => {
    if (screen) {
      screen = false;
      try { out(SCREEN_OFF); } catch {}
    }
    if (ended === null) return;
    if (ended === "both") { if (!used) tell("The code and the QR code no longer work.\n"); }
    else if (ended === "gone") { if (!used) tell("The code had already ended on this PC.\n"); }
    else if (ended === "typed") tell("The code no longer works. The QR code works until it runs out, as this Ovis cannot take it back.\n");
    else tell(`Taking the code back was not confirmed (${ended.failed}): it may work until it runs out.\n`);
  };
  /** The code back from the PC, then off the screen: once a device got in (`used`), or however the run ends. */
  const end = async (used: boolean): Promise<void> => leave(await retract(), used);
  /** A refusal that started no code (NO_CODE_STARTED), in a sentence of its own when this command sent what was refused. */
  const refusal = (error: LocalError): LocalError => error.code === "pairing_gone"
    ? new LocalError(`Another pairing code was made on this PC (in Settings, by ${cli(options)} pair, or by another run) after this run's: it is left as it is, and no QR code is shown. Run ${cli(options)} add again.`, error.status, error.code)
    : error.code !== "invalid_account" ? error
    : new LocalError(`The Ovis on this PC did not take the id of the account you signed in to (${shortAccount(joining.signedIn)}) for its code (${error.message})`, error.status, error.code);
  const mint = async (): Promise<void> => {
    minted++;
    pinned = null;
    let typed: ({ code: string; expires_at: string; server_id: string; app?: string } & ForAccount) | null = null;
    let refused = "";
    try { typed = await api<{ code: string; expires_at: string; server_id: string; app?: string } & ForAccount>("POST", "/api/relay/code", forAccount); } catch (error) {
      if (!(error instanceof LocalError)) throw error;
      // nothing was started, and the code pending stays as it was: neither taken back here nor counted as this round's
      if (NO_CODE_STARTED.has(error.code)) throw refusal(error);
      refused = error.reason;
    }
    // the typed code is this run's from here on, and is taken back by its id however the run ends, shown or not. One
    // from an Ovis that names none is told only by the QR code that carries it
    const made = typed?.pairing?.id;
    if (made !== undefined) mine = { id: made };
    // the QR code carries this round's typed code, named by its id, else a fresh one (`x-ovis-pairing`). An id no
    // longer pending (another run, Settings or `ovis pair` made a code since) is refused, and nothing is started
    let offer: { url: string; expires_at: string } & ForAccount;
    try {
      offer = await api<{ url: string; expires_at: string } & ForAccount>("POST", "/api/relay/offer", { headers: { ...forAccount.headers, "x-ovis-pairing": made ?? "new" } });
    } catch (error) {
      if (!(error instanceof LocalError)) throw error;
      // the offer started nothing of its own: this round's typed code, or the code shown before, is what stays to take back
      throw refusal(error);
    }
    const decoded = decodeOffer(offer.url);
    if (decoded === null) throw new LocalError("The relay's pairing link did not parse.");
    // The QR code's code is shown and taken back only when the PC's answer names it as the code asked for: this round's
    // typed code, or with none a fresh one. Any other is left as it is. An older Ovis names none: its code is shown
    // with OLDER_PC, and taken back by its six digits
    const own = offer.pairing === undefined ? made === undefined : made === undefined || offer.pairing.id === made;
    if (!own) throw new LocalError(`This PC's QR code carries a code made elsewhere (in Settings, by ${cli(options)} pair, or by another run): it is not shown, and is left as it is. Run ${cli(options)} add again.`);
    mine = mineOf(decoded.code, offer.pairing?.id) ?? mine;
    offered = true;
    // the QR code's code is the one the PC made for the account that signed in, or one from an older Ovis
    tied = offer.expect_account !== undefined;
    for (const answer of [offer, typed]) {
      if (answer?.expect_account !== undefined && answer.expect_account !== joining.signedIn) {
        throw new LocalError(`The Ovis on this PC made its code for another Ovis account (${shortAccount(answer.expect_account)}) than the one you signed in to (${shortAccount(joining.signedIn)}). Run ${cli(options)} add again.`);
      }
    }
    pinned = offer.pairing?.id ?? null;
    if (!tied && !older && joining.plain) {
      older = true;
      say(`${OLDER_PC}\n`);
    }
    card = { url: offer.url, typed: typed?.code ?? null, typedApp: typed?.app === undefined ? appHost(options, offer.url) : new URL(typed.app).host, refused, serverId: typed?.server_id ?? decoded.server_id, until: Math.min(typed === null ? Infinity : Date.parse(typed.expires_at), Date.parse(offer.expires_at)) };
    draw();
  };
  // a device got in, or this PC joined an account: from then on no code is shown again, whatever becomes of that device
  let over = false;
  let offered = false;
  const seen = new Map<string, number>();
  const settled = new Set<string>();
  let unremoved = false;
  let account: string | null = null;
  let strays: Device[] = [];
  /**
   * The devices the code let in that nobody vouched for: not in `known`, not answered for, and no member of the
   * account that signed in. A row tells its own account, so one that linked itself counts as a member from the list
   * alone, also when the account was read before it did. That account is what the device named when it linked
   * itself, which nothing here can check (see above). A member of any other account is vouched for by nobody here.
   */
  const unvouched = (list: readonly Device[]): Device[] => list.filter((device) => !known.has(device.id) && !settled.has(device.id) && device.account !== joining.signedIn);
  /**
   * Removes devices nobody vouched for, each unless the account that signed in vouches for it by now
   * (`x-ovis-unless-account`, which the PC checks as it removes): one that linked itself since the list was read
   * stays. `within`: as the run ends, with a signal of its own (Ctrl+C aborted the command's); nothing is thrown then.
   */
  const remove = async (targets: readonly Device[], within?: AbortSignal): Promise<Outcome[]> => {
    const outcomes: Outcome[] = [];
    for (const device of targets) {
      try {
        await api("DELETE", `/api/devices/${encodeURIComponent(device.id)}`, { headers: { "x-ovis-unless-account": joining.signedIn }, ...within === undefined ? {} : { signal: within } });
        outcomes.push({ device, result: "removed" });
      } catch (error) {
        if (within === undefined && signal.aborted) throw error;
        if (error instanceof LocalError && error.status === 404) outcomes.push({ device, result: "gone" });
        else if (error instanceof LocalError && error.code === "account_member") outcomes.push({ device, result: "joined" });
        else outcomes.push({ device, result: { failed: error instanceof Error ? error.message : String(error) } });
      }
    }
    return outcomes;
  };
  const listed = async (within?: AbortSignal): Promise<Device[] | { readonly unread: string }> => {
    for (let attempt = 1; ; attempt++) {
      try { return await devices(within); } catch (error) {
        if (within === undefined && signal.aborted) throw error;
        const unread = error instanceof Error ? error.message : String(error);
        if (attempt >= CLEAR_READS) return { unread };
        try { await wait(CLEAR_RETRY_MS, within ?? signal); } catch (stopped) {
          if (within === undefined) throw stopped;
          return { unread };
        }
      }
    }
  };
  /**
   * Removes every device nobody vouched for, without a question, looking again until none is left: one that took the
   * code just before it was taken back shows only now, and a member of another account brings that account's other
   * devices in meanwhile. `from`: the devices as just read; null reads them. `open`: why it cannot be told that none
   * is left, null when the last read showed none. The devices could not be read (`unread`; those of the last look
   * are removed all the same), or more kept coming than it looks again for (`more`).
   */
  const clear = async (from: readonly Device[] | null, within?: AbortSignal): Promise<{ readonly outcomes: Outcome[]; readonly open: { readonly unread: string } | "more" | null }> => {
    const outcomes: Outcome[] = [];
    const tried = new Set<string>();
    let list = from;
    let open: { readonly unread: string } | "more" | null = null;
    for (let round = 0; ; round++) {
      if (list === null) {
        const read = await listed(within);
        if (Array.isArray(read)) {
          list = read;
          open = null;
        } else {
          open = read;
          if (round > 0) break;
          list = strays;
        }
      }
      const targets = unvouched(list).filter((device) => !tried.has(device.id));
      if (targets.length === 0) break;
      if (round >= CLEAR_ROUNDS) {
        open = "more";
        break;
      }
      for (const device of targets) tried.add(device.id);
      outcomes.push(...await remove(targets, within));
      list = null;
    }
    return { outcomes, open };
  };
  let asking = null as { readonly key: string; readonly devices: readonly Device[]; readonly prompt: string; readonly alone: boolean; shownAt: number | null } | null;
  let keys: ReturnType<typeof typing> | null = null;
  let reply = null as string | null;
  let added = false;
  let enrollingSaid = false;
  let parting: string | null = null;
  let away = false;
  let codeless: "relay" | "away" | null = null;
  // A question left the screen unanswered (other devices to ask about, this PC joined an account, or the device became
  // a member). The terminal hands a line over only when Enter is pressed: what was typed at that question and not
  // sent comes with the next Enter, under whatever is asked by then. So the next line handed over answers nothing,
  // whenever it comes and whatever it says (as `held` in linkToAccount)
  let held = false;
  // Only a line that came under the question asked, once it was on the screen long enough to read (DWELL_MS), answers
  // it: the terminal is read from the first question on, and hands over then what was typed before it. Every other
  // line is dropped and said to be, and the question is asked again
  const sort = (): void => {
    if (keys === null || asking === null || asking.shownAt === null) return;
    let dropped: string | null = null;
    for (const line of keys.take()) {
      atPrompt = false;
      if (held) {
        held = false;
        dropped = "the question changed while it may have been typed. Answer again for the question shown now.";
        continue;
      }
      if (line.under === asking && line.at - asking.shownAt >= DWELL_MS) reply ??= line.text;
      else if (reply === null) dropped = "it came before the question could be read. Answer again.";
    }
    if (dropped !== null) say(`That line answered nothing: ${dropped}\n`);
  };
  /**
   * As the run ends with devices the code let in unanswered for (Ctrl+C, a SIGTERM, the terminal closing, the 30
   * minutes, an error): they are removed, the ones still in their 15 seconds or never asked about among them. Only
   * the word keep keeps a device nobody vouched for. What is said of it; it never throws.
   */
  const sweep = async (): Promise<string> => {
    const { outcomes, open } = await clear(null, AbortSignal.timeout(SWEEP_MS));
    const left = open === null || !offered ? ""
      : `${open === "more" ? " More devices paired with this PC while these were removed" : ` The devices paired with this PC could not be read as the run ended (${open.unread})`}: one that paired since the code was shown may still be paired. Open Settings → PCs & devices on this PC and revoke any device there that is not yours.`;
    return `${removals(outcomes, true)}${left}`;
  };
  /** The run ends unfinished: the code goes back and the devices nobody kept go, then `text` is said, with what went. */
  const stop = async (text: string): Promise<number> => {
    const ended = await retract();
    const swept = await sweep();
    leave(ended, false);
    tell(`${text}${swept}\n`);
    return 1;
  };
  try {
    for (;;) {
      away = false;
      linking = false;
      try {
        sort();
        if (keys !== null && keys.failed !== undefined) throw keys.failed;
        const joined = await joining.status();
        await joining.tend();
        const list = await devices();
        signal.throwIfAborted();
        if (keys !== null && keys.failed !== undefined) throw keys.failed;
        account = joined.account;
        const fresh = list.filter((device) => !known.has(device.id));
        // whoever came since the first code got in with it, through the relay or at this PC's own address. Not by a code
        // made for the account that signed in: a device that pairs with it is in no list until this PC is in that account
        if ((fresh.length > 0 && !tied) || account !== null) {
          over = true;
          await end(true);
        }
        // whether the code made for the account that signed in is still the pending one; it ends by itself as this PC
        // joins an account, and runs out as the card says. Ended otherwise, no device may come by it any more
        if (!over && mine !== null && pinned !== null) {
          const id = pinned;
          const read = await api<{ state: string; ended?: { why?: string } }>("POST", "/api/relay/offer/keep", { body: { id } });
          const why = read.ended?.why ?? "";
          linking = read.state === "live";
          if (read.state === "ended" && why !== "joined" && why !== "expired") {
            mine = null;
            return await stop(`The code no longer works: ${CODE_ENDED[why] ?? "it ended on this PC."} Run ${cli(options)} add again.`);
          }
          if (read.state === "unknown" && lost !== id) {
            lost = id;
            say("The Ovis on this PC no longer knows the code shown (it restarted), so that code does not work. A new one comes when it would have run out.\n");
          }
        }
        for (const device of fresh) {
          if (seen.has(device.id)) continue;
          seen.set(device.id, now());
          if (account === null) say(device.via_relay === true ? `${plainLabel(device.label)} paired with this PC. Waiting for it to add this PC to your account…\n` : `${plainLabel(device.label)} paired with this PC at its own address, not through the relay.\n`);
        }
        strays = unvouched(list);
        const by = account === null ? null : addedBy(list, known, account);
        const label = by === null ? null : plainLabel(by.label);
        if (account !== null && account !== joining.signedIn) {
          // Another account than the one that signed in: a device the code let in put this PC there, or brought a
          // device paired before to do it. Whoever came since the first code goes, with no question: nobody here
          // vouches for that account, and this PC is out of it again once its members here are gone
          const { outcomes, open } = await clear(list);
          const said = `This PC joined another Ovis account (${shortAccount(account)})${label === null ? "" : `, added by ${label}`}, not the one you signed in to (${shortAccount(joining.signedIn)}).${removals(outcomes, false)}`;
          // where that leaves this PC. When its devices or its account cannot be read, more of that account's devices
          // may be paired than were removed: that is said, with the way to end them, rather than left to the next run
          let unread = open !== null && open !== "more" ? open.unread : null;
          let left: string | null = account;
          let rows: readonly Device[] = [];
          if (unread === null) {
            try {
              left = (await joining.status()).account;
              rows = await devices();
            } catch (error) {
              if (signal.aborted || !(error instanceof AwayError || error instanceof LocalError)) throw error;
              unread = error.message;
            }
          }
          if (unread !== null) {
            say(`${said} What is paired with this PC now could not be read (${unread}): devices of that account may still be paired. Open Settings → PCs & devices on this PC and choose Revoke all if that account is not yours.\n`);
            return 1;
          }
          if (left === joining.signedIn) {
            say(`${said}\n`);
            continue;
          }
          if (left === null) {
            // its relay pass is asked under the account that signed in, whatever a member of the other one named
            await joining.name();
            // more kept pairing than was looked again for: the last of them is paired still, and the next run would
            // take it for one this PC had before
            say(open === "more"
              ? `${said} This PC is in no account again, but more devices paired with it while these were removed, and one may still be paired. Open Settings → PCs & devices on this PC and revoke any device there that is not yours, then run ${cli(options)} add again.\n`
              : `${said} This PC is in no account again. Run ${cli(options)} add again, and scan the code with a device signed in to the account you signed in to here.\n`);
            return 1;
          }
          // held there by a device paired before this run, or by one that could not be removed. Its relay pass is not
          // pointed at that account from here: a PC's members' account is the one it is asked under anyway
          const holders = rows.filter((device) => known.has(device.id) && device.account === left);
          const unlisted = await joining.unlist();
          say(`${said} This PC is still in that account${holders.length === 0 ? "" : `, by ${labels(holders)}, paired before this run`}. ${unlisted ? "It was taken off the list of the account you signed in to." : "It could not be taken off the list of the account you signed in to; remove it there."} If that account is not yours, open Settings → PCs & devices on this PC and choose Revoke all.\n`);
          return 1;
        }
        if (parting !== null) {
          if (account !== null) parting = null;
          else if (strays.length === 0) {
            say(parting);
            return 1;
          }
        }
        added = account !== null;
        if (added && joined.enrolling === true && !enrollingSaid) {
          enrollingSaid = true;
          say(`Added${label === null ? "" : ` by ${label}`}. Bringing in your account's other devices…\n`);
        }
        // A device that came through the relay gets ALONE_MS to become a member: one that is signed in links itself
        // within seconds. One that paired at this PC's own address cannot be a member, and is asked about at once
        const due = strays.some((device) => device.via_relay !== true || now() - (seen.get(device.id) ?? now()) >= ALONE_MS);
        const key = due ? `${account ?? ""} ${strays.map((device) => device.id).sort().join(" ")}` : null;
        // other devices than the question named, or this PC joined an account meanwhile: it is asked anew, and a line
        // typed for the old one answers nothing. With none left (the device became a member after all) it is dropped
        if (asking !== null && asking.key !== key) {
          const was = asking;
          // what was handed over until now came while the old question was asked, and answers nothing any more. Taken
          // whether or not an answer was among it: a line left there would use up the drop of the one held back (`held`)
          const sent = (keys !== null && keys.take().length > 0) || reply !== null;
          asking = null;
          reply = null;
          if (sent) {
            atPrompt = false;
            say("That line answered nothing: its question is no longer asked.\n");
          }
          // what was typed at the old question and not sent is still in the terminal: the next line handed over is dropped
          if (was.shownAt !== null) held = true;
          if (atPrompt && key !== null) { out("\n"); atPrompt = false; }
        }
        if (asking === null && key !== null) {
          const alone = account === null && strays.every((device) => device.via_relay === true);
          const one = strays.length === 1;
          asking = {
            key, devices: strays, alone, shownAt: null,
            prompt: alone
              ? `${labels(strays)} paired with this PC but ${one ? "has" : "have"} not added this PC to an account yet, so this PC is in no account. Keep ${one ? "that device" : "those devices"}? Type keep to keep ${one ? "it" : "them"}, or press Enter to remove ${one ? "it" : "them"}: `
              : `${labels(strays)} paired with this PC while the code was shown and ${one ? "is" : "are"} not in your account. Keep ${one ? "that device" : "those devices"}? Type keep to keep ${one ? "it" : "them"}, or press Enter to remove ${one ? "it" : "them"}: `,
          };
          // read from here on, not sooner: a run in the background is stopped by its first read of the terminal.
          // What is not a terminal is never read: it answers nothing
          keys ??= typing(options.terminal === true ? options.lines : NO_LINES, signal, () => asking, now);
        } else if (asking !== null && keys !== null && asking.shownAt !== null && (reply !== null || keys.ended || now() >= stopAt)) {
          const asked = asking;
          // no answer (not a terminal, Ctrl+D, or none in time) keeps nothing: nobody vouched for those devices
          // the word itself, typed in full: a y, begun for anything else or by habit, vouches for nobody
          // NFKC first: an input method left in its wide mode types it full-width (ｋｅｅｐ), and it is the same word
          const word = reply === null ? null : reply.normalize("NFKC").trim().toLowerCase();
          const keep = word === "keep";
          if (word !== null && !keep && /^y(es)?$/.test(word)) say(`Only the word keep keeps ${asked.devices.length === 1 ? "it" : "them"}, not y.\n`);
          if (reply === null) say(keys.ended ? `No answer can be typed here, so ${asked.devices.length === 1 ? "it is" : "they are"} not kept.\n` : `No answer came in time, so ${asked.devices.length === 1 ? "it is" : "they are"} not kept.\n`);
          atPrompt = false;
          asking = null;
          reply = null;
          const joined = new Set<string>();
          if (keep) out("Kept.\n");
          else {
            const outcomes = await remove(asked.devices);
            for (const { device, result } of outcomes) {
              const name = plainLabel(device.label);
              if (result === "gone") out(`${name} is no longer paired with this PC.\n`);
              else if (result === "joined") {
                joined.add(device.id);
                out(`${name} is in your account by now, so it stays.\n`);
              } else if (result !== "removed") {
                unremoved = true;
                out(`${name} could not be removed (${result.failed}): revoke it in Settings → PCs & devices on this PC.\n`);
              }
            }
            if (outcomes.some(({ result }) => result === "removed")) out("Removed.\n");
          }
          for (const device of asked.devices) if (!joined.has(device.id)) settled.add(device.id);
          strays = unvouched(list);
          const parted = asked.alone ? `Sign in on ${asked.devices.length === 1 ? "that device" : "one of those devices"}, then run ${cli(options)} add again.\n` : `This PC is in no account yet. Run ${cli(options)} add again.\n`;
          if (!keep) {
            // Nothing ends on the look taken before a removal. A device that paired, or an account this PC joined,
            // between that look and the DELETE shows only in the next one, which comes at once: the removed device
            // may have linked itself and brought its account's devices in, or passed a code on, as it went
            parting = account === null && joined.size === 0 ? parted : null;
            continue;
          }
          if (account === null) {
            out(parted);
            return 1;
          }
        }
        if (added && joined.enrolling !== true && strays.length === 0) {
          say(`This PC is in your account (${shortAccount(joining.signedIn)})${label === null ? "" : `, added by ${label}`}: every device of your account can use it.\n${loginClosing(options)}`);
          return unremoved ? 1 : 0;
        }
      } catch (error) {
        // a server that is restarting answers again in a moment. One that did restart lost the code it kept in memory:
        // the QR code on the screen is then dead, and the next comes when it would have run out
        if (signal.aborted || !(error instanceof AwayError)) throw error;
        away = true;
      }
      if (now() >= stopAt && !linking) {
        return await stop(added
          ? `Stopped waiting after 30 minutes: this PC is in your account, but its other devices are not in yet. Open the Ovis app on the device that added it, then run ${cli(options)} add again.`
          : `Stopped after 30 minutes. Run ${cli(options)} add again.`);
      }
      // A code only after a look that was answered and found no device and no account: none is made once a device got in,
      // nor while that cannot be told, nor while the code out still holds a device that paired with it in time
      if (!over && !away && !linking && (card === null || now() >= card.until)) {
        if (minted >= MAX_CODES) return await stop(`Stopped after ${Math.max(1, Math.round((now() - startedAt) / 60_000))} minutes. Run ${cli(options)} add again.`);
        try {
          await mint();
          codeless = null;
        } catch (error) {
          if (signal.aborted || !(error instanceof AwayError || (error instanceof LocalError && error.status === 409 && error.code !== "pairing_gone"))) throw error;
          minted--;
          // this PC joined an account meanwhile (`in_account`): the next look finds it there, and asks for no code
          if (!(error instanceof LocalError && error.code === "in_account")) {
            away = true;
            const why = error instanceof LocalError && (error.code === "relay_off" || error.code === "relay_offline") ? "relay" : "away";
            if (codeless !== why) {
              codeless = why;
              say(why === "relay"
                ? "This PC's Ovis relay is off or not online just now, so it gave no code. Asking again…\n"
                : "The Ovis on this PC gave no code just now (is it restarting?). Asking again…\n");
            }
          }
        }
      }
      // a window that changed its size is drawn again: the other screen does not reflow what it cut off
      const size = sizeNow();
      if (screen && (size === null ? "" : `${size.columns}x${size.rows}`) !== drawnFor) draw();
      sort();
      if (asking !== null && !atPrompt && reply === null) {
        if (asking.shownAt === null) {
          // What was typed before this question and not sent would come with the Enter pressed at it: it is discarded
          // now, once for a question (as `asking` does for a request). Where it cannot be, such a line still keeps
          // nothing unless it is the word keep
          if (options.terminal === true && keys !== null && !keys.ended) { try { options.discard?.(); } catch {} }
          asking.shownAt = now();
        }
        out(asking.prompt);
        atPrompt = true;
      }
      const answered = asking !== null && keys !== null && (reply !== null || keys.ended);
      if (asking !== null && keys !== null && !answered) {
        const early = new AbortController();
        const pause = wait(POLL_MS, AbortSignal.any([signal, early.signal]));
        const first = await Promise.race([pause.then(() => "waited" as const), keys.arrived().then(() => "typed" as const)]);
        if (first === "typed") { pause.catch(() => undefined); early.abort(); }
        signal.throwIfAborted();
      } else if (!answered || away) await wait(POLL_MS, signal);
    }
  } catch (error) {
    // Ctrl+C, a SIGTERM, the terminal closing (SIGHUP), or an error: the code is taken back first, then every device
    // it let in that was not answered for goes. Nobody typed keep, and the terminal that could say so may be gone
    if (signal.aborted) return await stop(`Stopped. Run ${cli(options)} add again to add this PC.`);
    const ended = await retract();
    const swept = await sweep();
    leave(ended, false);
    if (swept !== "") tell(`${swept.trimStart()}\n`);
    throw error;
  } finally {
    await end(false);
  }
}
