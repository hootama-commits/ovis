/**
 * What every way of `link` (apps/cli/plugin-link.ts) shares: the Ovis server on this PC as it talks to it, the
 * relay turned on and online, the timings of its waits, and the words its steps are laid out with.
 */
import qrcode from "qrcode-generator";
import { fleetPreview } from "../host/platform/preview.ts";
import type { AccountProvider } from "../../packages/account/store.ts";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LinkOptions {
  readonly origin: string;
  /** its token, when it has one */
  readonly headers: Record<string, string>;
  readonly accountService: string | null;
  readonly app?: string;
  readonly preview?: boolean;
  readonly cliName?: string;
  readonly out: (text: string) => void;
  readonly lines: AsyncIterator<string>;
  /**
   * `lines` is a terminal a person types at. Anything else (a pipe, a file, a closed stdin) answers nothing, whenever
   * its lines come: nobody compared the digits a line of `yes | ovis add` arrives under. Unset counts as not one.
   */
  readonly terminal?: boolean;
  /** discards what the terminal holds unread (`AnswerInput.discard`); the command passes `discardTyped` (scripts/libc.ts) */
  readonly discard?: () => boolean;
  /**
   * `out` is a terminal: the only place the QR code that adds this PC is drawn without `--print`, since whoever reads
   * it can pair with this PC. Unset counts as not one.
   */
  readonly isTty?: boolean;
  readonly size?: () => { readonly rows: number; readonly columns: number } | null;
  /** opens the sign-in page in this desktop's browser and says whether it could; unset where there is none (`--no-browser`, SSH) */
  readonly openBrowser?: (url: string) => boolean;
  readonly signal: AbortSignal;
  readonly fetch?: Fetch;
  readonly serviceFetch?: Fetch;
  readonly now?: () => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const POLL_MS = 2_000;
/** The approve-here window lasts ten minutes; it is opened again a minute before it ends (AccountSection RELIST_MS). */
export const RELIST_MS = 9 * 60_000;
/**
 * The window lives in the server's memory, so a server that restarted has none: it is asked for again this
 * often, which only moves its end (pairing-approvals.ts openWindow) and writes nothing to the account.
 */
export const REOPEN_MS = 30_000;
/** How long one run keeps the approve-here window open before it stops by itself. */
export const WAITING_MS = 30 * 60_000;
/** How long the server keeps a window it was asked for (pairing-approvals.ts PAIRING_WINDOW_MS). */
export const WINDOW_MS = 10 * 60_000;
/**
 * The end of the time in which a window may still be asked for: every look in it asks, and the first lists the PC
 * anew. A fixed span, not a guess from how long the last look took: the last window is then the one of the last look
 * that came in time, however slow the look after it turns out to be. One look that alone takes longer than this
 * (the PC's server or the account service stalling for over half a minute right there) can step over the span: the
 * last window is then the one asked for before it, and ends that much before the run does, never after it.
 */
export const LAST_MS = 30_000;
/**
 * How long a request's question, with its digits, is on the screen before a line may answer it. A line that comes
 * sooner was not typed after comparing them: it is a key pressed twice, or a second line typed right after the answer
 * to the request before. It is dropped, and the question is asked again. A line begun at a request that then went
 * away can come at any time after the next question shows, so that one is dropped by itself (`held`), and no answer
 * approves without the request's own digits (`answerOf`). The question about a device the QR code let in (`addByQr`)
 * is kept by the same two: a line that comes sooner is dropped, and so is the first after a question that changed.
 */
export const DWELL_MS = 1_500;
/** How many codes one run shows, one after another: each lasts ten minutes, so about the run's 30 in all. */
export const MAX_CODES = 3;
/**
 * How long a device that paired gets to put this PC in its account before it is asked about: one that is signed in
 * links itself and lists the PC within seconds (apps/web/src/lib/relay/accountController.ts).
 */
export const ALONE_MS = 15_000;
/**
 * How long removing the devices nobody vouched for may take as a run ends, after its code was taken back (five seconds
 * at most, endCode): a run that was stopped has ten in all before its process ends (plugin.ts).
 */
export const SWEEP_MS = 4_000;
/**
 * How often the devices are read again while those nobody vouched for are removed: a member of another account
 * brings that account's other devices in meanwhile.
 */
export const CLEAR_ROUNDS = 4;
/**
 * How often one such read is tried when this PC does not answer it, and how long between two tries, before the
 * devices count as unreadable: what may still be paired is then not known, and is said so.
 */
export const CLEAR_READS = 3;
export const CLEAR_RETRY_MS = 500;
/**
 * How long `add` waits for Add: a device of the account offers it for ten minutes from when the PC was listed
 * (apps/web/src/components/UnconfirmedPcNotices.tsx ADD_WINDOW_MS), and the account's admission lasts as long.
 */
export const PRESS_MS = 10 * 60_000;
/**
 * How often `add` asks this PC whether the account admitted it. Each ask has this PC prove itself to the account
 * service, which takes only so many such proofs a minute from one PC, and the PC's own calls need some of them.
 */
export const PRESS_POLL_MS = 6_000;
/** How long `add` waits after the account service did not answer this PC, before it asks again. */
export const PRESS_BACKOFF_MS = 15_000;
/** The terminal's other screen: what is drawn there is gone, scrollback and all, once it is left. */
export const SCREEN_ON = "\x1b[?1049h";
export const SCREEN_OFF = "\x1b[?1049l";
export const SCREEN_CLEAR = "\x1b[2J\x1b[H";

export function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    // fixed wait: the time until the code runs out, or the poll interval while a device is awaited
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener("abort", stop, { once: true });
  });
}

export function qr(text: string): string {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  return code.createASCII(1, 1);
}

export class LocalError extends Error {
  /** `reason`: what is shown to a person, without the route `message` starts with (localApi) */
  constructor(message: string, readonly status = 0, readonly code = "", readonly reason = message) { super(message); }
}

export class AwayError extends Error {}

/**
 * What `add` reads of a code it asked for for the account that signed in (`x-ovis-expect-account`; docs/relay.md,
 * "Who gets in"): the account the PC made it for, and the code's id. An Ovis from before that answers
 * neither field.
 */
export interface ForAccount { readonly expect_account?: string; readonly pairing?: { readonly id: string } }

/**
 * The refusals of a code that start none and leave the code pending as it was: the relay is off or not online, this PC
 * is in an account by now, or it did not take the account's id.
 */
export const NO_CODE_STARTED: ReadonlySet<string> = new Set(["relay_off", "relay_offline", "in_account", "invalid_account"]);

/** Why a code made for the account that signed in ended before it ran out (POST /api/relay/offer/keep, `ended.why`), as `add` says it. */
export const CODE_ENDED: Readonly<Record<string, string>> = {
  replaced: "another pairing code was made on this PC, which replaced it.",
  cancelled: "it was taken back on this PC.",
  revoked: "a device that held it was revoked on this PC.",
  overused: "five devices paired with it, and none of them joined your account.",
  guessed: "a wrong code was typed for it five times.",
};

/** What `add` says of a code from an Ovis that makes its codes for no account: on its QR code's screen, or once with --print. */
export const OLDER_PC = "The Ovis on this PC is older than this command. Update it in Settings → Updates on this PC before you pair a new device.";

/**
 * What a run takes back of the code it made (endCode): the code's id (`pairing.id`) and the six digits its QR code
 * carries, each that its answers gave. A code that neither names is not the run's to take back.
 */
export interface Mine { readonly id?: string; readonly code?: string }

export const mineOf = (code: string | undefined, id: string | undefined): Mine | null =>
  code === undefined && id === undefined ? null : { ...code !== undefined ? { code } : {}, ...id !== undefined ? { id } : {} };

/** What a machine profile answers a code with: it takes devices through its account (`machine_profile`), not by a code. */
export const onMachine = (error: unknown): boolean => error instanceof LocalError && error.code === "machine_profile";

export function localApi(options: LinkOptions) {
  const fetchImpl = options.fetch ?? fetch;
  const control = { "content-type": "application/json", "x-herdr-machine": "1", "x-herdr-update": "1", origin: options.origin };
  return async <T>(method: "GET" | "POST" | "DELETE", path: string, extra: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<T> => {
    let response: Response;
    try {
      response = await fetchImpl(`${options.origin}${path}`, {
        method, headers: { ...(method === "GET" ? {} : control), ...options.headers, ...extra.headers },
        ...(method === "GET" ? {} : { body: JSON.stringify(extra.body ?? {}) }),
        signal: extra.signal ?? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]),
      });
    } catch (error) {
      if (options.signal.aborted) throw error;
      throw new AwayError(`${path}: the Ovis on this PC did not answer (${error instanceof Error ? error.message : String(error)})`);
    }
    if (!response.ok) {
      let message = `${response.status}`;
      let code = "";
      try {
        const body = await response.json() as { error?: { code?: unknown; message?: unknown } };
        if (typeof body.error?.message === "string") message = body.error.message;
        if (typeof body.error?.code === "string") code = body.error.code;
      } catch {}
      throw new LocalError(`${path}: ${message}`, response.status, code, message);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  };
}

export type Api = ReturnType<typeof localApi>;

const ONLINE_MS = 30_000;

/**
 * The relay on and online, as both ways need it: turned on when it is off, which is what linking
 * asks for. Pairing waits for Online, as Settings does: a code asked for while it connects is refused.
 */
export async function relayOnline(options: LinkOptions, api: Api): Promise<void> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? waitFor;
  let status = await relayOn(options, api);
  const deadline = now() + ONLINE_MS;
  while (status.phase !== "online") {
    if (now() >= deadline) throw new LocalError("The Ovis relay did not come online in 30 seconds. Check this PC's internet connection and try again.");
    await wait(500, options.signal);
    status = await api<{ phase: string; blocked: string | null }>("GET", "/api/relay");
  }
}

/** The relay turned on (not yet online): an Ovis relay that asks for a pass comes online only once this PC names its account. */
export async function relayOn(options: LinkOptions, api: Api): Promise<{ phase: string; blocked: string | null }> {
  let status = await api<{ phase: string; blocked: string | null }>("GET", "/api/relay");
  if (status.blocked) throw new LocalError(`The Ovis relay cannot run here (${status.blocked}).`);
  if (status.phase === "off") {
    options.out("Turning on the Ovis relay (Settings → PCs & devices → Ovis relay turns it off again).\n");
    status = await api<{ phase: string; blocked: string | null }>("POST", "/api/relay/start");
    if (status.blocked) throw new LocalError(`The Ovis relay cannot run here (${status.blocked}).`);
  }
  return status;
}

/**
 * A label a requesting device chose, as plain text: its terminal controls (C0, DEL, C1) dropped, so it
 * cannot clear the screen or hide the digits it is shown with.
 */
export const plainLabel = (label: string): string => label.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

export const groups = (id: string): string => id.match(/.{1,4}/g)?.join(" ") ?? id;

export function linkSettings(env: Readonly<Record<string, string | undefined>>): Pick<LinkOptions, "preview" | "cliName" | "app"> {
  const cliName = env["OVIS_CLI_NAME"];
  const app = env["OVIS_RELAY_APP_URL"];
  return { preview: fleetPreview(env), ...cliName ? { cliName } : {}, ...app ? { app } : {} };
}

export function cli(options: LinkOptions): string {
  return (options.preview === true && options.cliName) || "ovis";
}

export const PROVIDER_NAMES: Readonly<Record<AccountProvider, string>> = { github: "GitHub", google: "Google", apple: "Apple" };

export function appHost(options: LinkOptions, url: string): string {
  if (options.preview !== true) return "app.ovis.sh";
  try { return new URL(url.includes("://") ? url : `https://${url}`).host; } catch { return url; }
}

export const remaining = (ms: number): string => `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")}`;

export const STEP_INDENT = "     ";
export const step = (lines: readonly string[]): string[] => lines.map((line) => line === "" ? "" : STEP_INDENT + line);

/** What `ovis login` ends with once this PC is in the account. */
export function loginClosing(options: LinkOptions): string {
  return `The sign-in was only for this and ends with it; nothing of it is kept on this PC.\nCheck: ${cli(options)} status      Undo: ${cli(options)} logout\n`;
}
