/**
 * /api/devices* as handleDeviceRequest answers it, pinned gate by gate: who may pair, list, start or end a code,
 * revoke one device or all of them, and rename one. Each case runs over a real DeviceStore with one confirmed device;
 * only the store's answers a case needs are set by hand (its account, whether the caller approves pairings, the
 * remote-revoke verdict), and every store call the handler makes is recorded with its arguments, so a gate that
 * moves, swaps order or asks the store something else fails here.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceConnection } from "../../../../packages/protocol/access.ts";
import * as http from "../../platform/http.ts";
import type { Access } from "./access.ts";
import { DEVICE_COOKIE_CLEARED, deviceCookie } from "./auth.ts";
import { handleDeviceRequest } from "./device-requests.ts";
import { DeviceGoneError, DeviceStore, PairingRateLimitedError, streamCookie } from "./devices.ts";

const dir = mkdtempSync(join(tmpdir(), "ovis-device-requests-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const routes: string[] = [];
const routeSpy = spyOn(http, "setRequestRoute").mockImplementation((route: string) => { routes.push(route); });
afterAll(() => routeSpy.mockRestore());

const ROW = "<row>";
const ABSENT = "0000000000000000";
const STREAM = "0123456789abcdef0123456789abcdef";
const BASE = "http://127.0.0.1";
const PATCH_OK = { "content-type": "application/json", origin: BASE, "x-herdr-machine": "1" };

interface Knobs {
  /** a store with no device yet: its gate is open, so a pairing is a first one */
  fresh?: boolean;
  storeError?: string;
  account?: string | null;
  approver?: boolean;
  policy?: boolean;
  pcRevoke?: boolean;
  verdict?: "allowed" | "older" | "unorderable";
  member?: boolean;
  pair?: "ok" | "none";
  lanLimited?: boolean;
  start?: "ok" | "rate" | "gone";
}

interface Ask {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  lanHttps?: boolean;
  ownWindow?: boolean;
  relayKey?: string | null;
  connections?: boolean;
}

interface Answer {
  status: number;
  code: string | null;
  message?: string | null;
  body: unknown;
  cookies: string[];
  retry: string | null;
  cache: string | null;
  routes: string[];
  calls: string[];
  revoked: string[] | null;
  checked: number[];
}

const local: Access = { level: "full", via: "token", role: "drive" };
const open: Access = { level: "full", via: "open", role: "drive" };
const none: Access = { level: "none", reason: "pairing_required" };
const relayDriver = (): Access => ({ level: "full", via: "relay", role: "drive", device: { id: rowId, label: "Phone", role: "drive" } });
const OTHER = "1111111111111111";
const relayOther: Access = { level: "full", via: "relay", role: "drive", device: { id: OTHER, label: "Tablet", role: "drive" } };
const relayWatcher = (): Access => ({ level: "full", via: "relay", role: "watch", device: { id: rowId, label: "Phone", role: "watch" } });
let rowId = "";

async function ask(knobs: Knobs, access: Access | (() => Access), path: string, how: Ask = {}): Promise<Answer> {
  routes.splice(0);
  const store = new DeviceStore(mkdtempSync(join(dir, "store-")));
  rowId = "";
  if (!knobs.fresh) {
    const paired = store.pair(store.startPairing().code, "Phone", "drive");
    if (paired === null) throw new Error("could not pair the store's device");
    store.match(paired.token);
    rowId = paired.device.id;
  }
  const caller = typeof access === "function" ? access() : access;
  const name = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => item === rowId && rowId !== "" ? ROW : item);
  const calls: string[] = [];
  let depth = 0;
  const watch = (key: keyof DeviceStore & string, shown: (args: unknown[]) => unknown[], replace?: (...args: unknown[]) => unknown) => {
    const original = (store[key] as unknown as (...args: unknown[]) => unknown).bind(store);
    Object.defineProperty(store, key, {
      configurable: true,
      value: (...args: unknown[]) => {
        if (depth === 0) calls.push(`${key}(${name(shown(args)).slice(1, -1)})`);
        depth++;
        try { return (replace ?? original)(...args); } finally { depth--; }
      },
    });
  };
  const answer = (key: keyof DeviceStore & string, value: unknown) => Object.defineProperty(store, key, { configurable: true, value: () => value });
  if (knobs.storeError !== undefined) Object.defineProperty(store, "error", { configurable: true, value: knobs.storeError });
  if (knobs.account !== undefined) answer("account", knobs.account);
  if (knobs.policy !== undefined) answer("accountPolicyActive", knobs.policy);
  if (knobs.pcRevoke !== undefined) answer("canRevokeAsPc", knobs.pcRevoke);
  const all = (args: unknown[]) => args;
  watch("isAccountApproverSession", all, knobs.approver === undefined ? undefined : () => knobs.approver);
  watch("remoteRevoke", all, knobs.verdict === undefined ? undefined : () => knobs.verdict);
  watch("isMemberOf", all, knobs.member === undefined ? undefined : () => knobs.member);
  // `now` is the clock's: left out of what is pinned
  watch("pair", (args) => [args[0], args[1], args[2], args[4], args[5], args[6]], knobs.pair === undefined ? undefined
    : () => knobs.pair === "ok" ? { token: "tok", device: { id: "abcdefabcdefabcd", label: "New", role: "drive" } } : null);
  watch("match", all);
  watch("assertRelayPairing", (args) => args.slice(0, 1), knobs.lanLimited ? () => { throw new PairingRateLimitedError(42); } : undefined);
  watch("noteRelayFailure", (args) => args.slice(0, 1));
  watch("startPairing", (args) => args.slice(1), () => {
    if (knobs.start === "rate") throw new PairingRateLimitedError(7);
    if (knobs.start === "gone") throw new DeviceGoneError();
    return { code: "123456", expires_at: 1 };
  });
  watch("endPairing", all, () => true);
  watch("revokeAll", all);
  watch("revoke", all);
  watch("update", all);

  let revoked: string[] | null = null;
  const checked: number[] = [];
  const connections = how.connections ? {
    list: () => new Map([[rowId, { via: "relay" } as unknown as DeviceConnection]]),
    check: async (ms: number) => { checked.push(ms); },
  } : undefined;
  const request = new Request(`${BASE}${path.replace(":own", rowId)}`, {
    method: how.method ?? "GET",
    headers: how.headers ?? {},
    ...(how.body === undefined ? {} : { body: how.body }),
  });
  const response = await handleDeviceRequest(request, new URL(request.url).pathname, store, caller, how.relayKey ?? null,
    (ids) => { revoked = ids.map((id) => id === rowId ? ROW : id); }, how.lanHttps ?? false, connections, how.ownWindow ?? false);
  const text = await response.text();
  const parsed = (text === "" ? null : JSON.parse(text)) as Record<string, unknown> | null;
  const error = parsed?.["error"] as { code: string; message: string } | undefined;
  const shape = (value: Record<string, unknown> | null): unknown => {
    if (value === null) return null;
    if (Array.isArray(value["devices"])) {
      return {
        devices: (value["devices"] as Record<string, unknown>[]).map((row) => ({
          id: row["id"] === rowId ? ROW : row["id"],
          ...(row["remote_revoke"] === undefined ? {} : { remote_revoke: row["remote_revoke"] }),
          ...(row["connection"] === undefined ? {} : { connection: true }),
        })),
        ...(value["revoke_all"] === undefined ? {} : { revoke_all: value["revoke_all"] }),
      };
    }
    if (typeof value["id"] === "string" && typeof value["label"] === "string") return { id: value["id"] === rowId ? ROW : value["id"], label: value["label"] };
    return value;
  };
  return {
    status: response.status,
    code: error?.code ?? null,
    message: error?.message ?? null,
    body: error ? null : shape(parsed),
    cookies: response.headers.getSetCookie(),
    retry: response.headers.get("retry-after"),
    cache: response.headers.get("cache-control"),
    routes: [...routes],
    calls,
    revoked,
    checked,
  };
}

function expectAnswer(got: Answer, want: Partial<Answer> & { status: number }): void {
  const full: Answer = { code: null, body: null, cookies: [], retry: null, cache: null, routes: [], calls: [], revoked: null, checked: [], ...want };
  const seen = { ...got };
  if (want.message === undefined) { delete seen.message; delete full.message; }
  if (want.body === undefined && got.code === null) full.body = got.body;
  expect(seen).toEqual(full);
}

const json = (body: unknown): Record<string, string> => ({ "content-type": "application/json", ...(body === "accept" ? { accept: "application/json" } : {}) });
const manage = (more: Record<string, string> = {}): Record<string, string> => ({ origin: BASE, "x-herdr-machine": "1", ...more });

describe("a store that cannot be read", () => {
  test("tells a full caller why, and anyone else only to ask the owner, before any route is matched", async () => {
    expectAnswer(await ask({ storeError: "disk is gone" }, local, "/api/devices"), { status: 503, code: "device_store_unavailable", message: "disk is gone" });
    expectAnswer(await ask({ storeError: "disk is gone" }, none, "/api/devices/pair", { method: "POST", body: "{}" }), {
      status: 503, code: "device_store_unavailable", message: "Device pairing is unavailable; ask the owner to check Settings → Devices on the host.",
    });
  });
});

describe("POST /api/devices/pair", () => {
  const PAIR = "/api/devices/pair";
  const pairRoute = [PAIR];
  test("a relay caller pairs through the encrypted channel, never here", async () => {
    expectAnswer(await ask({ pair: "ok" }, relayDriver, PAIR, { method: "POST", body: `{"code":"123456"}`, headers: json(null) }),
      { status: 403, code: "device_key_required", routes: pairRoute });
  });
  test("refuses another method, a body that is not JSON or not an object, and a missing code", async () => {
    expectAnswer(await ask({}, none, PAIR), { status: 400, code: "method_not_allowed", routes: pairRoute });
    expectAnswer(await ask({}, none, PAIR, { method: "POST", body: "nope" }), { status: 400, code: "invalid_json", routes: pairRoute });
    expectAnswer(await ask({}, none, PAIR, { method: "POST", body: "[]" }), { status: 400, code: "invalid_body", routes: pairRoute });
    expectAnswer(await ask({}, none, PAIR, { method: "POST", body: "{}" }), { status: 400, code: "missing_code", routes: pairRoute });
  });
  test("the LAN HTTPS listener counts its wrong codes apart, and stops a caller over the limit before trying a code", async () => {
    expectAnswer(await ask({ pair: "ok", lanLimited: true }, none, PAIR, { method: "POST", body: `{"code":"123456","kind":"phone"}`, lanHttps: true }), {
      status: 429, code: "pairing_rate_limited", retry: "42", cache: "no-store", routes: pairRoute, calls: [`assertRelayPairing("lan")`],
    });
    expectAnswer(await ask({ pair: "none" }, none, PAIR, { method: "POST", body: `{"code":"123456","kind":"phone"}`, lanHttps: true }), {
      status: 401, code: "invalid_code", routes: pairRoute,
      calls: [`assertRelayPairing("lan")`, `pair("123456","Device","drive",[],true,"phone")`, `noteRelayFailure("lan")`],
    });
    expectAnswer(await ask({ pair: "none" }, none, PAIR, { method: "POST", body: `{"code":"123456","kind":"phone"}` }), {
      status: 401, code: "invalid_code", routes: pairRoute, calls: [`pair("123456","Device","drive",[],false,"phone")`],
    });
  });
  test("a browser gets its device cookie and no token; the pairing carries the browser's stream keys", async () => {
    const stream = streamCookie(STREAM, false).split(";")[0]!;
    expectAnswer(await ask({ pair: "ok" }, none, PAIR, { method: "POST", body: `{"code":"123456","label":"  My   phone ","kind":"phone"}`, headers: { cookie: stream } }), {
      status: 204, body: null, cookies: [deviceCookie("tok", false)], routes: pairRoute,
      calls: [`pair("123456","My phone","drive",["${STREAM}"],false,"phone")`],
    });
    expectAnswer(await ask({ pair: "ok" }, none, PAIR, { method: "POST", body: `{"code":"123456","kind":"phone"}`, headers: { "x-forwarded-proto": "https" } }), {
      status: 204, body: null, cookies: [deviceCookie("tok", true)], routes: pairRoute, calls: [`pair("123456","Device","drive",[],false,"phone")`],
    });
  });
  test("a script that asks for JSON gets the token; a first pairing is confirmed before the answer, a later one is not", async () => {
    expectAnswer(await ask({ fresh: true, pair: "ok" }, none, PAIR, { method: "POST", body: `{"code":"123456","kind":"computer"}`, headers: json("accept") }), {
      status: 200, body: { token: "tok" }, cache: "no-store", cookies: [deviceCookie("tok", false)], routes: pairRoute,
      calls: [`pair("123456","Device","drive",[],false,"computer")`, `match("tok")`],
    });
    expectAnswer(await ask({ pair: "ok" }, none, PAIR, { method: "POST", body: `{"code":"123456","kind":"computer"}`, headers: json("accept") }), {
      status: 200, body: { token: "tok" }, cache: "no-store", cookies: [deviceCookie("tok", false)], routes: pairRoute,
      calls: [`pair("123456","Device","drive",[],false,"computer")`],
    });
  });
  test("the kind: the body's own, else an iPad that says Macintosh, else the user agent's, else the label's", async () => {
    const mac = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)" };
    const kinds = [
      [{ ...mac }, `{"code":"123456","label":"My iPad"}`, `pair("123456","My iPad","drive",[],false,"phone")`],
      [{ ...mac }, `{"code":"123456","label":"Studio"}`, `pair("123456","Studio","drive",[],false,"computer")`],
      [{ ...mac }, `{"code":"123456","label":"My iPad","kind":"computer"}`, `pair("123456","My iPad","drive",[],false,"computer")`],
      [{ "user-agent": "curl/8.5" }, `{"code":"123456","label":"Pixel"}`, `pair("123456","Pixel","drive",[],false,"phone")`],
    ] as const;
    for (const [headers, body, call] of kinds) {
      expectAnswer(await ask({ pair: "ok" }, none, PAIR, { method: "POST", body, headers }), {
        status: 204, body: null, cookies: [deviceCookie("tok", false)], routes: pairRoute, calls: [call],
      });
    }
  });
});

describe("GET /api/devices", () => {
  const LIST = ["/api/devices"];
  test("lists the rows for any caller, and refuses another method", async () => {
    expectAnswer(await ask({}, local, "/api/devices"), { status: 200, body: { devices: [{ id: ROW }] }, cache: "no-store", routes: LIST });
    expectAnswer(await ask({}, local, "/api/devices", { method: "POST" }), { status: 400, code: "method_not_allowed", routes: LIST });
  });
  test("checks the connections only for a caller that may manage devices, and only when asked", async () => {
    expectAnswer(await ask({}, local, "/api/devices?check=1", { connections: true }),
      { status: 200, body: { devices: [{ id: ROW, connection: true }] }, cache: "no-store", routes: LIST, checked: [3000] });
    expectAnswer(await ask({}, local, "/api/devices", { connections: true }),
      { status: 200, body: { devices: [{ id: ROW, connection: true }] }, cache: "no-store", routes: LIST });
    expectAnswer(await ask({}, relayWatcher, "/api/devices?check=1", { connections: true }),
      { status: 200, body: { devices: [{ id: ROW }] }, cache: "no-store", routes: LIST });
  });
  test("a caller without the PC's Revoke authority gets its verdict per row and Revoke all as local only", async () => {
    const restricted = { policy: true, pcRevoke: false, verdict: "older" } as const;
    expectAnswer(await ask(restricted, relayOther, "/api/devices"), {
      status: 200, body: { devices: [{ id: ROW, remote_revoke: "older" }], revoke_all: "local_only" }, cache: "no-store", routes: LIST,
      calls: [`remoteRevoke("${OTHER}","${ROW}")`],
    });
    expectAnswer(await ask(restricted, relayWatcher, "/api/devices"), {
      status: 200, body: { devices: [{ id: ROW, remote_revoke: "read_only" }], revoke_all: "local_only" }, cache: "no-store", routes: LIST,
    });
    expectAnswer(await ask(restricted, local, "/api/devices", { ownWindow: true }),
      { status: 200, body: { devices: [{ id: ROW }] }, cache: "no-store", routes: LIST });
    expectAnswer(await ask(restricted, relayDriver, "/api/devices", { ownWindow: true }), {
      status: 200, body: { devices: [{ id: ROW, remote_revoke: "older" }], revoke_all: "local_only" }, cache: "no-store", routes: LIST,
      calls: [`remoteRevoke("${ROW}","${ROW}")`],
    });
    expectAnswer(await ask({ ...restricted, pcRevoke: true }, relayDriver, "/api/devices"),
      { status: 200, body: { devices: [{ id: ROW }] }, cache: "no-store", routes: LIST });
    expectAnswer(await ask({ ...restricted, policy: false }, relayDriver, "/api/devices"),
      { status: 200, body: { devices: [{ id: ROW }] }, cache: "no-store", routes: LIST });
  });
});

describe("the mutation guard", () => {
  test("a change needs this app's origin and its machine header, before anything else is looked at", async () => {
    const start = "/api/devices/pair/start";
    expectAnswer(await ask({}, local, start, { method: "POST" }), { status: 403, code: "invalid_origin" });
    expectAnswer(await ask({}, local, start, { method: "POST", headers: { origin: BASE } }), { status: 403, code: "invalid_origin" });
    expectAnswer(await ask({}, local, start, { method: "POST", headers: { origin: "http://evil.example", "x-herdr-machine": "1" } }), { status: 403, code: "invalid_origin" });
    expectAnswer(await ask({}, relayWatcher, start, { method: "POST" }), { status: 403, code: "invalid_origin" });
    expectAnswer(await ask({}, local, `/api/devices/${ABSENT}`, { method: "DELETE", headers: { origin: "http://evil.example", "x-herdr-machine": "1" } }), { status: 403, code: "invalid_origin" });
  });
  test("a device that only watches changes nothing", async () => {
    for (const path of ["/api/devices/pair/start", "/api/devices/pair/cancel", "/api/devices/revoke-all", `/api/devices/${ABSENT}`]) {
      expectAnswer(await ask({}, relayWatcher, path, { method: "POST", headers: manage() }), { status: 403, code: "read_only" });
    }
  });
});

describe("POST /api/devices/pair/start", () => {
  const START = "/api/devices/pair/start";
  const route = [START];
  test("refuses another method", async () => {
    expectAnswer(await ask({}, local, START, { headers: manage() }), { status: 400, code: "method_not_allowed", routes: route });
  });
  test("through the relay to a PC in an account, only a device that may approve a pairing starts one", async () => {
    expectAnswer(await ask({ account: "acct", approver: false }, relayDriver, START, { method: "POST", headers: manage(), relayKey: "rk" }), {
      status: 403, code: "account_required", routes: route, calls: [`isAccountApproverSession("${ROW}","rk")`],
    });
    expectAnswer(await ask({ account: "acct" }, { level: "full", via: "relay", role: "drive" }, START, { method: "POST", headers: manage(), relayKey: "rk" }), {
      status: 403, code: "account_required", routes: route,
    });
    expectAnswer(await ask({ account: "acct", approver: true }, relayDriver, START, { method: "POST", headers: manage() }), {
      status: 200, body: { code: "123456", expires_at: 1 }, cache: "no-store", routes: route,
      calls: [`isAccountApproverSession("${ROW}","")`, `startPairing({"remote":true,"startedBy":"${ROW}","memberRequired":true,"ownPc":false,"by":"${ROW}"})`],
    });
  });
  test("records who started it: a relay device, this PC, or an open caller", async () => {
    expectAnswer(await ask({ account: null }, relayDriver, START, { method: "POST", headers: manage() }), {
      status: 200, body: { code: "123456", expires_at: 1 }, cache: "no-store", routes: route,
      calls: [`startPairing({"remote":true,"startedBy":"${ROW}","memberRequired":false,"ownPc":false,"by":"${ROW}"})`],
    });
    expectAnswer(await ask({ account: "acct" }, local, START, { method: "POST", headers: manage(), ownWindow: true }), {
      status: 200, body: { code: "123456", expires_at: 1 }, cache: "no-store", routes: route,
      calls: [`startPairing({"remote":false,"startedBy":null,"memberRequired":false,"ownPc":true,"by":null})`],
    });
    expectAnswer(await ask({}, open, START, { method: "POST", headers: manage() }), {
      status: 200, body: { code: "123456", expires_at: 1 }, cache: "no-store", routes: route,
      calls: [`startPairing({"remote":false,"startedBy":null,"memberRequired":false,"ownPc":false,"by":null,"open":true})`],
    });
  });
  test("a caller over the code limit waits; a device revoked on the way gets no code", async () => {
    expectAnswer(await ask({ start: "rate" }, local, START, { method: "POST", headers: manage() }), {
      status: 429, code: "pairing_rate_limited", retry: "7", cache: "no-store", routes: route,
      calls: [`startPairing({"remote":false,"startedBy":null,"memberRequired":false,"ownPc":false,"by":null})`],
    });
    expectAnswer(await ask({ start: "gone" }, relayDriver, START, { method: "POST", headers: manage() }), {
      status: 401, code: "unauthorized", cache: "no-store", routes: route,
      calls: [`startPairing({"remote":true,"startedBy":"${ROW}","memberRequired":false,"ownPc":false,"by":"${ROW}"})`],
    });
  });
});

describe("POST /api/devices/pair/cancel", () => {
  const CANCEL = "/api/devices/pair/cancel";
  const route = [CANCEL];
  const ended = (match: string) => ({ status: 200, body: { ok: true, cancelled: true }, cache: "no-store", routes: route, calls: [`endPairing(${match})`] });
  test("refuses another method, and through the relay to a PC in an account a device that may not start one", async () => {
    expectAnswer(await ask({}, local, CANCEL, { headers: manage() }), { status: 400, code: "method_not_allowed", routes: route });
    expectAnswer(await ask({ account: "acct", approver: false }, relayDriver, CANCEL, { method: "POST", headers: manage(), relayKey: "rk" }), {
      status: 403, code: "account_required", routes: route, calls: [`isAccountApproverSession("${ROW}","rk")`],
    });
  });
  test("ends the pairing named by its code or id, or the one there is", async () => {
    expectAnswer(await ask({}, local, CANCEL, { method: "POST", headers: manage() }), ended("null"));
    expectAnswer(await ask({}, local, CANCEL, { method: "POST", headers: manage(), body: `{"code":"123456"}` }), ended(`{"code":"123456"}`));
    expectAnswer(await ask({}, local, CANCEL, { method: "POST", headers: manage(), body: `{"id":"${STREAM}"}` }), ended(`{"id":"${STREAM}"}`));
    expectAnswer(await ask({ account: "acct", approver: true }, relayDriver, CANCEL, { method: "POST", headers: manage(), body: `{"code":"123456"}` }), {
      ...ended(`{"code":"123456"}`), calls: [`isAccountApproverSession("${ROW}","")`, `endPairing({"code":"123456"})`],
    });
  });
  test("refuses a body that is not JSON, not an object, or names a malformed code or id", async () => {
    for (const [body, code] of [["nope", "invalid_json"], ["[]", "invalid_body"], [`{"code":"12345"}`, "invalid_body"], [`{"code":123456}`, "invalid_body"], [`{"id":"xyz"}`, "invalid_body"]] as const) {
      expectAnswer(await ask({}, local, CANCEL, { method: "POST", headers: manage(), body }), { status: 400, code, routes: route });
    }
  });
});

describe("POST /api/devices/revoke-all", () => {
  const ALL = "/api/devices/revoke-all";
  const route = [ALL];
  test("refuses another method, and a caller without the PC's Revoke authority", async () => {
    expectAnswer(await ask({}, local, ALL, { headers: manage() }), { status: 400, code: "method_not_allowed", routes: route });
    expectAnswer(await ask({ policy: true, pcRevoke: false }, relayDriver, ALL, { method: "POST", headers: manage() }), { status: 403, code: "local_required", routes: route });
  });
  test("revokes every device, tells the cleanup their ids and clears the caller's own cookie", async () => {
    expectAnswer(await ask({}, local, ALL, { method: "POST", headers: manage() }), {
      status: 200, body: { revoked: 1 }, cache: "no-store", cookies: [DEVICE_COOKIE_CLEARED], routes: route, calls: ["revokeAll()"], revoked: [ROW],
    });
    expectAnswer(await ask({ policy: true, pcRevoke: true }, relayDriver, ALL, { method: "POST", headers: manage() }), {
      status: 200, body: { revoked: 1 }, cache: "no-store", cookies: [DEVICE_COOKIE_CLEARED], routes: route, calls: ["revokeAll()"], revoked: [ROW],
    });
  });
});

describe("/api/devices/:device_id", () => {
  const route = ["/api/devices/:device_id"];
  const restricted = { policy: true, pcRevoke: false } as const;
  test("names no device but a 16-hex id", async () => {
    expectAnswer(await ask({}, local, "/api/devices/xyz", { method: "DELETE", headers: manage() }), { status: 400, code: "invalid_device", routes: route });
  });
  test("DELETE without the PC's Revoke authority follows the row's verdict", async () => {
    const del = { method: "DELETE", headers: manage() };
    expectAnswer(await askOwn({ ...restricted, verdict: "older" }, relayOther, "DELETE"), {
      status: 403, code: "older_device", routes: route, calls: [`remoteRevoke("${OTHER}","${ROW}")`],
    });
    expectAnswer(await askOwn({ ...restricted, verdict: "unorderable" }, relayDriver, "DELETE"), {
      status: 403, code: "local_required", routes: route, calls: [`remoteRevoke("${ROW}","${ROW}")`],
    });
    expectAnswer(await askOwn({ ...restricted, verdict: "allowed" }, relayOther, "DELETE"), {
      status: 204, body: null, routes: route, revoked: [ROW],
      calls: [`remoteRevoke("${OTHER}","${ROW}")`, `revoke("${ROW}",{"device_id":"${OTHER}","label":"Tablet"})`],
    });
    expectAnswer(await askOwn({ ...restricted, verdict: "allowed" }, relayDriver, "DELETE"), {
      status: 204, body: null, routes: route, revoked: [ROW],
      calls: [`remoteRevoke("${ROW}","${ROW}")`, `revoke("${ROW}",{"device_id":"${ROW}","label":"Phone"})`],
    });
    expectAnswer(await ask({ ...restricted, verdict: "older" }, relayDriver, `/api/devices/${ABSENT}`, del), {
      status: 404, code: "not_found", routes: route, calls: [`revoke("${ABSENT}",{"device_id":"${ROW}","label":"Phone"})`],
    });
  });
  test("DELETE unless a member: a device that joined the account by now stays", async () => {
    expectAnswer(await askOwn({ member: true }, local, "DELETE", { "x-ovis-unless-account": "acct" }), {
      status: 409, code: "account_member", routes: route, calls: [`isMemberOf("${ROW}","acct")`],
    });
    expectAnswer(await askOwn({}, local, "DELETE", { "x-ovis-unless-account": "acct" }), {
      status: 204, body: null, routes: route, revoked: [ROW], calls: [`isMemberOf("${ROW}","acct")`, `revoke("${ROW}","pc")`],
    });
    expectAnswer(await askOwn({}, local, "DELETE"), { status: 204, body: null, routes: route, revoked: [ROW], calls: [`revoke("${ROW}","pc")`] });
  });
  test("PATCH renames the row; anything else is refused", async () => {
    expectAnswer(await askOwn({}, local, "PATCH", {}, `{"label":"Desk"}`), {
      status: 200, body: { id: ROW, label: "Desk" }, routes: route, calls: [`update("${ROW}",{"label":"Desk"})`],
    });
    expectAnswer(await askOwn({}, local, "PATCH", {}, "{}"), {
      status: 200, body: { id: ROW, label: "Device" }, routes: route, calls: [`update("${ROW}",{"label":"Device"})`],
    });
    expectAnswer(await askOwn({}, local, "PATCH", {}, "nope"), { status: 400, code: "invalid_json", routes: route });
    expectAnswer(await ask({}, local, `/api/devices/${ABSENT}`, { method: "PATCH", headers: PATCH_OK, body: `{"label":"Desk"}` }), {
      status: 404, code: "not_found", routes: route, calls: [`update("${ABSENT}",{"label":"Desk"})`],
    });
    expectAnswer(await askOwn({}, local, "PUT"), { status: 400, code: "method_not_allowed", message: "use PATCH or DELETE", routes: route });
  });
});

async function askOwn(knobs: Knobs, access: Access | (() => Access), method: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return ask(knobs, access, "/api/devices/:own", { method, headers: manage(headers), ...(body === undefined ? {} : { body }) });
}
