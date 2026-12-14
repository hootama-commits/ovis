/**
 * `ovis pair` (and `pair --approve`) and `ovis phone`: a pairing code, the relay offer, and Tailscale serve.
 */
import { platform } from "node:os";
import type { OwnJoin, WaitingDevice } from "./plugin-link.ts";
import { discardTyped } from "../../scripts/libc.ts";
import { HTTPS_PORT_VARIABLE, HTTPS_PORTS, httpsPorts, parseTailscale, parseTailscaleIp, parseTailscaleOwner, readTailscale, tailscaleBinary } from "../host/services/access/tailscale.ts";
import { desktopListenerIsCurrent, env, host, machineProfile, origin, port } from "./plugin-context.ts";
import { health, notRunning, serverFetch, serverOrigin } from "./plugin-server.ts";

/** `tailscale serve` waits while the user turns HTTPS on for the tailnet at the link it prints */
const SERVE_TIMEOUT_MS = 180_000;

/** how to come back to `phone` once Tailscale is set up: an action's output goes to herdr's log, not a terminal */
const PHONE_AGAIN = platform() === "win32"
  ? "irm https://ovis.sh/install.ps1 | iex"
  : "curl -fsSL https://ovis.sh/install.sh | sh";

/**
 * What `pair`, `phone` and `phone-setup` say for a machine profile instead of an address, a pairing code or a Tailscale
 * serve: its TCP port answers liveness only (apps/host/services/machines/machine-profile.ts machineTcpAnswer), and a phone pairs with it
 * through the Ovis relay.
 */
export function profileRelayOnly(): string {
  const cli = env["OVIS_CLI_NAME"] || "ovis";
  return `A phone reaches this machine profile through the Ovis relay only, not at an address: run ${cli} add to add this machine to your Ovis account, or ${cli} link --code to pair one device.`;
}

/** A request that ran past its `AbortSignal.timeout`: the server answered health, then stopped answering. */
function timedOut(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

/** A clickable address where a terminal shows it (OSC 8), plain where the output goes to a log or a file. */
export function link(url: string): string {
  return process.stdout.isTTY ? `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\` : url;
}

/**
 * A command that draws one loads it before it changes anything (a pairing code, Tailscale), so in a checkout whose install was cut off it fails with nothing changed.
 */
async function qrDrawer(): Promise<(text: string) => string> {
  const { default: qrcode } = await import("qrcode-generator");
  return (text) => {
    const code = qrcode(0, "M");
    code.addData(text);
    code.make();
    return code.createASCII(1, 1);
  };
}

export async function pairingParts(): Promise<{ qr: (text: string) => string; decodeOffer: (url: string) => unknown }> {
  const [qr, { decodeOffer }] = await Promise.all([qrDrawer(), import("../../packages/mux/relay-offer.ts")]);
  return { qr, decodeOffer };
}

export async function pair(args: readonly string[], parts?: Awaited<ReturnType<typeof pairingParts>>): Promise<number> {
  if (args.includes("--approve")) return approvePairings();
  if (machineProfile) {
    process.stderr.write(`${profileRelayOnly()}\n`);
    return 1;
  }
  const { qr, decodeOffer } = parts ?? await pairingParts();
  if (!(await health())) return notRunning();
  const headers: Record<string, string> = { "content-type": "application/json", "x-herdr-machine": "1" };
  if ((env["OVIS_TOKEN"] ?? "") !== "") headers["authorization"] = `Bearer ${env["OVIS_TOKEN"]}`;
  let code: string;
  try {
    const started = await serverFetch("/api/devices/pair/start", { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(5000) });
    if (!started.ok) {
      process.stderr.write(`could not start a pairing (${started.status}): ${await started.text()}\n`);
      return 1;
    }
    ({ code } = (await started.json()) as { code: string; expires_at: string });
  } catch (error) {
    if (!timedOut(error)) throw error;
    // the start may have reached the PC, which then made a code this never got. No route reads it back, and a cancel
    // cannot tell it from a code made elsewhere since; a new start replaces whichever is pending, as every start does
    process.stderr.write(`Ovis at ${origin} did not answer in time. It may have made a pairing code that was not shown: run ${env["OVIS_CLI_NAME"] || "ovis"} pair again to replace it.\n`);
    return 1;
  }
  let url: string | null = null;
  try {
    const access = (await (await serverFetch("/api/access", { headers, signal: AbortSignal.timeout(5000) })).json()) as { tailscale: { serving_url: string | null } };
    url = access.tailscale.serving_url;
  } catch {}
  const out: string[] = [`Pairing code: ${code.slice(0, 3)} ${code.slice(3)}   (good for 10 minutes, for one device)`];
  if (url !== null) {
    out.push(`On the other device, open ${link(url)} and enter the code, or scan this to open it with the code filled in:`, "");
    out.push(qr(`${url}/?pair=${code}`));
  } else {
    out.push("On the other device, open the app's address and enter the code. Settings → Phone, on any signed-in device, shows the address and how to get one.");
  }
  try {
    const relayResponse = await serverFetch("/api/relay", { headers, signal: AbortSignal.timeout(5000) });
    if (relayResponse.status !== 404) {
      if (!relayResponse.ok) throw new Error(`relay status request failed (${relayResponse.status})`);
      const relayStatus: unknown = await relayResponse.json();
      if (typeof relayStatus !== "object" || relayStatus === null || !("phase" in relayStatus) || typeof relayStatus.phase !== "string") {
        throw new Error("invalid relay status response");
      }
      if (relayStatus.phase === "online") {
        const offerResponse = await serverFetch("/api/relay/offer", {
          method: "POST",
          headers: { ...headers, "x-herdr-update": "1", origin: serverOrigin() },
          body: "{}",
          signal: AbortSignal.timeout(5000),
        });
        if (!offerResponse.ok) throw new Error(`relay offer request failed (${offerResponse.status})`);
        const offer: unknown = await offerResponse.json();
        if (typeof offer !== "object" || offer === null || !("url" in offer) || typeof offer.url !== "string" || !offer.url.includes("#offer=")) {
          throw new Error("invalid relay offer response");
        }
        if (!decodeOffer(offer.url)) throw new Error("invalid relay offer URL");
        out.push("", "Ovis relay", link(offer.url), "", qr(offer.url));
      } else {
        out.push("To turn on Ovis relay: Settings -> PCs & devices -> Ovis relay.");
      }
    }
  } catch (error) {
    process.stderr.write(`Could not read Ovis relay pairing: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.stdout.write(out.join("\n") + "\n");
  return 0;
}

/**
 * The PC's terminal is the PC itself, so this is approval on this PC (docs/relay.md, "Who gets in"): the
 * devices waiting with their digits, and the account joins this PC's own route lists (GET /api/relay/joins, as its own
 * window's card does), each let in with all six digits its device shows typed here: one a member could also approve
 * (#28), and a first join, which only this PC may let in (the first device that opens a PC added in one press).
 */
async function approvePairings(): Promise<number> {
  const { approveJoins, approveWaiting, lockRefusal } = await import("./plugin-link.ts");
  if (!(await health())) return notRunning();
  const listenerGone = new Error("Desktop listener closed");
  const approvalFetch = async (path: string, init: RequestInit): Promise<Response> => {
    if (desktopListenerIsCurrent !== undefined && !(await desktopListenerIsCurrent())) throw listenerGone;
    return serverFetch(path, init);
  };
  const headers: Record<string, string> = { "content-type": "application/json", "x-herdr-machine": "1", "x-herdr-update": "1", origin: serverOrigin() };
  if ((env["OVIS_TOKEN"] ?? "") !== "") headers["authorization"] = `Bearer ${env["OVIS_TOKEN"]}`;
  const errorCode = async (response: Response): Promise<unknown> => ((await response.json().catch(() => null)) as { error?: { code?: unknown } } | null)?.error?.code;
  // a locked or strict PC refuses its terminal too (apps/host/lock-boundary.ts), and says so in words
  const refused = async (what: string, response: Response): Promise<number> => {
    const text = await response.text();
    let code: unknown;
    try { code = (JSON.parse(text) as { error?: { code?: unknown } }).error?.code; } catch {}
    process.stderr.write(code === "locked" || code === "strict" ? lockRefusal(code) : `could not read ${what} (${response.status}): ${text}\n`);
    return 1;
  };
  let pairings: WaitingDevice[];
  let joins: OwnJoin[];
  let account: string | null = null;
  try {
    const listed = await approvalFetch("/api/relay/pairings", { headers, signal: AbortSignal.timeout(15_000) });
    if (!listed.ok) return await refused("the waiting pairings", listed);
    ({ pairings } = (await listed.json()) as { pairings: WaitingDevice[] });
    // an Ovis older than this route lists none (404, 405)
    const asked = await approvalFetch("/api/relay/joins", { headers, signal: AbortSignal.timeout(15_000) });
    if (asked.status === 404 || asked.status === 405) joins = [];
    else if (!asked.ok) return await refused("the waiting account joins", asked);
    else joins = ((await asked.json()) as { joins: OwnJoin[] }).joins;
    // a first join's admission came from this PC's account, named beside its device; left out when it cannot be read
    if (joins.some((join) => join.digits !== undefined)) {
      const status = await approvalFetch("/api/account/status", { headers, signal: AbortSignal.timeout(5_000) }).catch(() => null);
      const named = status?.ok === true ? ((await status.json().catch(() => null)) as { account?: unknown } | null)?.account : null;
      if (typeof named === "string") account = named;
    }
  } catch (error) {
    if (error === listenerGone) return notRunning();
    if (!timedOut(error)) throw error;
    process.stderr.write(`Ovis at ${origin} did not answer in time; try again\n`);
    return 1;
  }
  if (pairings.length === 0 && joins.length === 0) {
    process.stdout.write("No device is waiting to pair.\n");
    return 0;
  }
  const out = (text: string): void => { process.stdout.write(text); };
  const lines = console[Symbol.asyncIterator]();
  // a pipe, a file or a closed stdin approves nothing, whatever it carries and whenever
  const terminal = process.stdin.isTTY === true;
  const signal = new AbortController().signal;
  if (joins.length > 0) {
    const code = await approveJoins(joins, {
      out, lines, terminal, discard: discardTyped, signal, account, command: `${env["OVIS_CLI_NAME"] || "ovis"} approve`,
      approve: async (id, digits) => {
        try {
          const typed = await approvalFetch("/api/relay/join", { method: "POST", headers, body: JSON.stringify({ id, digits }), signal: AbortSignal.timeout(15_000) });
          if (typed.ok) {
            const answer = await typed.json().catch(() => ({})) as { held_why?: unknown };
            return typeof answer.held_why === "string" || answer.held_why === null ? { held_why: answer.held_why } : "approved";
          }
          const code = await errorCode(typed);
          if (code === "wrong_digits" || code === "locked" || code === "strict") return code;
          return code === "relay_pairing_gone" ? "gone" : "away";
        } catch { return "away"; }
      },
    });
    if (code !== 0 || pairings.length === 0) return code;
  }
  // asked as `ovis add` asks (apps/cli/plugin-link.ts): a line answers only the request it was typed under
  return approveWaiting(pairings, {
    out, lines, terminal, discard: discardTyped, signal,
    // read again before three digits approve: a request that came since may end in the same three
    list: async () => {
      const again = await approvalFetch("/api/relay/pairings", { headers, signal: AbortSignal.timeout(15_000) });
      if (!again.ok) throw new Error(`could not read the waiting pairings (${again.status})`);
      return ((await again.json()) as { pairings: WaitingDevice[] }).pairings;
    },
    decide: async (id, decision) => {
      try {
        const decided = await approvalFetch("/api/relay/pairing", { method: "POST", headers, body: JSON.stringify({ id, decision }), signal: AbortSignal.timeout(15_000) });
        return decided.ok ? "taken" : "gone";
      } catch { return "away"; }
    },
  });
}

/**
 * When Tailscale runs on this PC but does not yet serve the app, this is the one place that changes it:
 * `tailscale serve` of the app's port on the first free HTTPS port, or only on the one
 * OVIS_TAILSCALE_HTTPS_PORT names, said out loud with the command that undoes it. Everything else
 * only reads. Run by install.sh (and by hand); neither the server nor startup ever calls it.
 */
export async function phone(): Promise<number> {
  // a machine profile serves no app at its port: no address is shown and Tailscale is not asked or changed
  if (machineProfile) {
    process.stdout.write(`${profileRelayOnly()}\n`);
    return 0;
  }
  const qr = await qrDrawer();
  const say = (line = "") => process.stdout.write(line + "\n");
  const running = await health();
  say(`Ovis on this PC: ${link(origin)}${running ? "" : " (not running yet: it starts with herdr)"}`);
  if (!["127.0.0.1", "0.0.0.0", "localhost"].includes(host)) {
    say(`HOST is ${host}, so Tailscale, which serves 127.0.0.1, is left alone. On the phone, open ${link(`http://${host}:${port}`)}.`);
    return 0;
  }
  const chosen = env[HTTPS_PORT_VARIABLE]?.trim() ?? "";
  const candidates = httpsPorts(chosen);
  const binary = tailscaleBinary();
  let output = await readTailscale(binary);
  let access = parseTailscale(output, port, candidates);
  if (binary === null || access.state === "missing") {
    say("For your phone: install Tailscale on this PC and on the phone (https://tailscale.com/download),");
    say(`sign in to the same account on both, then run: ${PHONE_AGAIN}`);
    return 0;
  }
  if (access.state === "stopped") {
    say(`For your phone: Tailscale is installed but not signed in. Run \`tailscale up\` (or open the Tailscale app), then run: ${PHONE_AGAIN}`);
    return 0;
  }
  let published = false;
  if (access.serving_url === null) {
    if (access.serve_command === null) {
      if (chosen === "") say(`Tailscale on this PC already uses every HTTPS port this would take (${HTTPS_PORTS.join(", ")}). Settings → Phone shows what to do.`);
      else if (candidates.length === 0) say(`${HTTPS_PORT_VARIABLE} is "${chosen}", which is not a port (1-65535). Fix it where you set it (the plugin's env file, or the installer's command), then run: ${PHONE_AGAIN}`);
      else say(`Tailscale on this PC already uses HTTPS port ${candidates[0]}, which ${HTTPS_PORT_VARIABLE} names, so the app is not published on another one. Free that port or name another, then run: ${PHONE_AGAIN}`);
      return chosen !== "" && candidates.length === 0 ? 1 : 0;
    }
    say(`Publishing the app to your tailnet: ${access.serve_command}`);
    const [, ...args] = access.serve_command.split(" ");
    const serve = Bun.spawn([binary, ...args.slice(0, 1), "--yes", ...args.slice(1)], { windowsHide: true, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    const timer = setTimeout(() => serve.kill(), SERVE_TIMEOUT_MS);
    const code = await serve.exited;
    clearTimeout(timer);
    if (code !== 0) {
      say(`Tailscale did not take it (exit ${code}).${platform() === "linux" ? " On Linux, let your user change Tailscale once with `sudo tailscale set --operator=$USER`," : ""}`);
      say(`then run: ${PHONE_AGAIN}   Or run the command above yourself.`);
      return 1;
    }
    output = await readTailscale(binary);
    access = parseTailscale(output, port, candidates);
    published = true;
  }
  const url = access.serving_url;
  if (url === null) {
    say("Tailscale accepted the command, but does not report the address yet. Settings → Phone shows it once it does.");
    return 1;
  }
  const httpsPort = new URL(url).port || "443";
  if (published) say(`Tailscale now serves ${url} → http://127.0.0.1:${port}, for your tailnet only. To undo: tailscale serve --https=${httpsPort} off`);
  const owner = parseTailscaleOwner(output?.status ?? null);
  const ip = parseTailscaleIp(output?.status ?? null);
  say("");
  say(`On your phone: ${link(url)}`);
  // the name, not the IP, is what the HTTPS certificate is for: https://100.x.y.z would warn
  if (ip !== null) say(`Tailscale IP of this PC: ${ip}. Open the name above, not the IP: the HTTPS certificate is for the name.`);
  say(`Scan this with a phone signed in to Tailscale${owner === null ? "" : ` as ${owner}`}; that login gets in without a code (with OVIS_TOKEN set, after entering the token once).`);
  say("Anyone else on your tailnet needs a pairing code: Settings → Devices, or the pair command.");
  say(qr(url));
  return 0;
}
