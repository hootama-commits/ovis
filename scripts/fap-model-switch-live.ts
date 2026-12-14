#!/usr/bin/env bun
/**
 * FAP model-switch live test: proves, against real agent CLIs and a real model proxy, that switching a thread's model
 * and reasoning level through @ovis/sdk reaches the harness. Not part of CI: every run spends a few model calls.
 *
 * What it does, all inside one throwaway root (/tmp/fms-XXXX, kept short so every socket path stays far under the
 * 108-byte limit):
 * - runs an isolated Ovis host (its own state folder, an owner token, a paired watch device) in a child process whose
 *   HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and XDG folders point into the root and whose environment is an allow list, so
 *   nothing reads or writes the real agent configs or accounts; agent working folders sit outside that HOME too;
 * - puts a recording forwarder in front of the model proxy, so the test sees which model and reasoning effort each
 *   harness actually sent;
 * - per harness (FMS_HARNESSES, default claude,codex,omo): agents.models, picks two cheap models A and B, creates a
 *   thread on A at reasoning "low" and runs one tiny turn; checks that a read-only caller cannot set the model; switches
 *   to B and reasoning "high" and runs one more tiny turn; checks that turn 1 ran on A at low and turn 2 on B at high in
 *   three places: the thread's turn_started events, the thread's own view, and the requests the harness sent; last, an
 *   unknown model: refused with model_not_found by a harness that lists its models, and by a free-name harness (Claude
 *   Code, Codex) stored and then failing its own turn on that very name, never running another model;
 * - skips a harness that is not installed here or cannot list models, and says why.
 *
 * Run it on a pen-cc VM through dori heavy (never on the maintainer's PC), from a worktree:
 *
 *   dori heavy fms -- env FMS_PROXY_URL=http://127.0.0.1:18318 FMS_SKILL=$HOME/omo-harness-skill \
 *     FMS_TOOLS=$HOME/.cache/ovis-fms-tools bun scripts/fap-model-switch-live.ts --install-tools
 *
 * Environment:
 * - FMS_PROXY_URL      the model proxy (CLIProxyAPI or anything that speaks /v1/messages and /v1/responses), default
 *                      http://127.0.0.1:8318. It must already answer when the script starts.
 * - FMS_PROXY_KEY_FILE a file holding the proxy key: its first line, whole. Without it no key is added (the proxy, or
 *                      a tunnel in front of it, supplies one). The key reaches the forwarder on its stdin only, never
 *                      an environment, and is masked in everything printed.
 * - FMS_PROXY_KEY_NAME read FMS_PROXY_KEY_FILE as an env file instead, and take the value of its NAME=value line
 *                      (e.g. OVIS_TEAM_PROXY_KEY).
 * - FMS_SKILL          the omo-harness skill folder, default ~/.agents/skills/omo-harness of the real HOME. It is
 *                      linked into the isolated HOME, where the host's default `link serve` lookup finds it.
 * - FMS_TOOLS          a folder whose node_modules holds @anthropic-ai/claude-code, @openai/codex and
 *                      @anthropic-ai/claude-agent-sdk; --install-tools installs the pinned versions below there.
 * - FMS_HARNESSES      comma-separated harness ids, default claude,codex,omo.
 * - FMS_MODELS_<ID>    "A,B" to choose the two models of a harness (e.g. FMS_MODELS_CLAUDE) instead of the pick below.
 * - FMS_TURN_MS        how long one turn may take, default 180000; FMS_RUN_MS the whole inner run, default 1200000.
 *
 * Output: one line per check (PASS / FAIL / SKIP), then `FMS_RESULT <json>`. Exit 0 when nothing failed and at least
 * one harness passed every check. Linux only: the cleanup check reads /proc.
 */
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createServer, type ServerInstance } from "../apps/host/index.ts";
import { hostBridge } from "../apps/host/services/fap/bridge.ts";
import { createOvisClient, type Delivered, type JsonObject, type OvisClient, isOvisError } from "../packages/sdk/index.ts";

const PINS = { claude: "2.1.330", codex: "0.177.3", sdk: "0.3.332" } as const;
const OWNER = `fms-owner-${crypto.randomUUID()}`;
const TURN_MS = Number(process.env["FMS_TURN_MS"] ?? 180_000);
const RUN_MS = Number(process.env["FMS_RUN_MS"] ?? 1_200_000);
const CALL_MS = 60_000;
const INSTALL_MS = 600_000;
const EXIT_MS = 30_000;
/** Harnesses whose requests name the reasoning effort: there a missing effort is a failure, not a skip. */
const EFFORT_ON_THE_WIRE = new Set(["claude", "codex"]);
const realHome = homedir();
let secret: string | undefined;

const limit = (): AbortSignal => AbortSignal.timeout(CALL_MS);

const masked = (text: string): string => secret === undefined || secret === "" ? text : text.split(secret).join("<key>");

/** What a check prints: the proxy key masked, and no detail longer than a line. */
function shown(text: string): string {
  const safe = masked(text);
  return safe.length > 300 ? `${safe.slice(0, 300)}...` : safe;
}

type Verdict = "PASS" | "FAIL" | "SKIP";
const results: { harness: string; check: string; verdict: Verdict; detail: string }[] = [];
function report(harness: string, check: string, verdict: Verdict, detail = ""): void {
  results.push({ harness, check, verdict, detail });
  console.log(`${verdict} ${harness} ${check}${detail === "" ? "" : `: ${shown(detail)}`}`);
}
function check(harness: string, name: string, ok: boolean, detail: string): boolean {
  report(harness, name, ok ? "PASS" : "FAIL", detail);
  return ok;
}

interface Sent { readonly path: string; readonly model?: string; readonly effort?: string; readonly markers: readonly string[]; readonly status: number }

/**
 * The key in a file: its first line that is neither blank nor a comment, taken whole, or, when `name` is given, the
 * value of the `name=value` line (an env file). Nothing is guessed, so a key with `=` in it stays whole.
 */
function keyIn(text: string, name?: string): string {
  const lines = text.split("\n").map((entry) => entry.trim()).filter((entry) => entry !== "" && !entry.startsWith("#"));
  if (name === undefined || name === "") return lines[0] ?? "";
  const line = lines.map((entry) => entry.replace(/^export\s+/, "")).find((entry) => entry.startsWith(`${name}=`));
  assert.ok(line !== undefined, `the key file has no ${name}= line`);
  return line.slice(name.length + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
}

/** The reasoning effort a request asked for, as Anthropic's Messages API or OpenAI's Responses API names it. */
function effortOf(body: Record<string, unknown>): string | undefined {
  const field = (parent: unknown, name: string): unknown => typeof parent === "object" && parent !== null ? (parent as Record<string, unknown>)[name] : undefined;
  const effort = field(body["output_config"], "effort") ?? field(body["reasoning"], "effort");
  if (typeof effort === "string") return effort;
  const thinking = body["thinking"];
  if (field(thinking, "type") === "disabled") return "thinking:disabled";
  const budget = field(thinking, "budget_tokens");
  if (typeof budget === "number") return `thinking:${budget}`;
  return undefined;
}

function startForwarder(upstream: string, key: string | undefined): { url: string; sent: Sent[]; stop(): void } {
  const sent: Sent[] = [];
  const base = upstream.replace(/\/+$/, "");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();
      const headers = new Headers(request.headers);
      for (const name of ["host", "content-length", "accept-encoding"]) headers.delete(name);
      if (key !== undefined) {
        headers.set("authorization", `Bearer ${key}`);
        headers.set("x-api-key", key);
      }
      const answer = await fetch(`${base}${url.pathname}${url.search}`, { method: request.method, headers, ...(body === undefined ? {} : { body }) });
      if (body !== undefined && body.startsWith("{")) {
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          const model = typeof parsed["model"] === "string" ? parsed["model"] : undefined;
          const effort = effortOf(parsed);
          sent.push({ path: url.pathname, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }), markers: [...new Set(body.match(/fms-turn-[a-z0-9]+/g) ?? [])], status: answer.status });
        } catch {
          // a body that is not JSON names no model
        }
      }
      const out = new Headers(answer.headers);
      out.delete("content-encoding");
      out.delete("content-length");
      return new Response(answer.body, { status: answer.status, headers: out });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, sent, stop: () => void server.stop(true) };
}

/** Runs a child to its end within `ms`, or ends it (it is this run's own child) and says so. */
async function bounded(child: Bun.Subprocess, ms: number): Promise<number | "timeout"> {
  const ended = await Promise.race([child.exited, Bun.sleep(ms).then(() => "timeout" as const)]);
  if (ended !== "timeout") return ended;
  child.kill("SIGTERM");
  await Promise.race([child.exited, Bun.sleep(EXIT_MS)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  return "timeout";
}

async function installTools(tools: string): Promise<void> {
  const want: Record<string, string> = { "@anthropic-ai/claude-code": PINS.claude, "@openai/codex": PINS.codex, "@anthropic-ai/claude-agent-sdk": PINS.sdk };
  const missing = Object.entries(want).filter(([name, version]) => {
    try {
      return (JSON.parse(readFileSync(join(tools, "node_modules", name, "package.json"), "utf8")) as { version?: string }).version !== version;
    } catch {
      return true;
    }
  });
  if (missing.length === 0) return;
  mkdirSync(tools, { recursive: true });
  if (!Bun.file(join(tools, "package.json")).size) writeFileSync(join(tools, "package.json"), "{\"private\":true}\n");
  const npm = Bun.spawn(["npm", "install", "--no-audit", "--no-fund", "--prefix", tools, ...missing.map(([name, version]) => `${name}@${version}`)], {
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: realHome },
    stdout: "inherit",
    stderr: "inherit",
  });
  assert.equal(await bounded(npm, INSTALL_MS), 0, "npm install of the pinned harness CLIs failed or timed out");
}

/** The only variables of this process the inner run keeps: locale, terminal, certificates and the FMS_ settings. */
const KEPT = /^(LANG|LC_[A-Z]+|TERM|TZ|USER|LOGNAME|SHELL|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|FMS_(?!PROXY_KEY_FILE$)[A-Z_]+)$/;

/**
 * The isolated root's folders and the environment the inner run gets. Bun's os.homedir() keeps the HOME a process
 * started with, so the host (whose `link serve` lookup and child cwd follow homedir()) runs in a child started with it.
 */
function isolatedEnv(root: string, tools: string, skill: string): Record<string, string> {
  const home = join(root, "h");
  for (const dir of [home, join(root, "w"), join(home, ".agents", "skills"), join(home, ".claude"), join(home, ".codex"), join(home, ".config"), join(home, ".cache"), join(home, ".local", "state"), join(home, ".local", "share")]) mkdirSync(dir, { recursive: true });
  symlinkSync(skill, join(home, ".agents", "skills", "omo-harness"));
  const kept = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && KEPT.test(entry[0])));
  const node = Bun.which("node");
  assert.ok(node !== null, "node is not on PATH: the npm launchers of claude and codex start with `#!/usr/bin/env node`");
  return {
    ...kept,
    FMS_INNER: root,
    FMS_TOOLS: tools,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    OMO_HARNESS_CLAUDE_SDK: join(tools, "node_modules", "@anthropic-ai", "claude-agent-sdk"),
    ANTHROPIC_API_KEY: "fms-local",
    FMS_CODEX_KEY: "fms-local",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    PATH: [join(tools, "node_modules", ".bin"), dirname(process.execPath), dirname(node), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
  };
}

/** Points the harnesses at the forwarder: Claude Code through its base URL, Codex through a provider in its config. */
function useForwarder(home: string, forwarder: string): void {
  process.env["ANTHROPIC_BASE_URL"] = forwarder;
  writeFileSync(join(home, ".codex", "config.toml"), [
    "model_provider = \"fms\"",
    "[model_providers.fms]",
    "name = \"fms\"",
    `base_url = "${forwarder}/v1"`,
    "env_key = \"FMS_CODEX_KEY\"",
    "wire_api = \"responses\"",
    "",
  ].join("\n"));
}

/** The processes still running with this run's root in their environment: what this run started and did not end. */
function leftBehind(root: string): number[] {
  const marker = `FMS_INNER=${root}\0`;
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (`${readFileSync(`/proc/${name}/environ`, "latin1")}\0`.includes(marker)) pids.push(Number(name));
    } catch {
      // gone, or another user's
    }
  }
  return pids;
}

function errorCode(error: unknown): string {
  if (isOvisError(error)) return `${error.kind}/${error.code} (${error.message})`;
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

type Attempt<T> = { ok: true; value: T } | { ok: false; code: string; error: unknown };
async function attempt<T>(run: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, code: errorCode(error), error };
  }
}

/** A refusal the SDK made itself because the link's hello does not offer the op: the read-only link's answer. */
function notOffered(result: Attempt<unknown>): boolean {
  return !result.ok && isOvisError(result.error) && result.error.code === "unsupported" && result.error.details?.["reason"] === "op_not_offered";
}

type Turn = { readonly started?: { model: string }; readonly ended?: { status: string; response: string; error?: string } };

/** Waits for the turn's turn_ended on a live subscription (replaying what is stored), bounded by TURN_MS. */
async function waitTurn(client: OvisClient, thread: string, turnId: string): Promise<Turn> {
  const turn: { started?: { model: string }; ended?: { status: string; response: string; error?: string } } = {};
  const signal = AbortSignal.timeout(TURN_MS);
  try {
    for await (const event of client.agents.get(thread).subscribe({ replay: true, signal }) as AsyncIterable<Delivered>) {
      if (!("turn_id" in event) || event.turn_id !== turnId) continue;
      if (event.kind === "turn_started") turn.started = { model: String((event as { model?: unknown }).model) };
      if (event.kind === "turn_ended") {
        const ended = event as { status: string; response: string; error?: string };
        turn.ended = { status: ended.status, response: ended.response, ...(ended.error === undefined ? {} : { error: ended.error }) };
        break;
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return turn;
}

function endedText(turn: Turn): string {
  if (turn.ended === undefined) return `no turn_ended within ${TURN_MS} ms`;
  return `status=${turn.ended.status} response=${JSON.stringify(masked(turn.ended.response).slice(0, 60))}${turn.ended.error === undefined ? "" : ` error=${JSON.stringify(masked(turn.ended.error).slice(0, 160))}`}`;
}

function turnIdOf(result: JsonObject): string {
  const direct = result["turn_id"];
  if (typeof direct === "string") return direct;
  const prompt = result["prompt"];
  if (typeof prompt === "object" && prompt !== null && !Array.isArray(prompt) && typeof (prompt as JsonObject)["turn_id"] === "string") return (prompt as JsonObject)["turn_id"] as string;
  throw new Error("the answer names no turn id");
}

function viewOf(result: JsonObject): JsonObject {
  const thread = result["thread"];
  return typeof thread === "object" && thread !== null && !Array.isArray(thread) ? thread as JsonObject : result;
}

/** One frame over a raw /ws/fap socket and the server's answer, with no SDK in between; bounded by CALL_MS. */
async function rawCall(port: number, authorization: string, op: string, params: JsonObject): Promise<{ hello: Record<string, unknown>; answer: Record<string, unknown> }> {
  const deadline = Date.now() + CALL_MS;
  const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const ws = new Socket(`ws://127.0.0.1:${port}/ws/fap?mode=operate`, { headers: { authorization } });
  const replies: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  const woken = () => new Promise<void>((resolve) => { wake = resolve; });
  ws.addEventListener("message", (event) => { replies.push(JSON.parse(String(event.data)) as Record<string, unknown>); wake?.(); });
  ws.addEventListener("close", () => wake?.());
  const next = async (id: number): Promise<Record<string, unknown>> => {
    for (;;) {
      const found = replies.find((reply) => reply["id"] === id);
      if (found !== undefined) return found;
      if (Date.now() >= deadline || ws.readyState === WebSocket.CLOSED) throw new Error(`no answer to frame ${id}`);
      await Promise.race([woken(), Bun.sleep(deadline - Date.now())]);
    }
  };
  try {
    const opening = new Promise<boolean>((resolve) => {
      ws.addEventListener("open", () => resolve(true), { once: true });
      ws.addEventListener("error", () => resolve(false), { once: true });
    });
    const opened = await Promise.race([opening, Bun.sleep(CALL_MS).then(() => false)]);
    if (!opened) throw new Error("the raw /ws/fap socket did not open");
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } }));
    const hello = await next(1);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "call", params: { op, params } }));
    return { hello: (hello["result"] ?? hello["error"] ?? {}) as Record<string, unknown>, answer: await next(2) };
  } finally {
    ws.close();
  }
}

const CHEAP: Record<string, readonly RegExp[]> = {
  // Claude Code lists aliases (default, opus, sonnet, haiku): haiku is the cheapest, sonnet the next
  claude: [/haiku/, /sonnet/],
  codex: [/luna/, /mini/, /nano/],
};

function pickModels(harness: string, listed: readonly { id: string }[]): [string, string] | string {
  const override = process.env[`FMS_MODELS_${harness.toUpperCase()}`];
  if (override !== undefined && override.includes(",")) {
    const [a, b] = override.split(",").map((part) => part.trim());
    return [a!, b!];
  }
  const ids = listed.map((entry) => entry.id);
  const unique = [...new Set((CHEAP[harness] ?? [/haiku|luna|mini|nano|flash/]).flatMap((pattern) => ids.filter((id) => pattern.test(id))))];
  if (unique.length >= 2) return [unique[0]!, unique[1]!];
  return `fewer than two cheap models listed (${ids.join(", ")}); set FMS_MODELS_${harness.toUpperCase()}=A,B`;
}

/** The generation requests (not token counts or other side calls) that carried a turn's marker and named a model. */
function wireFor(sent: readonly Sent[], marker: string): Sent[] {
  return sent.filter((entry) => GENERATE.test(entry.path) && entry.markers.includes(marker) && entry.model !== undefined);
}

const GENERATE = /^\/v1\/(?:messages|responses|chat\/completions)$/;

const okStatus = (entry: Sent): boolean => entry.status >= 200 && entry.status < 300;
const wireText = (wire: readonly Sent[]): string => JSON.stringify(wire.map((entry) => `${entry.path} ${entry.model} ${entry.effort ?? "-"} ${entry.status}`));

/**
 * Whether a model the harness sent is the one asked for: the same id, or for an alias without a version (Claude Code's
 * `haiku`, `sonnet`) a full id of that family (`claude-haiku-5-5`).
 */
function sameModel(asked: string, wire: string | undefined): boolean {
  if (wire === undefined) return false;
  const a = asked.toLowerCase().replace(/^[^/]+\//, "");
  const w = wire.toLowerCase().replace(/^[^/]+\//, "");
  if (w === a) return true;
  return !/\d/.test(a) && w.split(/[-_.]/).includes(a);
}

/**
 * A turn ran on `model`: some request of it was answered 2xx, and every request of it named that model and, rate
 * limiting (429, which the harness retries) aside, succeeded.
 */
function ranOn(wire: readonly Sent[], model: string): boolean {
  return wire.some(okStatus) && wire.every((entry) => sameModel(model, entry.model) && (okStatus(entry) || entry.status === 429));
}

interface HarnessEntry { readonly id: string; readonly available?: boolean; readonly capabilities?: { readonly models?: string; readonly reasoning?: readonly string[] }; readonly surfaces?: readonly { readonly id: string; readonly available?: boolean; readonly reason?: string }[] }

interface Context { readonly app: ServerInstance; readonly owner: OvisClient; readonly ownerRead: OvisClient; readonly watch: OvisClient; readonly watchToken: string; readonly work: string; readonly sent: Sent[] }

async function runHarness(ctx: Context, harness: string, entry: HarnessEntry): Promise<void> {
  const { owner, sent } = ctx;
  const listed = await attempt(() => owner.agents.models({ harness, signal: limit() }));
  if (!listed.ok) {
    const unlisted = isOvisError(listed.error) && listed.error.code === "unsupported" && JSON.stringify(listed.error.details ?? {}).includes("models_unlisted");
    report(harness, "models", unlisted ? "SKIP" : "FAIL", `agents.models refused: ${listed.code}`);
    return;
  }
  const list = listed.value["models"];
  if (!Array.isArray(list) || list.length === 0 || !list.every((model) => typeof model === "object" && model !== null && typeof (model as { id?: unknown }).id === "string")) {
    report(harness, "models", "FAIL", `agents.models answered no usable list: ${JSON.stringify(list)}`);
    return;
  }
  const models = list as { id: string }[];
  console.log(`INFO ${harness} models: ${models.map((model) => model.id).join(", ")}${typeof listed.value["default"] === "string" ? ` (default ${listed.value["default"]})` : ""}`);
  const picked = pickModels(harness, models);
  if (typeof picked === "string") {
    report(harness, "models", "SKIP", picked);
    return;
  }
  const [modelA, modelB] = picked;
  report(harness, "models", "PASS", `A=${modelA} B=${modelB}`);
  const levels = entry.capabilities?.reasoning ?? [];
  const reasoning = levels.includes("low") && levels.includes("high");
  if (!reasoning && EFFORT_ON_THE_WIRE.has(harness)) {
    report(harness, "reasoning levels", "FAIL", `capabilities.reasoning lacks low or high: ${JSON.stringify(levels)}`);
    return;
  }

  const nonce = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
  const marker1 = `fms-turn-${nonce}a`;
  const marker2 = `fms-turn-${nonce}b`;
  const marker3 = `fms-turn-${nonce}c`;
  const created = await attempt(() => owner.agents.create({
    harness,
    cwd: ctx.work,
    model: modelA,
    name: `fms-${harness}-${nonce}`,
    permission_preset: "read-only",
    ...(reasoning ? { reasoning: "low" as const } : {}),
    prompt: `Reply with exactly this word and nothing else: ${marker1}`,
    signal: limit(),
  }));
  if (!created.ok) {
    report(harness, "create", "FAIL", created.code);
    return;
  }
  const thread = created.value.thread;
  try {
    const turn1 = await waitTurn(owner, thread.id, turnIdOf(created.value.result));
    const wire1 = wireFor(sent, marker1);
    check(harness, "turn 1 ended", turn1.ended?.status === "success", endedText(turn1));
    check(harness, "turn 1 turn_started.model is A", turn1.started?.model === modelA, `turn_started.model=${turn1.started?.model}`);
    check(harness, "turn 1 ran on A", ranOn(wire1, modelA), wireText(wire1));
    const view1 = viewOf(await thread.read({ limit: 1, signal: limit() }));
    check(harness, "thread view says A", view1["model"] === modelA, `model=${JSON.stringify(view1["model"])}`);
    if (reasoning) check(harness, "thread view says low", view1["reasoning"] === "low", `reasoning=${JSON.stringify(view1["reasoning"])}`);

    // a read-only caller cannot set the model: the SDK refuses before sending (the read link's hello offers no
    // thread_set_model), and the server refuses the raw frame itself; the thread keeps model A
    const watchSet = await attempt(() => ctx.watch.agents.get(thread.id).setModel(modelB, { signal: limit() }));
    check(harness, "watch device set_model refused (SDK)", notOffered(watchSet), watchSet.ok ? "accepted" : watchSet.code);
    const readSet = await attempt(() => ctx.ownerRead.agents.get(thread.id).setModel(modelB, { signal: limit() }));
    check(harness, "owner read link set_model refused (SDK)", notOffered(readSet), readSet.ok ? "accepted" : readSet.code);
    const raw = await rawCall(ctx.app.port, `Device ${ctx.watchToken}`, "thread_set_model", { thread: thread.id, model: modelB });
    const rawError = raw.answer["error"] as { code?: number; data?: { op?: string } } | undefined;
    check(harness, "watch device set_model refused by the server (raw frame)", raw.hello["access"] === "read" && rawError?.code === 102 && rawError.data?.op === "thread_set_model", `hello.access=${JSON.stringify(raw.hello["access"])} answer=${JSON.stringify(raw.answer)}`);
    const viewKept = viewOf(await thread.read({ limit: 1, signal: limit() }));
    check(harness, "thread keeps A after the refusals", viewKept["model"] === modelA, `model=${JSON.stringify(viewKept["model"])}`);

    const setB = await attempt(() => thread.setModel(modelB, { signal: limit() }));
    check(harness, "set_model B", setB.ok, setB.ok ? "" : setB.code);
    if (reasoning) {
      const setHigh = await attempt(() => thread.setReasoning("high", { signal: limit() }));
      check(harness, "set_reasoning high", setHigh.ok, setHigh.ok ? "" : setHigh.code);
    }
    const view2 = viewOf(await thread.read({ limit: 1, signal: limit() }));
    check(harness, "thread view says B", view2["model"] === modelB, `model=${JSON.stringify(view2["model"])}`);
    if (reasoning) check(harness, "thread view says high", view2["reasoning"] === "high", `reasoning=${JSON.stringify(view2["reasoning"])}`);

    const turn2 = await waitTurn(owner, thread.id, turnIdOf(await thread.send({ message: `Reply with exactly this word and nothing else: ${marker2}`, signal: limit() })));
    const wire2 = wireFor(sent, marker2);
    check(harness, "turn 2 ended", turn2.ended?.status === "success", endedText(turn2));
    check(harness, "turn 2 turn_started.model is B", turn2.started?.model === modelB, `turn_started.model=${turn2.started?.model}`);
    check(harness, "turn 2 ran on B", ranOn(wire2, modelB), wireText(wire2));
    const models1 = new Set(wire1.map((item) => item.model));
    check(harness, "turn 2 sent no model of turn 1", wire2.length > 0 && wire2.every((item) => !models1.has(item.model)), `turn1=${JSON.stringify([...models1])}`);
    if (reasoning) {
      const efforts1 = wire1.map((item) => item.effort);
      const efforts2 = wire2.map((item) => item.effort);
      const told = [...efforts1, ...efforts2].some((value) => value !== undefined);
      if (told || EFFORT_ON_THE_WIRE.has(harness)) {
        check(harness, "reasoning low then high on the wire", efforts1.length > 0 && efforts2.length > 0 && efforts1.every((value) => value === "low") && efforts2.every((value) => value === "high"), `turn1=${JSON.stringify(efforts1)} turn2=${JSON.stringify(efforts2)}`);
      } else {
        report(harness, "reasoning on the wire", "SKIP", `${harness} sends no effort field; checked on the thread view only`);
      }
    }

    // Last, an unknown model. A harness that lists its models refuses a name it does not list. A free-name one
    // (capabilities.models "free": Claude Code and Codex, which take full ids their lists leave out) stores any name,
    // so its next turn must fail on that very name, refused by the provider, rather than run on another model.
    const unknownModel = `fms-no-such-model-${nonce}`;
    const unknown = await attempt(() => thread.setModel(unknownModel, { signal: limit() }));
    if (entry.capabilities?.models === "listed") {
      check(harness, "unknown model refused model_not_found", !unknown.ok && isOvisError(unknown.error) && unknown.error.code === "model_not_found", unknown.ok ? "accepted" : unknown.code);
    } else {
      check(harness, "unknown model stored by a free-name harness", unknown.ok, unknown.ok ? `models=${String(entry.capabilities?.models)}` : unknown.code);
      const turn3 = await waitTurn(owner, thread.id, turnIdOf(await thread.send({ message: `Reply with exactly this word and nothing else: ${marker3}`, signal: limit() })));
      const wire3 = wireFor(sent, marker3);
      // refused for that model (400 or 404, the turn's error naming it), not rate limited or refused for another reason
      const refused = wire3.length > 0 && wire3.every((item) => item.model === unknownModel && (item.status === 400 || item.status === 404));
      const named = `${turn3.ended?.error ?? ""} ${turn3.ended?.response ?? ""}`.includes(unknownModel);
      check(harness, "unknown model's turn fails on that name, never on another model", turn3.ended?.status === "error" && refused && named, `${endedText(turn3)} wire=${wireText(wire3)}`);
    }
  } finally {
    const closed = await attempt(() => thread.close({ force: true, signal: limit() }));
    check(harness, "thread closed", closed.ok && closed.value["closed"] !== false, closed.ok ? `closed=${JSON.stringify(closed.value["closed"])}` : closed.code);
  }
}

/** Installs the tools, checks the proxy, makes the isolated root and runs `inner` in a child that starts with its HOME. */
async function outer(): Promise<number> {
  const upstream = process.env["FMS_PROXY_URL"] ?? "http://127.0.0.1:8318";
  const skill = resolve(process.env["FMS_SKILL"] ?? join(realHome, ".agents", "skills", "omo-harness"));
  const tools = resolve(process.env["FMS_TOOLS"] ?? join(realHome, ".cache", "ovis-fms-tools"));
  const keyFile = process.env["FMS_PROXY_KEY_FILE"];
  secret = keyFile === undefined || keyFile === "" ? undefined : keyIn(readFileSync(resolve(keyFile), "utf8"), process.env["FMS_PROXY_KEY_NAME"]);
  assert.ok(lstatSync(join(skill, "scripts", "cli.ts")).isFile(), `no omo-harness skill at ${skill}`);
  if (process.argv.includes("--install-tools")) await installTools(tools);
  const reach = await attempt(() => fetch(`${upstream.replace(/\/+$/, "")}/v1/models`, { signal: AbortSignal.timeout(10_000) }));
  assert.ok(reach.ok, `the model proxy at ${upstream} does not answer (${reach.ok ? "" : reach.code})`);

  const root = mkdtempSync("/tmp/fms-");
  try {
    // the longest socket a harness opens here (codex's app-server control socket) stays far below the 108-byte limit
    assert.ok(join(root, "h", ".codex", "app-server-control", "app-server-control.sock").length < 100, `root ${root} is too long for unix socket paths`);
    const child = Bun.spawn([process.execPath, import.meta.path], { env: isolatedEnv(root, tools, skill), cwd: join(root, "w"), stdin: new Blob([secret ?? ""]), stdout: "inherit", stderr: "inherit" });
    const code = await bounded(child, RUN_MS);
    if (code === "timeout") console.log(`FAIL run: the inner run took longer than ${RUN_MS} ms and was ended`);
    // every process the run started (link serve, turn runners, harness CLIs) carries the root in its environment
    const deadline = Date.now() + EXIT_MS;
    let left = leftBehind(root);
    while (left.length > 0 && Date.now() < deadline) {
      await Bun.sleep(250);
      left = leftBehind(root);
    }
    if (left.length > 0) {
      console.log(`FAIL cleanup: processes of this run still running ${EXIT_MS} ms after it ended: ${left.join(", ")}`);
      return 1;
    }
    return code === "timeout" ? 1 : code;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function inner(root: string): Promise<number> {
  secret = (await Bun.stdin.text()) || undefined;
  const upstream = process.env["FMS_PROXY_URL"] ?? "http://127.0.0.1:8318";
  const harnesses = (process.env["FMS_HARNESSES"] ?? "claude,codex,omo").split(",").map((name) => name.trim()).filter(Boolean);
  const home = join(root, "h");
  const work = join(root, "w");
  assert.equal(homedir(), home, "the inner run starts with the isolated HOME");
  const forwarder = startForwarder(upstream, secret);
  useForwarder(home, forwarder.url);
  let app: ServerInstance | undefined;
  const clients: OvisClient[] = [];
  try {
    app = createServer({ port: 0, hostname: "127.0.0.1", stateDir: join(root, "s"), token: OWNER, tailscaleOwner: null, machines: false, sidecar: false });
    const devices = app.context.services.devices;
    const paired = devices.pair(devices.startPairing().code, "FMS watch", "watch");
    assert.ok(paired !== null, "the watch device did not pair");
    devices.match(paired.token);

    const url = `http://127.0.0.1:${app.port}`;
    const owner = createOvisClient({ url, token: OWNER });
    const ownerRead = createOvisClient({ url, token: OWNER, fapMode: "read" });
    const watch = createOvisClient({ url, deviceToken: paired.token });
    clients.push(owner, ownerRead, watch);

    const hello = await owner.fapLink().hello(limit());
    check("host", "owner link hello", hello.access === "operate" && hello.ops.includes("thread_set_model"), `access=${hello.access} ops=${hello.ops.length}`);
    const watchHello = await watch.fapLink().hello(limit());
    check("host", "watch device link is read-only", watchHello.access === "read" && !watchHello.ops.includes("thread_set_model"), `access=${watchHello.access}`);

    const listing = await owner.agents.harnesses({ signal: limit() });
    const entries = (listing["harnesses"] ?? []) as unknown as readonly HarnessEntry[];
    for (const harness of harnesses) {
      const entry = entries.find((item) => item.id === harness);
      if (entry === undefined) {
        report(harness, "harness", "SKIP", "not listed by harnesses()");
        continue;
      }
      if (entry.available !== true) {
        report(harness, "harness", "SKIP", `not available here: ${(entry.surfaces ?? []).map((surface) => `${surface.id} ${surface.reason ?? "unavailable"}`).join(", ")}`);
        continue;
      }
      try {
        await runHarness({ app, owner, ownerRead, watch, watchToken: paired.token, work, sent: forwarder.sent }, harness, entry);
      } catch (error) {
        report(harness, "scenario", "FAIL", error instanceof Error ? error.stack ?? error.message : String(error));
      }
    }
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await hostBridge().close();
    await app?.stop();
    forwarder.stop();
  }

  const failed = results.filter((entry) => entry.verdict === "FAIL");
  const passed = [...new Set(results.map((entry) => entry.harness))].filter((harness) => harness !== "host"
    && results.some((entry) => entry.harness === harness && entry.check === "turn 2 ran on B" && entry.verdict === "PASS")
    && !results.some((entry) => entry.harness === harness && entry.verdict === "FAIL"));
  const skipped = results.filter((entry) => entry.verdict === "SKIP" && (entry.check === "harness" || entry.check === "models"));
  console.log(`FMS_RESULT ${masked(JSON.stringify({ passed, failed: failed.map((entry) => `${entry.harness}: ${entry.check}`), skipped: skipped.map((entry) => `${entry.harness}: ${entry.detail}`), requests: forwarder.sent.length }))}`);
  return failed.length === 0 && passed.length > 0 ? 0 : 1;
}

const innerRoot = process.env["FMS_INNER"];
process.exit(innerRoot === undefined ? await outer() : await inner(innerRoot));
