import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTAINER, IMAGE, containerBody, hookDirSafe, parseRequest, plan, serve } from "./self-hosted-runner/hook-docker-proxy.ts";

// ci.yml's Hook kill tests on a CI-only VM: the requests Docker CLI 29 makes for scripts/self-hosted-runner/hook-test-container.sh
// (recorded against a recording socket) must pass, as requests this proxy writes itself; anything else must not.
const HOOK = "/var/lib/ovis-hookjob";
const IMAGE_ID = `sha256:${"c".repeat(64)}`;
type Create = Record<string, unknown> & { Cmd: string[]; HostConfig: Record<string, unknown> };
const RECORDED: Create = { ...(JSON.parse(readFileSync(new URL("./fixtures/hook-docker-create.json", import.meta.url), "utf8")) as Create), Image: IMAGE };
const ID = "a".repeat(64);
const OTHER = "b".repeat(64);
const CREATE = `/v1.52/containers/create?name=${CONTAINER}`;
const planned = (method: string, target: string, body?: unknown) => plan(method, target, body, new Set([ID]), IMAGE_ID, HOOK);
const sent = (method: string, target: string, body?: unknown) => {
  const result = planned(method, target, body);
  if ("why" in result) throw new Error(`refused: ${result.why}`);
  return result.send;
};
const refused = (method: string, target: string, body?: unknown) => "why" in planned(method, target, body);
const FIXED = JSON.parse(containerBody(["-c", "echo hi"], IMAGE_ID, HOOK)) as { HostConfig: Record<string, unknown> };

describe("the hook docker proxy's requests", () => {
  it("sends the hook test's own calls, rewritten from their parts", () => {
    expect(sent("HEAD", "/_ping")).toEqual({ method: "HEAD", path: "/_ping" });
    expect(sent("GET", "/v1.52/version")).toEqual({ method: "GET", path: "/v1.52/version" });
    expect(sent("POST", `/v1.52/containers/${ID}/start`)).toEqual({ method: "POST", path: `/v1.52/containers/${ID}/start` });
    expect(sent("POST", `/v1.52/containers/${ID.slice(0, 12)}/wait?condition=removed`)).toEqual({ method: "POST", path: `/v1.52/containers/${ID}/wait?condition=removed` });
    expect(sent("GET", `/v1.52/containers/${ID}/json`).path).toBe(`/v1.52/containers/${ID}/json`);
    expect(sent("GET", `/v1.52/containers/${ID}/top`).path).toBe(`/v1.52/containers/${ID}/top`);
    expect(sent("GET", `/v1.52/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ name: { [`^/${CONTAINER}$`]: true } }))}`).path).toStartWith("/v1.52/containers/json?all=1&filters=");
    expect(sent("GET", `/v1.52/events?since=2026-12-10T00%3A00%3A00Z&filters=${encodeURIComponent(JSON.stringify({ container: { [ID.slice(0, 12)]: true }, event: { destroy: true } }))}`).path)
      .toBe(`/v1.52/events?since=2026-12-10T00%3A00%3A00Z&filters=${encodeURIComponent(JSON.stringify({ container: { [ID]: true }, event: { destroy: true } }))}`);
  });

  it("creates the one container from its own fixed config: the job's command is all it takes from the request", () => {
    const create = sent("POST", CREATE, RECORDED);
    expect(create.path).toBe(`/v1.52/containers/create?name=${CONTAINER}`);
    const body = JSON.parse(create.body!) as Record<string, unknown> & { HostConfig: Record<string, unknown> };
    expect(body).toEqual({ ...FIXED, Cmd: RECORDED.Cmd });
    expect(body.Image).toBe(IMAGE_ID);
    expect(body.HostConfig).toMatchObject({ NetworkMode: "none", CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Binds: [`${HOOK}/src:/src:ro`, `${HOOK}/out:/out`], ReadonlyRootfs: true, LogConfig: { Type: "none", Config: {} } });
    // whatever else the job puts in, in any letter case, never reaches the daemon
    const asked = { ...RECORDED, privileged: true, HostConfig: { ...RECORDED.HostConfig, Privileged: true, privileged: true, binds: ["/:/host"], networkmode: "host", CapAdd: ["SYS_ADMIN"] } };
    expect(JSON.parse(sent("POST", CREATE, asked).body!)).toEqual(body);
  });

  it("refuses a create that does not ask for the hook test's container", () => {
    const host = (changes: Record<string, unknown>) => ({ ...RECORDED, HostConfig: { ...RECORDED.HostConfig, ...changes } });
    for (const body of [
      { ...RECORDED, Image: "ubuntu:24.04" }, { ...RECORDED, User: "root" }, { ...RECORDED, Entrypoint: ["sh"] }, { ...RECORDED, Cmd: ["-c"] }, { ...RECORDED, Cmd: ["-x", "true"] },
      host({ Binds: ["/:/host", `${HOOK}/out:/out`] }), host({ Binds: [`${HOOK}/src:/src`, `${HOOK}/out:/out`] }), host({ Binds: [`${HOOK}/../../etc:/src:ro`, `${HOOK}/out:/out`] }),
      host({ NetworkMode: "host" }), { ...RECORDED, image: IMAGE }, null, [RECORDED],
      host({ Binds: [{ toString: null }, `${HOOK}/out:/out`] }), host({ Binds: [`${HOOK}/src:/src:ro`, `${HOOK}/out:/out`, `${HOOK}/out:/out`] }),
    ]) expect([body === null ? null : "body", refused("POST", CREATE, body)]).toEqual([body === null ? null : "body", true]);
    expect(refused("POST", "/v1.52/containers/create?name=other", RECORDED)).toBe(true);
    expect(refused("POST", `${CREATE}&name=x`, RECORDED)).toBe(true);
    expect(refused("POST", "/v1.52/containers/create", RECORDED)).toBe(true);
  });

  it("refuses every other call: builds, pulls, exec, attach, volumes, networks, other containers, odd paths and versions", () => {
    for (const [method, target] of [
      ["POST", "/v1.52/build?dockerfile=hook-test.Dockerfile&t=ovis-hook-test%3Aci&version=1"], ["POST", "/v1.52/images/create?fromImage=alpine"], ["POST", `/v1.52/containers/${ID}/exec`],
      ["POST", `/v1.52/containers/${ID}/attach?stream=1`], ["POST", "/v1.52/volumes/create"], ["POST", "/v1.52/networks/create"], ["GET", `/v1.52/containers/${OTHER}/json`],
      ["POST", `/v1.52/containers/${OTHER}/start`], ["POST", `/v1.52/containers/${OTHER}/wait`], ["GET", "/v1.52/containers/ovis-vm-job/json"], ["POST", "/v1.52/session"], ["DELETE", `/v1.52/containers/${ID}`],
      ["POST", `/v1.52/containers/${ID}/kill`], ["GET", "/v1.52/containers/json?all=1"], ["GET", "/v1.52/events"], ["PUT", `/v1.52/containers/${ID}/archive?path=/`],
      ["GET", `/v1.52/containers/${ID.slice(0, 6)}/json`], ["POST", `/v1.52/containers/${ID}/start?detachKeys=x`], ["POST", `/v1.52/containers/${ID}/wait?condition=x`],
      ["GET", `/v1.52/containers/${ID}/top?ps_args=-ef`], ["GET", "/v1.20/version"], ["GET", "/v1.99/version"], ["GET", "/v1.52/version?x=1"], ["GET", "/v1.52//version"],
      ["GET", "/v1.52/%2e%2e/version"], ["GET", `/v1.52/containers/${ID}/json/../exec`],
      ["GET", `/v1.52/events?filters=${encodeURIComponent(JSON.stringify({ container: { [OTHER]: true }, event: { destroy: true } }))}`],
      ["GET", `/v1.52/events?filters=${encodeURIComponent(JSON.stringify({ container: { [ID]: true } }))}`],
    ] as const) {
      expect([method, target, refused(method, target)]).toEqual([method, target, true]);
    }
  });
});

describe("the hook docker proxy's parser", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  it("reads one request with a Content-Length body, and waits for the rest of one", () => {
    expect(parseRequest(bytes("GET /v1.52/version HTTP/1.1\r\nHost: docker\r\n\r\n"))).toMatchObject({ method: "GET", target: "/v1.52/version" });
    const post = parseRequest(bytes("POST /x HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}"));
    expect(post && "body" in post ? new TextDecoder().decode(post.body) : null).toBe("{}");
    expect(parseRequest(bytes("POST /x HTTP/1.1\r\nContent-Length: 5\r\n\r\n{}"))).toBeNull();
    expect(parseRequest(bytes("GET /x HTTP/1.1\r\n"))).toBeNull();
  });
  it("refuses a chunked body, two lengths, a second request, a large head or body, and malformed lines", () => {
    for (const text of [
      "POST /x HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n", "POST /x HTTP/1.1\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
      "GET /a HTTP/1.1\r\n\r\nGET /b HTTP/1.1\r\n\r\n", "POST /x HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}GET /b HTTP/1.1\r\n\r\n", `GET /x HTTP/1.1\r\nX: ${"a".repeat(17000)}\r\n\r\n`,
      "POST /x HTTP/1.1\r\nContent-Length: 70000\r\n\r\n", "GET /x HTTP/1.0\r\n\r\n", "PUT /x HTTP/1.1\r\n\r\n", "GET x HTTP/1.1\r\n\r\n", "GET /x HTTP/1.1\r\nbad header\r\n\r\n",
      "POST /x HTTP/1.1\r\nContent-Length: -1\r\n\r\n", "POST /x HTTP/1.1\r\nContent-Length: 2 2\r\n\r\n{}",
    ]) expect([text.slice(0, 40), parseRequest(bytes(text))]).toEqual([text.slice(0, 40), expect.objectContaining({ why: expect.any(String) })]);
  });
});

describe("the job directory", () => {
  const made: string[] = [];
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  it("is refused unless only root writes it and its src and out are the runner user's real directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-dir-"));
    made.push(dir);
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "out"));
    // this test's user is not root: refused
    expect(hookDirSafe(dir)).not.toBeNull();
    const link = join(tmpdir(), `hook-link-${process.pid}`);
    symlinkSync(dir, link);
    made.push(link);
    expect(hookDirSafe(link)).toContain("not a directory only root writes");
    chmodSync(dir, 0o777);
    expect(hookDirSafe(dir)).not.toBeNull();
    expect(hookDirSafe(join(dir, "missing"))).toContain("missing");
  });
});

describe("the hook docker proxy's socket", () => {
  const made: string[] = [];
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("answers a refused call 403 without reaching the daemon, and sends an allowed one as it writes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-proxy-"));
    made.push(dir);
    const seen: string[] = [];
    const daemon = Bun.listen<{ text: string }>({
      unix: join(dir, "docker.sock"),
      socket: {
        open(socket) { socket.data = { text: "" }; },
        data(socket, chunk) {
          socket.data.text += new TextDecoder().decode(chunk);
          if (!socket.data.text.includes("\r\n\r\n")) return;
          seen.push(socket.data.text);
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK");
          socket.end();
        },
      },
    });
    const proxy = serve({ listen: join(dir, "proxy.sock"), upstream: join(dir, "docker.sock"), hookDir: HOOK, image: IMAGE_ID, log: () => {} });
    try {
      const ask = (method: string, path: string, headers: Record<string, string> = {}) => fetch(`http://docker${path}`, { method, headers, unix: join(dir, "proxy.sock") } as RequestInit);
      const refusedCall = await ask("POST", `/v1.52/containers/${OTHER}/exec`);
      expect(refusedCall.status).toBe(403);
      expect(((await refusedCall.json()) as { message: string }).message).toContain("is not allowed");
      const passed = await ask("GET", "/v1.52/version", { "X-Registry-Auth": "secret", Cookie: "c" });
      expect([passed.status, await passed.text()]).toEqual([200, "OK"]);
      // only the request this proxy wrote: its own line and headers, none of the job's
      expect(seen).toEqual(["GET /v1.52/version HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n"]);
    } finally {
      proxy.stop(true);
      daemon.stop(true);
    }
  });

  it("answers 502 when the daemon cannot be reached", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-proxy-"));
    made.push(dir);
    const proxy = serve({ listen: join(dir, "proxy.sock"), upstream: join(dir, "no-daemon.sock"), hookDir: HOOK, image: IMAGE_ID, log: () => {} });
    try {
      const response = await fetch("http://docker/v1.52/version", { unix: join(dir, "proxy.sock") } as RequestInit);
      expect(response.status).toBe(502);
      expect(((await response.json()) as { message: string }).message).toContain("cannot be reached");
    } finally {
      proxy.stop(true);
    }
  });
});
