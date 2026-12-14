// The Docker API a CI-only cloud VM gives ci.yml's Hook kill tests job, and nothing more. vm-runner.sh starts one per
// job, as root, and ends it when the job ends. It answers the calls scripts/self-hosted-runner/hook-test-container.sh
// makes for its one container, and writes every request it sends to the daemon itself: the method, path, query and
// body come from this file, never from the job's bytes, so nothing the daemon would read differently from this parser
// (a header, a body boundary, a JSON key in another case) reaches it. The container's image is the one vm-runner.sh
// built from main's scripts/self-hosted-runner/hook-test.Dockerfile, by id; the job builds nothing. A job that reached
// the daemon itself would be root on the VM, around its firewall (vm-runner.sh firewall), so any other call is 403.
//   bun hook-docker-proxy.ts --listen <socket> --upstream <docker socket> --hook-dir <dir> --image <image id>
import { lstatSync } from "node:fs";

export const IMAGE = "ovis-hook-test:vm";
export const CONTAINER = "ovis-hook-kill-tests";
/** The runner's user in the job container, who owns the job directory's src and out. */
export const JOB_UID = 1001;
/** The Docker API versions a request may name: Docker 29's oldest to a margin past the VMs' CLI. */
const API_MIN = 44;
const API_MAX = 60;
const MAX_HEAD = 16 * 1024;
const MAX_BODY = 64 * 1024;
const MAX_CLIENTS = 16;
/** A connection's longest life, the daemon's side included: the hook test ends within ten minutes. */
const MAX_CONNECTION_MS = 20 * 60 * 1000;
/** What a side may leave unread before both are closed. */
const MAX_PENDING = 16 * 1024 * 1024;
const MAX_LOG_LINES = 1000;

/** What a request asks for, read from the job's bytes; `send` is what goes to the daemon instead, or `why` it does not. */
export type Plan = { send: { method: string; path: string; body?: string }; id?: "created" } | { why: string };
const refuse = (why: string): Plan => ({ why });

/** The fixed configuration of the one container: only its command comes from the job. */
export function containerBody(cmd: string[], image: string, hookDir: string): string {
  return JSON.stringify({
    Image: image,
    User: "hooktest",
    Entrypoint: ["bash"],
    Cmd: cmd,
    Env: null,
    NetworkingConfig: { EndpointsConfig: {} },
    HostConfig: {
      NetworkMode: "none",
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Init: true,
      AutoRemove: true,
      PidsLimit: 2048,
      Memory: 2 * 1024 ** 3,
      MemorySwap: 2 * 1024 ** 3,
      NanoCpus: 2_000_000_000,
      Binds: [`${hookDir}/src:/src:ro`, `${hookDir}/out:/out`],
      // nothing it writes reaches the VM's disk but out (its own filesystem, vm-runner.sh hook_up): the image is read-only
      // and the two places the hook test writes are size-capped memory
      ReadonlyRootfs: true,
      // the daemon keeps none of its output on the VM's disk: the hook test writes its log to out
      LogConfig: { Type: "none", Config: {} },
      // exec: the hook test's harness runs the stand-ins it writes there (Docker's tmpfs is noexec unless told)
      Tmpfs: { "/home/hooktest": "rw,exec,nosuid,nodev,size=1536m,uid=1001,gid=1001,mode=0755", "/tmp": "rw,exec,nosuid,nodev,size=256m,mode=1777" },
    },
  });
}

/** The job's create request, as Docker CLI 29 sends it for hook-test-container.sh: its command, or why it is refused. */
function hookCommand(body: unknown, hookDir: string): string[] | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "no container config";
  const config = body as Record<string, unknown>;
  // the daemon gets containerBody's config whatever the job sends; these checks only make a changed script fail here,
  // loudly, rather than run in a container unlike the one its checks expect
  const keys = Object.keys(config);
  if (new Set(keys.map((key) => key.toLowerCase())).size !== keys.length) return "a config key named twice";
  if (config["Image"] !== IMAGE) return `only ${IMAGE} runs`;
  if (config["User"] !== "hooktest") return "the container runs as hooktest";
  if (JSON.stringify(config["Entrypoint"]) !== '["bash"]') return "the entrypoint is bash";
  const cmd = config["Cmd"];
  if (!Array.isArray(cmd) || cmd.length !== 2 || cmd[0] !== "-c" || typeof cmd[1] !== "string") return "the command is bash -c <script>";
  const host = config["HostConfig"] as Record<string, unknown> | undefined;
  const binds = host?.["Binds"];
  if (!Array.isArray(binds) || binds.length !== 2 || !binds.every((bind) => typeof bind === "string")
    || [...binds].sort().join("\n") !== [`${hookDir}/out:/out`, `${hookDir}/src:/src:ro`].join("\n")) return "the binds are the job directory's src (read-only) and out";
  if (host?.["NetworkMode"] !== "none") return "the container has no network";
  return cmd as string[];
}

const ID = /^[0-9a-f]{64}$/;
const created = (id: string, ids: ReadonlySet<string>): string | undefined => (/^[0-9a-f]{12,64}$/.test(id) ? [...ids].find((full) => full.startsWith(id)) : undefined);
const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;

/**
 * What the daemon is sent for one request of the job, from its parts. `ids` are the containers this proxy created;
 * the full id is what goes on, never the job's text.
 */
export function plan(method: string, target: string, body: unknown, ids: ReadonlySet<string>, image: string, hookDir: string): Plan {
  let url: URL;
  try { url = new URL(target, "http://docker"); } catch { return refuse("unreadable target"); }
  const rawPath = target.split("?")[0]!;
  if (url.hash || /%|\/\/|\/\.\.?(\/|$)/.test(rawPath) || url.pathname !== rawPath) return refuse("an unusual path");
  const version = /^\/v1\.(\d+)(?=\/)/.exec(url.pathname);
  if (version && !(Number(version[1]) >= API_MIN && Number(version[1]) <= API_MAX)) return refuse(`API version 1.${version[1]}`);
  const API = `v1.${version ? Number(version[1]) : API_MIN}`;
  const path = url.pathname.replace(/^\/v1\.\d+(?=\/)/, "");
  const query = url.searchParams;
  const keys = [...query.keys()];
  const only = (...allowed: string[]) => keys.every((key) => allowed.includes(key)) && new Set(keys).size === keys.length;
  if ((method === "GET" || method === "HEAD") && path === "/_ping" && keys.length === 0) return { send: { method, path: "/_ping" } };
  if (method === "GET" && path === "/version" && keys.length === 0) return { send: { method, path: `/${API}/version` } };
  if (method === "POST" && path === "/containers/create") {
    if (!only("name") || query.get("name") !== CONTAINER) return refuse(`the container is named ${CONTAINER}`);
    const cmd = hookCommand(body, hookDir);
    if (typeof cmd === "string") return refuse(cmd);
    return { send: { method, path: `/${API}/containers/create?name=${CONTAINER}`, body: containerBody(cmd, image, hookDir) }, id: "created" };
  }
  if (method === "GET" && path === "/containers/json") {
    if (!only("all", "filters") || (query.has("all") && query.get("all") !== "1")) return refuse("list options");
    if (query.get("filters") !== JSON.stringify({ name: { [`^/${CONTAINER}$`]: true } })) return refuse(`only ${CONTAINER} is listed`);
    return { send: { method, path: `/${API}/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ name: { [`^/${CONTAINER}$`]: true } }))}` } };
  }
  if (method === "GET" && path === "/events") {
    if (!only("since", "filters")) return refuse("events options");
    const since = query.get("since") ?? "";
    if (since && !RFC3339.test(since) && !/^\d{1,12}$/.test(since)) return refuse("events since");
    let filters: unknown;
    try { filters = JSON.parse(query.get("filters") ?? "null"); } catch { return refuse("unreadable event filters"); }
    const parsed = filters as { container?: Record<string, unknown>; event?: Record<string, unknown> } | null;
    const asked = Object.keys(parsed?.container ?? {});
    const full = asked.length === 1 ? created(asked[0]!, ids) : undefined;
    if (!full || JSON.stringify(Object.keys(parsed ?? {}).sort()) !== '["container","event"]' || JSON.stringify(parsed?.event) !== '{"destroy":true}') return refuse("events of this proxy's container only");
    const send = new URLSearchParams();
    if (since) send.set("since", since);
    send.set("filters", JSON.stringify({ container: { [full]: true }, event: { destroy: true } }));
    return { send: { method, path: `/${API}/events?${send}` } };
  }
  const own = /^\/containers\/([0-9a-f]{12,64})\/(start|wait|json|top)$/.exec(path);
  if (own) {
    const full = created(own[1]!, ids);
    if (!full) return refuse(`container ${own[1]} is not this proxy's`);
    const action = own[2]!;
    if (action === "start" && method === "POST" && keys.length === 0) return { send: { method, path: `/${API}/containers/${full}/start` } };
    if (action === "wait" && method === "POST" && only("condition") && ["", "not-running", "next-exit", "removed"].includes(query.get("condition") ?? "")) {
      return { send: { method, path: `/${API}/containers/${full}/wait${query.get("condition") ? `?condition=${query.get("condition")}` : ""}` } };
    }
    if (action === "json" && method === "GET" && keys.length === 0) return { send: { method, path: `/${API}/containers/${full}/json` } };
    if (action === "top" && method === "GET" && keys.length === 0) return { send: { method, path: `/${API}/containers/${full}/top` } };
  }
  return refuse(`${method} ${path} is not allowed`);
}

/** The job directory's src and out: real directories the runner's user owns, in a directory only root writes. */
export function hookDirSafe(hookDir: string): string | null {
  try {
    const dir = lstatSync(hookDir);
    if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o022) !== 0) return `${hookDir} is not a directory only root writes`;
    for (const name of ["src", "out"]) {
      const entry = lstatSync(`${hookDir}/${name}`);
      if (!entry.isDirectory() || entry.uid !== JOB_UID) return `${hookDir}/${name} is not the job's directory`;
    }
    return null;
  } catch (error) {
    return `${hookDir}: ${(error as Error).message}`;
  }
}

/** One request read from the job's bytes: a head of CRLF lines and a Content-Length body, nothing else, or why not. */
export function parseRequest(bytes: Uint8Array): { method: string; target: string; body: Uint8Array } | { why: string } | null {
  const text = new TextDecoder("latin1").decode(bytes);
  const end = text.indexOf("\r\n\r\n");
  if (end < 0) return bytes.length > MAX_HEAD ? { why: "request head too large" } : null;
  if (end > MAX_HEAD) return { why: "request head too large" };
  const [request, ...lines] = text.slice(0, end).split("\r\n");
  const match = /^(GET|HEAD|POST) (\/[!-~]*) HTTP\/1\.1$/.exec(request ?? "");
  if (!match) return { why: "unreadable request line" };
  let length = 0;
  let lengths = 0;
  for (const line of lines) {
    const header = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!header) return { why: "unreadable header" };
    const name = header[1]!.toLowerCase();
    if (name === "transfer-encoding") return { why: "no chunked body" };
    if (name === "content-length") {
      lengths += 1;
      if (!/^\d{1,6}$/.test(header[2]!)) return { why: "unreadable Content-Length" };
      length = Number(header[2]);
    }
  }
  if (lengths > 1) return { why: "Content-Length named twice" };
  if (length > MAX_BODY) return { why: "request body too large" };
  const start = end + 4;
  if (bytes.length < start + length) return null;
  // one request a connection: bytes after it would be a second request, which this proxy never reads
  if (bytes.length > start + length) return { why: "more than one request" };
  return { method: match[1]!, target: match[2]!, body: bytes.subarray(start, start + length) };
}

const encoder = new TextEncoder();
function answer(status: string, why: string): Uint8Array {
  const body = JSON.stringify({ message: `hook docker proxy: ${why}` });
  return encoder.encode(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${encoder.encode(body).length}\r\nConnection: close\r\n\r\n${body}`);
}
const forbidden = (why: string) => answer("403 Forbidden", why);
function concat(a: Uint8Array<ArrayBufferLike>, b: Uint8Array<ArrayBufferLike>): Uint8Array<ArrayBufferLike> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

type Writer = { write: (bytes: Uint8Array<ArrayBufferLike>) => void; end: () => void; drain: () => void };
/** A socket writer that keeps what the socket did not take and sends it on drain; past MAX_PENDING it calls `overflow`. */
function writer(socket: { write: (bytes: Uint8Array<ArrayBufferLike>) => number; end: () => void }, overflow: () => void): Writer {
  let pending: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  let ending = false;
  const flush = () => {
    if (pending.length > 0) pending = pending.subarray(socket.write(pending));
    if (pending.length === 0 && ending) socket.end();
  };
  return {
    write: (bytes) => { pending = concat(pending, bytes); if (pending.length > MAX_PENDING) overflow(); else flush(); },
    end: () => { ending = true; flush(); },
    drain: flush,
  };
}

type Client = { buffer: Uint8Array<ArrayBufferLike>; out: Writer; busy: boolean; daemon: { terminate: () => void } | null; closed: boolean; timer: ReturnType<typeof setTimeout> };

export function serve({ listen, upstream, hookDir, image, log = (line: string) => console.error(line) }: { listen: string; upstream: string; hookDir: string; image: string; log?: (line: string) => void }) {
  if (!ID.test(image.replace(/^sha256:/, ""))) throw new Error(`--image must be an image id, not ${image}`);
  const ids = new Set<string>();
  // a connection holds its slot until both its sides are closed: the job's and the daemon's
  let open = 0;
  let logged = 0;
  const note = (line: string) => { if (logged++ < MAX_LOG_LINES) log(line); };
  const finish = (state: Client) => {
    if (state.closed) return;
    state.closed = true;
    clearTimeout(state.timer);
    state.daemon?.terminate();
    open -= 1;
  };
  return Bun.listen<Client>({
    unix: listen,
    socket: {
      open(socket) {
        open += 1;
        socket.data = { buffer: new Uint8Array(0), out: writer(socket, () => socket.terminate()), busy: false, daemon: null, closed: false, timer: setTimeout(() => socket.terminate(), MAX_CONNECTION_MS) };
        if (open > MAX_CLIENTS) { socket.data.busy = true; socket.data.out.write(forbidden("too many connections")); socket.data.out.end(); }
      },
      drain(socket) { socket.data.out.drain(); },
      close(socket) { finish(socket.data); },
      async data(socket, chunk) {
        const state = socket.data;
        if (state.busy) return;
        state.buffer = concat(state.buffer, chunk);
        const request = parseRequest(state.buffer);
        if (request === null) return;
        state.busy = true;
        const refused = (why: string) => { note(`403 ${why}`); state.out.write(forbidden(why)); state.out.end(); };
        if ("why" in request) return refused(request.why);
        let body: unknown;
        if (request.body.length > 0) {
          try { body = JSON.parse(new TextDecoder().decode(request.body)); } catch { return refused("unreadable body"); }
        }
        const chosen = plan(request.method, request.target, body, ids, image, hookDir);
        if ("why" in chosen) return refused(`${request.method} ${request.target}: ${chosen.why}`);
        if (chosen.id === "created") {
          const unsafe = hookDirSafe(hookDir);
          if (unsafe) return refused(unsafe);
        }
        const { method, path, body: sent } = chosen.send;
        note(`pass ${method} ${path}`);
        const head = `${method} ${path} HTTP/1.1\r\nHost: docker\r\n${sent === undefined ? "" : `Content-Type: application/json\r\nContent-Length: ${encoder.encode(sent).length}\r\n`}Connection: close\r\n\r\n`;
        let response: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
        if (state.closed) return;
        let up: Awaited<ReturnType<typeof Bun.connect<undefined>>>;
        try {
          up = await Bun.connect<undefined>({
          unix: upstream,
          socket: {
            data(daemon, bytes) {
              if (chosen.id !== "created") { state.out.write(bytes); return; }
              response = concat(response, bytes);
              if (response.length > MAX_BODY) { daemon.terminate(); socket.terminate(); }
            },
            drain() { upWriter.drain(); },
            close() {
              if (chosen.id === "created") {
                const id = /"Id"\s*:\s*"([0-9a-f]{64})"/.exec(new TextDecoder().decode(response))?.[1];
                if (id) ids.add(id);
                state.out.write(response);
              }
              state.out.end();
            },
            error() { state.out.end(); },
          },
          });
        } catch (error) {
          note(`502 the daemon's socket: ${(error as Error).message}`);
          state.out.write(answer("502 Bad Gateway", "the Docker daemon cannot be reached"));
          state.out.end();
          return;
        }
        // the job went while the daemon's connection opened: it goes too
        if (state.closed) { up.terminate(); return; }
        state.daemon = up;
        const upWriter = writer(up, () => { up.terminate(); socket.terminate(); });
        upWriter.write(encoder.encode(head + (sent ?? "")));
      },
    },
  });
}

if (import.meta.main) {
  const arg = (name: string) => {
    const index = process.argv.indexOf(`--${name}`);
    const value = index > 0 ? process.argv[index + 1] : undefined;
    if (!value) throw new Error(`usage: hook-docker-proxy.ts --listen <socket> --upstream <docker socket> --hook-dir <dir> --image <image id> (no --${name})`);
    return value;
  };
  const listen = arg("listen");
  serve({ listen, upstream: arg("upstream"), hookDir: arg("hook-dir"), image: arg("image") });
  console.error(`hook docker proxy on ${listen}`);
}
