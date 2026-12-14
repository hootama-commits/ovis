import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINDOW_SECRET_HEADER, type Machine, type MachineEvent } from "../../../../packages/protocol/machines.ts";
import type { ServerMessage } from "../../../../packages/protocol/protocol.ts";
import { MUX_SETUP_MS } from "../../../../packages/mux/relay-mux-engine.ts";
import { OUTPUT_LOW_BYTES } from "../../terminal/output-window.ts";
import { exportAccountKey } from "../../../../packages/crypto/account-records.ts";
import { openRelayChannel, WINDOW_SIGN_MS } from "../../../../packages/mux/relay-channel.ts";
import * as channels from "../../../../packages/mux/relay-channel.ts";
import { MuxProtocolError } from "../../../../packages/mux/relay-mux.ts";
import { RelayPcKey } from "./relay-pc.ts";
import { privateStateFs } from "../../platform/private-state.ts";
import { sign, type RelayDevice } from "../../../../packages/mux/relay-device.ts";
import { createListedPc } from "../../account/listed-pc.test-helpers.ts";
import { SIGN_IN_WAIT_MS } from "../../account/mailbox.ts";
import { ask } from "../../account/pairing.test-helpers.ts";
import { sessionSnapshot, workspaceClose, workspaceCreate } from "../../herdr/client.ts";
import { DirectCarrier } from "../../relay/direct.ts";
import { loadRelayIdentity } from "../../relay/identity.ts";
import { relayClock } from "../../relay/clock.ts";
import { bounded, deferred, relayConnection, relayDevice, relayFixture, TestClock } from "../../relay/test-helpers.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** The account helper builds the PC with relayAccountFixture and lists a separate sign-in key. */
async function listedTarget() {
  const clock = new TestClock();
  const epoch = Date.now();
  const time = spyOn(Date, "now").mockImplementation(() => epoch + clock.now());
  cleanup.push(() => time.mockRestore());
  const { fixture, device, member, serverId, service } = await createListedPc(close => cleanup.push(close), clock);
  const identity = loadRelayIdentity(fixture.stateDir);
  const direct = new DirectCarrier({
    identity, services: fixture.app.context.services, port: fixture.app.port,
    addresses: () => ["127.0.0.1"], preferredPort: 0, peerAllowed: () => true,
  });
  await direct.start();
  cleanup.push(() => direct.stop());
  const offer = { v: 1 as const, server_id: identity.server_id, server_public_key: identity.public_key, relay: "wss://relay.example.test" };
  const signingDevice: RelayDevice = { ...offer, device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey, label: "Laptop" };
  return { offer, signingDevice, device, member, serverId, service, fixture, clock, direct, dial: () => new WebSocket(`ws://127.0.0.1:${direct.port}/v1/ws?v=1`) };
}

test("relay AUTH delegated to the window admits a listed account key as a driving device", async () => {
  const target = await listedTarget();
  // The channel has no usable private key or paired id. The window is the only signer.
  let saved: RelayDevice = { ...target.signingDevice, device_id: null, private_key: target.device.keys.publicKey };
  const channel = await bounded(openRelayChannel(target.offer, {
    accountOpensAll: true, socket: target.dial,
    store: {
      get: async () => saved, update: async (_id, change) => (saved = change(saved)),
      list: async () => [saved], remove: async () => {},
    },
    signAuth: (nonce: Uint8Array, serverId: string) => sign(target.signingDevice, nonce, serverId),
  }));
  cleanup.push(() => channel.close());
  expect([channel.role, channel.device.device_id]).toEqual(["drive", target.device.id]);
});

const routes = "/api/machines/relay/account";
const SECRET = "window-secret-of-this-launch";
type SignLine = { ready: true; retained?: string[] } | { id: string; server_id: string; nonce: string };

/** `editHello`: the way to the PC changes the window's hello by one space (DESIGN 2.3, 4012); `best`: this server's kept best suite for the PC */
async function sourceWindow(saved?: { id: string; openChannel?: typeof openRelayChannel; admitted?: true }, { editHello = false, best }: { editHello?: boolean; best?: number } = {}) {
  const target = await listedTarget();
  const closed = deferred<void>();
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-window-source-"));
  if (best !== undefined) writeFileSync(join(stateDir, "relay-pc-suites.json"), JSON.stringify({ [target.offer.server_id]: { key: target.offer.server_public_key, suite: { best } } }));
  let relaySockets = 0;
  const dialed = deferred<void>();
  if (saved) {
    const key = await RelayPcKey.create(join(stateDir, "relay-pcs", `${saved.id}.json`), target.offer, () => true);
    const [device] = await key.list();
    const device_id = "1234567890abcdef";
    if (saved.admitted) target.fixture.app.context.services.devices.pairRelayApproved("Saved", device!.public_spki, { path: "code", id: device_id });
    await key.update(target.serverId, () => ({ ...device!, device_id }));
    writeFileSync(join(stateDir, "relay-pcs.json"), JSON.stringify([{ id: saved.id, enabled: true, name: "Saved", kind: "relay", relay: target.offer }]));
    const savedOpen = saved.openChannel;
    if (savedOpen) {
      const original = channels.openRelayChannel;
      const channel = spyOn(channels, "openRelayChannel").mockImplementation((offer, options) =>
        options.store instanceof RelayPcKey ? savedOpen(offer, options) : original(offer, options));
      cleanup.push(() => channel.mockRestore());
    }
  }
  const source = relayFixture(false, {
    stateDir, machines: true, accountService: { url: "off" }, windowSecret: SECRET,
    relayPcSocket: () => {
      relaySockets++;
      dialed.resolve();
      const socket = target.dial();
      socket.addEventListener("close", () => closed.resolve());
      if (editHello) {
        const send = socket.send.bind(socket);
        let edited = false;
        socket.send = (data) => {
          if (!edited && typeof data === "string" && data.startsWith("{") && !data.includes('"ping"')) { edited = true; return send(`{ ${data.slice(1)}`); }
          return send(data);
        };
      }
      return socket;
    },
  });
  cleanup.push(() => source.close());
  const base = `http://127.0.0.1:${source.app.port}`;
  /** the desktop window by default; `own: false` is another program on this PC, on the same loopback address */
  const request = (path: string, method = "GET", body?: unknown, own = true) => fetch(`${base}${path}`, {
    method, headers: { origin: base, "content-type": "application/json", "x-herdr-machine": "1", "x-herdr-update": "1", ...(own ? { [WINDOW_SECRET_HEADER]: SECRET } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const openBody = { pc: { ...target.offer, name: "Account desk" }, public_key: target.device.publicKey };
  const open = (body: unknown = openBody) => request(`${routes}/open`, "POST", body);
  /** the window's sign stream, for its current sign-in key */
  const signs = async (publicKey: string = target.device.publicKey, retained: string[] = []) => {
    const response = await request(`${routes}/signs?public_key=${publicKey}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    if (!response.body) throw new Error("No sign stream");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    cleanup.push(() => reader.cancel());
    let buffer = "";
    const next = async (): Promise<SignLine> => {
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end !== -1) {
          const line: SignLine = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          return line;
        }
        const chunk = await bounded(reader.read());
        if (chunk.done) throw new Error("Sign stream ended");
        buffer += chunk.value;
      }
    };
    expect(await next()).toEqual(retained.length ? { ready: true, retained } : { ready: true });
    return { next, reader };
  };
  const challenge = async (stream: { next(): Promise<SignLine> }) => {
    const line = await stream.next();
    if (!("id" in line)) throw new Error("Expected a sign challenge");
    return line;
  };
  const answer = async (line: { id: string; server_id: string; nonce: string }, device: RelayDevice = target.signingDevice) =>
    request(`${routes}/sign`, "POST", { id: line.id, signature: await sign(device, Buffer.from(line.nonce, "base64url"), line.server_id) });
  /** opens the PC as the window does: holds the signs stream, asks, and signs the challenge */
  const opened = async () => {
    const stream = await signs();
    const response = open();
    expect((await answer(await challenge(stream))).status).toBe(204);
    const answered = await bounded(response);
    expect(answered.status).toBe(200);
    const { machine }: { machine: Machine } = await answered.json();
    return { stream, machine };
  };
  const roster = async (own = true) => (await (await request("/api/machines", "GET", undefined, own)).json() as { machines: Machine[] }).machines.map(row => row.id);
  return { target, source, base, stateDir, request, openBody, open, signs, challenge, answer, opened, roster, closed, relaySockets: () => relaySockets, dialed: dialed.promise };
}

async function savedRow(source: ReturnType<typeof relayFixture>, id: string, matches: (row: Machine) => boolean) {
  const found = deferred<Machine>();
  const stop = source.app.context.services.core.machines!.subscribe(event => {
    if (event.type !== "machines") return;
    const row = event.machines.find(row => row.id === id && matches(row));
    if (row) found.resolve(row);
  });
  try { return await bounded(found.promise); }
  finally { stop(); }
}

const attemptEnded = (row: Machine) => row.state === "error" || row.retry_in_ms !== undefined;

/**
 * A busy PC: its own session's row alone is more than a socket may queue (OUTPUT_LOW_BYTES), as on a PC with some 70
 * panes open, whatever the test herdr holds on this machine
 */
function busyLocalSession(source: ReturnType<typeof relayFixture>) {
  const manager = source.app.context.services.core.machines!;
  const list = manager.list.bind(manager);
  const panes = Array.from({ length: Math.ceil(OUTPUT_LOW_BYTES / 100) }, (_, n) => ({
    pane_id: `w9:p${n}`, terminal_id: `term_busy_${n}`, workspace_id: "w9", tab_id: "w9:t1", focused: false, revision: 0, agent_status: "unknown" as const, cwd: "/busy",
  }));
  const busy = spyOn(manager, "list").mockImplementation(() => list().map(row => row.id !== "local" ? row : {
    ...row, snapshot: { version: "test", protocol: 22, workspaces: [], tabs: [], layouts: [], agents: [], ...row.snapshot, panes: [...row.snapshot?.panes ?? [], ...panes] },
  }));
  cleanup.push(() => busy.mockRestore());
  expect(JSON.stringify(manager.list()).length).toBeGreaterThan(OUTPUT_LOW_BYTES);
}

/**
 * The desktop window's own socket, subscribed as the window subscribes (apps/web/src/lib/ws.ts): told the roster's
 * revision, it reads the roster itself, so a roster of any size reaches it. `after` waits for the first notice past a
 * revision, or gives null once the server ended the subscription (a queue past the socket's budget): the window then
 * reads the roster again (apps/web/src/lib/machineEventStream.ts). `latest` is the last revision told so far; `fence`
 * pings the socket and waits for its pong, so everything the server sent it before has arrived.
 */
async function ownWindowNotices(source: ReturnType<typeof relayFixture>, base: string) {
  const own = new WebSocket(`ws://127.0.0.1:${source.app.port}/ws`, { headers: { origin: base, [WINDOW_SECRET_HEADER]: SECRET } } as unknown as string[]);
  cleanup.push(() => own.close());
  let revision = 0, ended = false, pinged = 0, ponged = 0;
  let wake = deferred<void>();
  own.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as ServerMessage;
    if (message.type === "machines-changed") revision = message.revision;
    else if (message.type === "machine-events-ended") ended = true;
    else if (message.type === "pong") ponged = message.id;
    else return;
    wake.resolve();
  });
  await bounded(new Promise(resolve => own.addEventListener("open", resolve, { once: true })));
  own.send(JSON.stringify({ type: "machine-events", enabled: true, compact_agents: true, notify: true }));
  return {
    latest: () => revision,
    fence: async (): Promise<void> => {
      const id = ++pinged;
      own.send(JSON.stringify({ type: "ping", id }));
      while (ponged < id) { wake = deferred<void>(); await bounded(wake.promise); }
    },
    after: async (after = 0): Promise<number | null> => {
      for (;;) {
        if (revision > after) return revision;
        if (ended) return null;
        wake = deferred<void>();
        await bounded(wake.promise);
      }
    },
  };
}

/** the ids of a full roster frame (a subscription that asked for no notice), or null for any other message */
const rosterIds = (message: ServerMessage): string[] | null => message.type === "machine-event" && (message.event as MachineEvent).type === "machines"
  ? (message.event as Extract<MachineEvent, { type: "machines" }>).machines.map(row => row.id) : null;

test("the desktop reads the target's links through its window tunnel, not the source's roster", async () => {
  const { opened, request, target } = await sourceWindow();
  const { machine } = await opened();
  const path = `/api/machines/${machine.id}/pc-links`;
  expect((await request(path, "GET", undefined, false)).status).toBe(403);
  const response = await request(path);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ v: 1, browsers: [expect.objectContaining({ id: target.member.id })] });
});

test.each(["auth_failed", "auth_revoked", "held", "not_listed", "admission", "both keys refused", "timeout"] as const)(
  "desktop pairing fallback: saved pairing outcome %s controls retry and window key access", async (code) => {
    const id = crypto.randomUUID();
    const { source, target, request, signs, open, openBody, challenge, answer, roster } = await sourceWindow({
      id, ...(code === "auth_failed" || code === "both keys refused" ? {} : { openChannel: async () => { throw new MuxProtocolError(code, code); } }),
    });
    const saved = await savedRow(source, id, attemptEnded);
    if (code === "timeout") {
      expect(saved.state).toBe("reconnecting");
      expect(saved.pairing_refused).toBeUndefined();
      expect((await open({ ...openBody, refused_pairing: id })).status).toBe(409);
      return;
    }
    const retry = code === "held" || code === "not_listed" || code === "admission";
    expect(saved).toMatchObject({ state: retry ? "reconnecting" : "error", pairing_refused: true });
    expect(saved.retry_in_ms !== undefined).toBe(retry);
    expect((await open()).status).toBe(409); // old window
    if (code === "both keys refused") {
      target.service.removeDevice("acct_1", target.device.publicKey);
      expect(await target.fixture.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    }
    // the window key's refused sign-in waits on the target's clock for a fresh account read (mailbox.ts): run that wait out once it began
    const waiting = deferred<void>();
    if (code === "both keys refused") {
      const mailbox = target.fixture.app.context.services.accountMailbox;
      const pullForRefusedSignIn = mailbox.pullForRefusedSignIn.bind(mailbox);
      const refusedWait = spyOn(mailbox, "pullForRefusedSignIn").mockImplementation((deviceId, waitMs) => {
        const pulled = pullForRefusedSignIn(deviceId, waitMs);
        if (deviceId === target.device.id) waiting.resolve();
        return pulled;
      });
      cleanup.push(() => refusedWait.mockRestore());
    }
    const stream = await signs();
    const opening = open({ ...openBody, refused_pairing: id });
    expect((await answer(await challenge(stream))).status).toBe(204);
    if (code === "both keys refused") {
      await bounded(waiting.promise);
      target.clock.advance(SIGN_IN_WAIT_MS);
    }
    const response = await bounded(opening);
    if (code === "both keys refused") {
      expect(response.ok).toBe(false);
      const rows = (await (await request("/api/machines")).json()).machines as Machine[];
      expect(rows.filter(pc => pc.relay?.server_id === target.serverId)).toMatchObject([{ id, state: "error", error: saved.error }]);
      return;
    }
    expect(response.status).toBe(200);
    const { machine } = await response.json() as { machine: Machine };
    expect(machine).toMatchObject({ own_window_drives: true, state: "connected" });
    expect(await roster()).toContain(machine.id);
    expect(await roster()).not.toContain(id);
    expect(await roster(false)).toContain(id);
    expect(await roster(false)).not.toContain(machine.id);
    await request(`${routes}/close`, "POST", { server_id: openBody.pc.server_id });
    expect((await (await request("/api/machines")).json()).machines).toContainEqual(expect.objectContaining({ id, error: saved.error }));
  },
);

test("a saved pairing's refusal ends when a later try fails for good for another reason", async () => {
  const id = crypto.randomUUID();
  let attempt = 0;
  const { source } = await sourceWindow({
    id, openChannel: async () => {
      throw ++attempt === 1 ? new MuxProtocolError("held", "held") : new MuxProtocolError("unsupported_version", "unsupported_version");
    },
  });
  expect(await savedRow(source, id, attemptEnded)).toMatchObject({ state: "reconnecting", pairing_refused: true });
  const ended = await savedRow(source, id, row => row.state === "error");
  expect(ended.error).toBe("That PC runs a version of Ovis this app cannot talk to. Update both PCs.");
  expect(ended.pairing_refused).toBeUndefined();
});

test("desktop pairing fallback: a failed retry keeps the window PC until the saved pairing reconnects", async () => {
  const id = crypto.randomUUID();
  const original = channels.openRelayChannel;
  const lost = deferred<(error: Error) => void>();
  const retryStarted = deferred<void>(), failRetry = deferred<void>();
  let attempt = 0;
  const { source, signs, challenge, answer, open, openBody, roster } = await sourceWindow({
    id, admitted: true, openChannel: async (offer, options) => {
      if (++attempt === 1 && options.onClose) lost.resolve(options.onClose);
      if (attempt === 2) {
        retryStarted.resolve();
        await bounded(failRetry.promise);
        throw new MuxProtocolError("timeout", "timeout");
      }
      return original(offer, options);
    },
  });
  await savedRow(source, id, row => row.state === "connected");
  (await bounded(lost.promise))(new MuxProtocolError("held", "held"));
  const refused = await savedRow(source, id, attemptEnded);
  expect(refused).toMatchObject({ state: "reconnecting", pairing_refused: true });
  const stream = await signs();
  const opening = open({ ...openBody, refused_pairing: id });
  expect((await answer(await challenge(stream))).status).toBe(204);
  const response = await bounded(opening);
  expect(response.status).toBe(200);
  const { machine }: { machine: Machine } = await response.json();
  expect(machine.state).toBe("connected");
  expect(machine.pairing_refused).toBeUndefined();

  await bounded(retryStarted.promise);
  const failed = savedRow(source, id, attemptEnded);
  failRetry.resolve();
  expect(await failed).toMatchObject({ state: "reconnecting", pairing_refused: true });
  expect(await roster()).toContain(machine.id);
  expect(await roster()).not.toContain(id);

  expect((await savedRow(source, id, row => row.state === "connected")).pairing_refused).toBeUndefined();
  const rows = await roster();
  expect(rows).toContain(id);
  expect(rows).not.toContain(machine.id);
});

test("desktop pairing fallback: the saved pairing opens without a window, a sign stream or an account read", async () => {
  const id = crypto.randomUUID();
  const { source, open, openBody } = await sourceWindow({ id, admitted: true });
  expect((await savedRow(source, id, row => row.state === "connected")).error).toBeNull();
  expect((await open({ ...openBody, refused_pairing: id })).status).toBe(409);
});

/** relayClock timers of `ms` run on a test clock; every other one as it would */
function heldTimers(...held: number[]) {
  const clock = new TestClock();
  const scheduled = deferred<void>();
  const originalTimer = relayClock.setTimeout;
  const timer = spyOn(relayClock, "setTimeout").mockImplementation((callback, ms) => {
    if (!held.includes(ms)) return originalTimer(callback, ms);
    scheduled.resolve();
    return clock.setTimeout(callback, ms);
  });
  cleanup.push(() => timer.mockRestore());
  return { clock, scheduled: scheduled.promise };
}

test("only the own window may open and drive a temporary PC; closing the sign stream removes it, and it reopens under the same id", async () => {
  const { target, source, request, openBody, open, signs, answer, challenge, roster, closed } = await sourceWindow();
  const phone = await relayConnection(source);
  await phone.auth(await relayDevice(source));
  const remoteOpen = await ask(phone, `${routes}/open`, { method: "POST", body: openBody });
  expect([remoteOpen.status, remoteOpen.body.error?.code]).toEqual([403, "own_window_only"]);
  for (const path of ["signs", "sign"] as const) {
    const refused = await ask(phone, `${routes}/${path}`, path === "sign" ? { method: "POST", body: {} } : {});
    expect([refused.status, refused.body.error?.code]).toEqual([403, "own_window_only"]);
  }
  // another program on this PC reaches the same loopback address, without the window's secret
  for (const [path, method, body] of [["open", "POST", openBody], ["signs", "GET", undefined], ["sign", "POST", {}]] as const) {
    const refused = await request(`${routes}/${path}`, method, body, false);
    expect([refused.status, (await refused.json()).error?.code]).toEqual([403, "own_window_only"]);
  }

  const first = await signs();
  const firstOpen = open();
  const line = await challenge(first);
  expect(line.server_id).toBe(target.offer.server_id);
  const second = await signs();
  expect(await second.next()).toEqual(line);
  expect(await bounded(first.reader.read())).toMatchObject({ done: true });
  const concurrent = open();
  expect((await answer(line)).status).toBe(204);
  const spent = await answer(line);
  expect(spent.status).toBe(404);
  expect(await spent.json()).toMatchObject({ error: { code: "unknown_challenge" } });
  const response = await bounded(firstOpen);
  expect(response.status).toBe(200);
  const { machine }: { machine: Machine } = await response.json();
  expect(machine).toMatchObject({ id: `account-${target.offer.server_id}`, kind: "relay", state: "connected", relay: { server_id: target.offer.server_id }, own_window_drives: true, view_only: true });
  for (const duplicate of [await bounded(concurrent), await open()]) {
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ machine: { id: machine.id } });
  }

  const { workspace } = await workspaceCreate({ cwd: source.stateDir, label: "Window relay before" });
  try {
    const route = `/api/machines/${machine.id}/workspace/rename`;
    const rename = { workspace_id: workspace.workspace_id, label: "Window relay after" };
    const label = async () => (await sessionSnapshot()).workspaces.find(row => row.workspace_id === workspace.workspace_id)?.label;
    // another device, or another program on this PC, neither drives nor reads the window's PC
    const refused = await ask(phone, route, { method: "POST", body: rename });
    expect([refused.status, refused.body.error?.code]).toEqual([403, "own_window_only"]);
    const loopback = await request(route, "POST", rename, false);
    expect([loopback.status, (await loopback.json()).error?.code]).toEqual([403, "own_window_only"]);
    const read = `/api/machines/${machine.id}/session`;
    const phoneRead = await ask(phone, read);
    expect([phoneRead.status, phoneRead.body.error?.code]).toEqual([403, "own_window_only"]);
    const loopbackRead = await request(read, "GET", undefined, false);
    expect([loopbackRead.status, (await loopbackRead.json()).error?.code]).toEqual([403, "own_window_only"]);
    expect((await request(read)).status).toBe(200);
    expect(await label()).toBe("Window relay before");
    expect((await request(route, "POST", rename)).status).toBe(200);
    expect(await label()).toBe("Window relay after");
  } finally { await workspaceClose(workspace.workspace_id); }

  // An ordinary save while the row exists must still leave no registration or key on disk.
  expect((await request(`/api/machines/${machine.id}`, "PATCH", { name: "Temporary" })).status).toBe(200);
  expect(existsSync(join(source.stateDir, "relay-pcs.json"))).toBe(false);
  expect(existsSync(join(source.stateDir, "relay-pcs", `${machine.id}.json`))).toBe(false);

  const gone = spyOn(source.app.context.services.core.push, "gone");
  cleanup.push(() => gone.mockRestore());
  const grace = heldTimers(15_000);
  await second.reader.cancel();
  await bounded(grace.scheduled);
  grace.clock.advance(14_999);
  expect(await roster()).toContain(machine.id);
  grace.clock.advance(1);
  await bounded(closed.promise);
  expect(await roster()).not.toContain(machine.id);
  // its alerts' state went with it
  expect(gone.mock.calls.some(([panes, , id]) => id === machine.id && panes.length === 0)).toBe(true);

  // the window comes back: the same PC keeps its id (fold state, links)
  const again = await signs();
  const reopening = open();
  expect((await answer(await challenge(again))).status).toBe(204);
  const reopened = await bounded(reopening);
  expect(reopened.status).toBe(200);
  expect(await reopened.json()).toMatchObject({ machine: { id: machine.id, state: "connected" } });
});

test("a reloaded window receives its retained tunnel before grace expires and keeps its tree past expiry", async () => {
  const { opened, target, signs, roster } = await sourceWindow();
  const { stream, machine } = await opened();
  const grace = heldTimers(15_000);
  await stream.reader.cancel();
  await bounded(grace.scheduled);
  grace.clock.advance(14_999);
  await signs(target.device.publicKey, [target.serverId]);
  grace.clock.advance(1);
  expect(await roster()).toContain(machine.id);
});

test("a paired device and another local program are never told of the window's PCs; the own window is", async () => {
  const { source, base, opened, roster } = await sourceWindow();
  busyLocalSession(source);
  const { machine } = await opened();
  const phone = await relayConnection(source, { websocket: source.app.context.services.core.socketHandlers });
  await phone.auth(await relayDevice(source));
  const listed = await ask(phone, "/api/machines");
  expect(listed.status).toBe(200);
  const ids = (listed.body as unknown as { machines: Machine[] }).machines.map(row => row.id);
  expect(ids).toContain("local");
  expect(ids).not.toContain(machine.id);
  expect(await roster(false)).not.toContain(machine.id);
  expect(await roster()).toContain(machine.id);

  // the phone's socket, subscribed as the app subscribes: its notice points at a roster read that leaves the PC out
  const socket = phone.openSocket("/ws");
  await socket.opened;
  socket.send({ type: "machine-events", enabled: true, compact_agents: true, notify: true });
  const told = await socket.until(message => message.type === "machines-changed" || message.type === "machine-events-ended");
  expect(told.type).toBe("machines-changed");
  const read = ((await ask(phone, "/api/machines")).body as unknown as { machines: Machine[] }).machines.map(row => row.id);
  expect(read).toContain("local");
  expect(read).not.toContain(machine.id);

  const notices = await ownWindowNotices(source, base);
  expect(await notices.after()).toBeGreaterThan(0);
  expect(await roster()).toContain(machine.id);
});

test("the socket's full roster names the window's PCs to the own window only, never to a paired device or another local program", async () => {
  const { source, base, opened } = await sourceWindow();
  const { machine } = await opened();
  // a small, fixed roster: no row carries a session (this PC's nor the window's PC, which reads the same test herdr), so
  // the whole roster goes out as one frame; who is told of which row stays the server's own filter
  const manager = source.app.context.services.core.machines!;
  const list = manager.list.bind(manager);
  const small = spyOn(manager, "list").mockImplementation(() => list().map(row => ({ ...row, snapshot: null })));
  cleanup.push(() => small.mockRestore());
  expect(JSON.stringify(manager.list()).length).toBeLessThan(OUTPUT_LOW_BYTES / 4);

  const phone = await relayConnection(source, { websocket: source.app.context.services.core.socketHandlers });
  await phone.auth(await relayDevice(source));
  const socket = phone.openSocket("/ws");
  await socket.opened;
  socket.send({ type: "machine-events", enabled: true });
  const toPhone = rosterIds(await socket.until(message => rosterIds(message) !== null || message.type === "machine-events-ended"));
  expect(toPhone).toContain("local");
  expect(toPhone).not.toContain(machine.id);

  /** the full roster a socket on this PC's loopback is told: the window's own (with its secret), or another program's */
  const loopbackRoster = async (own: boolean): Promise<string[] | null> => {
    const client = new WebSocket(`ws://127.0.0.1:${source.app.port}/ws`, { headers: { origin: base, ...(own ? { [WINDOW_SECRET_HEADER]: SECRET } : {}) } } as unknown as string[]);
    cleanup.push(() => client.close());
    const told = deferred<string[] | null>();
    client.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      const ids = rosterIds(message);
      if (ids !== null) told.resolve(ids);
      else if (message.type === "machine-events-ended") told.resolve(null);
    });
    await bounded(new Promise(resolve => client.addEventListener("open", resolve, { once: true })));
    client.send(JSON.stringify({ type: "machine-events", enabled: true }));
    return bounded(told.promise);
  };
  const toProgram = await loopbackRoster(false);
  expect(toProgram).toContain("local");
  expect(toProgram).not.toContain(machine.id);
  expect(await loopbackRoster(true)).toContain(machine.id);
});

test("an open with another sign-in key closes what the previous key opened, and a challenge takes only its own key's signature", async () => {
  const { open, openBody, challenge, answer, opened, roster, closed, target } = await sourceWindow();
  const { stream, machine } = await opened();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const other: RelayDevice = { ...target.signingDevice, private_key: keys.privateKey, public_spki: await exportAccountKey(keys.publicKey) };
  const expiry = heldTimers(WINDOW_SIGN_MS);
  const replacing = open({ ...openBody, public_key: other.public_spki });
  const line = await challenge(stream);
  await bounded(closed.promise);
  expect(await roster()).not.toContain(machine.id);
  // signed by the previous sign-in's key: not an answer, and the challenge still waits for the new key
  expect((await answer(line)).status).toBe(404);
  expiry.clock.advance(WINDOW_SIGN_MS);
  const response = await bounded(replacing);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ machine: { state: "reconnecting" } });
});

test("a sign stream for another sign-in key closes what the previous key opened, though that key opens nothing", async () => {
  const { signs, opened, roster, closed } = await sourceWindow();
  const { machine } = await opened();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  await signs(await exportAccountKey(keys.publicKey));
  await bounded(closed.promise);
  expect(await roster()).not.toContain(machine.id);
});

test("a window challenge ends before the PC's own setup deadline: a later answer is refused and the machine reconnects", async () => {
  const { open, signs, challenge, answer } = await sourceWindow();
  const stream = await signs();
  // the PC's setup deadline (MUX_SETUP_MS) and the window's run on one test clock from here on
  const clock = new TestClock();
  const realTimer = relayClock.setTimeout;
  const timer = spyOn(relayClock, "setTimeout").mockImplementation((callback, ms) => ms <= MUX_SETUP_MS * 2 ? clock.setTimeout(callback, ms) : realTimer(callback, ms));
  cleanup.push(() => timer.mockRestore());
  const opening = open();
  const line = await challenge(stream);
  clock.advance(MUX_SETUP_MS);
  const late = await answer(line);
  expect(late.status).toBe(404);
  expect(await late.json()).toMatchObject({ error: { code: "unknown_challenge" } });
  const response = await bounded(opening);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ machine: { state: "reconnecting", own_window_drives: true } });
});

test("a PC that admits the window's key only to watch is not driven by the window either", async () => {
  const { target, opened } = await sourceWindow();
  const { devices } = target.fixture.app.context.services;
  target.service.removeDevice("acct_1", target.device.publicKey);
  expect(await target.fixture.app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const row = devices.pairRelayApproved("Window", target.device.publicKey, { path: "code", id: target.device.id });
  expect(row?.device.id).toBe(target.device.id);
  expect(devices.update(target.device.id, { role: "watch" })).toMatchObject({ role: "watch" });
  const { machine } = await opened();
  expect(machine).toMatchObject({ state: "connected", view_only: true });
  expect(machine.own_window_drives).toBeUndefined();
});

test("only the own window may close a temporary PC; closing an open one drops it from the roster and repeats are idempotent", async () => {
  const { target, source, base, request, opened, roster, closed } = await sourceWindow();
  busyLocalSession(source);
  const phone = await relayConnection(source);
  await phone.auth(await relayDevice(source));
  const closeBody = { server_id: target.offer.server_id };
  const remoteClose = await ask(phone, `${routes}/close`, { method: "POST", body: closeBody });
  expect([remoteClose.status, remoteClose.body.error?.code]).toEqual([403, "own_window_only"]);
  const loopbackClose = await request(`${routes}/close`, "POST", closeBody, false);
  expect([loopbackClose.status, (await loopbackClose.json()).error?.code]).toEqual([403, "own_window_only"]);

  const wrongMethod = await request(`${routes}/close`, "GET");
  expect([wrongMethod.status, (await wrongMethod.json()).error?.code]).toEqual([405, "method_not_allowed"]);
  for (const invalid of [{}, { server_id: "" }, { server_id: "not-hex" }, { server_id: "A".repeat(32) }, { server_id: 123 }]) {
    const rejected = await request(`${routes}/close`, "POST", invalid);
    expect([rejected.status, (await rejected.json()).error?.code]).toEqual([400, "invalid_body"]);
  }

  const { machine } = await opened();
  expect(await roster()).toContain(machine.id);

  const notices = await ownWindowNotices(source, base);
  expect(await notices.after()).toBeGreaterThan(0);
  expect(await roster()).toContain(machine.id);
  // the PC settles once its source proved its boot (MachineManager.proved), the last roster change of its open; the
  // fence then makes sure the socket already has that notice, so the next one is the close's
  const proved = async () => ((await (await request("/api/machines")).json()) as { machines: Machine[] }).machines.find(row => row.id === machine.id)?.source_boot_id !== undefined;
  for (let told: number | null = notices.latest(); told !== null && !await proved();) told = await notices.after(told);
  await notices.fence();

  const gone = spyOn(source.app.context.services.core.push, "gone");
  cleanup.push(() => gone.mockRestore());

  // the window is told of the drop by a new notice whose roster read no longer names the PC; a notice of any other
  // roster change reads it still there and is not taken for the close's (the end of its events has its own test)
  const reads: boolean[] = [];
  const firstRead = deferred<void>();
  const toldOfDrop = (async () => {
    for (let told = notices.latest();;) {
      const next = await notices.after(told);
      if (next === null) throw new Error("The window's machine events ended before it was told of the drop");
      told = next;
      const named = (await roster()).includes(machine.id);
      reads.push(named);
      firstRead.resolve();
      if (!named) return;
    }
  })();
  // another change of the roster before the close: the PC renamed
  expect((await request(`/api/machines/${machine.id}`, "PATCH", { name: "Renamed" })).status).toBe(200);
  await bounded(firstRead.promise);
  expect(reads[0]).toBe(true);

  const closing = await request(`${routes}/close`, "POST", closeBody);
  expect(closing.status).toBe(200);
  expect(await closing.json()).toEqual({ ok: true });
  await bounded(closed.promise);
  await bounded(toldOfDrop);
  expect(await roster()).not.toContain(machine.id);
  expect(gone.mock.calls.some(([panes, , id]) => id === machine.id && panes.length === 0)).toBe(true);

  // already gone (and an unknown valid server_id): idempotent 200
  for (const serverId of [target.offer.server_id, "0".repeat(32)]) {
    const again = await request(`${routes}/close`, "POST", { server_id: serverId });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
  }
});

test("a window whose events the server ends, on a PC snapshot past the socket's budget, is told so and reads the roster again", async () => {
  const { source, base, opened, roster } = await sourceWindow();
  busyLocalSession(source);
  const { machine } = await opened();
  const notices = await ownWindowNotices(source, base);
  const first = await notices.after();
  expect(first).toBeGreaterThan(0);
  const manager = source.app.context.services.core.machines!;
  manager.localMessage({ type: "snapshot", snapshot: manager.list().find(row => row.id === "local")!.snapshot! });
  // the end, whatever notices of the PC's open came before it
  for (let told = first; told !== null;) told = await notices.after(told);
  expect(await roster()).toContain(machine.id);
});

test("closing a temporary PC while its open is in flight aborts the open and its pending challenge", async () => {
  const { target, request, open, signs, challenge, answer, roster, closed } = await sourceWindow();
  const stream = await signs();
  const opening = open();
  const line = await challenge(stream);
  expect(line.server_id).toBe(target.offer.server_id);

  const closing = await request(`${routes}/close`, "POST", { server_id: target.offer.server_id });
  expect(closing.status).toBe(200);
  expect(await closing.json()).toEqual({ ok: true });

  const openResponse = await bounded(opening);
  expect([openResponse.status, (await openResponse.json()).error?.code]).toEqual([502, "machine_unavailable"]);
  await bounded(closed.promise);
  const late = await answer(line);
  expect([late.status, (await late.json()).error?.code]).toEqual([404, "unknown_challenge"]);
  expect(await roster()).not.toContain(`account-${target.offer.server_id}`);

  // the same PC can still open again afterwards
  const reopening = open();
  expect((await answer(await challenge(stream))).status).toBe(204);
  const reopened = await bounded(reopening);
  expect(reopened.status).toBe(200);
  expect(await reopened.json()).toMatchObject({ machine: { id: `account-${target.offer.server_id}`, state: "connected" } });
});

// DESIGN 2.3, the guard on 4012, through the desktop window's own endpoint: the typed refusal reaches the window as its
// own kind, says nothing of an update, and the server opens nothing again by itself
test("refuses a window open whose hello the way changed as offer_changed, with no update advice, and dials nothing again", async () => {
  const window = await sourceWindow(undefined, { editHello: true });
  const stream = await window.signs();
  const response = window.open();
  // a sign-in on the provisional WELCOME asks the window to sign before the final WELCOME refuses
  void window.challenge(stream).then((line) => window.answer(line)).catch(() => {});
  const refused = await bounded(response);
  const body = await refused.json() as { error: { code: string; message: string } };
  expect({ status: refused.status, code: body.error.code }).toEqual({ status: 502, code: "offer_changed" });
  expect(body.error.message).not.toMatch(/update/i);
  const dialed = window.relaySockets();
  expect((await window.roster()).some((id) => id.includes(window.target.serverId))).toBe(false);
  expect(window.relaySockets()).toBe(dialed);
});

// Sol, PR 11 final review: the window stops listening to an open at its own deadline; the server's answer still holds
test("answers a later open of a PC that refused for a changed offer with that refusal, though the window gave up on the first, until a press", async () => {
  const window = await sourceWindow(undefined, { editHello: true });
  const stream = await window.signs();
  const signAll = (): void => { void window.challenge(stream).then((line) => window.answer(line)).catch(() => {}); };
  // the first open ends on the server whether or not the window still listens (its own deadline): this one is let to end
  const first = window.open();
  await bounded(window.dialed);
  signAll();
  expect((await bounded(first)).status).toBe(502);
  // the window's retry after that, no press: the refusal again, from what the server kept, and no new dial
  const again = await bounded(window.open());
  expect({ status: again.status, code: ((await again.json()) as { error: { code: string } }).error.code }).toEqual({ status: 502, code: "offer_changed" });
  expect(window.relaySockets()).toBe(1);
  // a press of Check again asks that PC again
  const pressing = window.open({ ...window.openBody, pressed: true });
  signAll();
  const pressed = await bounded(pressing);
  expect({ status: pressed.status, code: ((await pressed.json()) as { error: { code: string } }).error.code }).toEqual({ status: 502, code: "offer_changed" });
  expect(window.relaySockets()).toBe(2);
});

test("names the kept downgrade of a PC the window opens on its row once its history has it, and owes it until a device saw it", async () => {
  const window = await sourceWindow(undefined, { best: 2 });
  // the notice comes after admission, once the observation is in the history: watched for from before the open
  const named = deferred<Machine>();
  const stop = window.source.app.context.services.core.machines!.subscribe((event) => {
    if (event.type !== "machines") return;
    const row = event.machines.find((pc) => pc.relay?.server_id === window.target.serverId && pc.security_notice !== undefined);
    if (row) named.resolve(row);
  });
  cleanup.push(stop);
  await window.opened();
  const machine = await bounded(named.promise);
  expect(machine.security_notice).toBe("pc_suite_off");
  const kept = () => (JSON.parse(readFileSync(join(window.stateDir, "relay-pc-suites.json"), "utf8")) as Record<string, { suite: { best: number; unshown?: string } }>)[window.target.offer.server_id]?.suite;
  expect(kept()).toMatchObject({ best: 1, unshown: "pc_suite_off" });
  const seenAt = `/api/machines/${encodeURIComponent(machine.id)}/security-notice-seen`;
  const carrier = machine.security_carrier!;
  expect(typeof carrier).toBe("string");
  // an OK on another carrier's banner uses nothing up
  const another = await window.request(seenAt, "POST", { carrier: `${carrier}-before` });
  expect({ status: another.status, unshown: kept()?.unshown }).toEqual({ status: 409, unshown: "pc_suite_off" });
  // a history write that fails is said, and the notice stays owed
  const rename = privateStateFs.renameSync;
  const failing = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith("relay-pc-suites.json")) throw new Error("The disk is full");
    return rename(from, to);
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let unsaved: Response;
  try { unsaved = await window.request(seenAt, "POST", { carrier }); }
  finally { failing.mockRestore(); warn.mockRestore(); }
  expect({ status: unsaved.status, unshown: kept()?.unshown }).toEqual({ status: 503, unshown: "pc_suite_off" });
  // the OK on this carrier's banner: used up, and its row names it no more, for every device
  const cleared = deferred<Machine>();
  const stopCleared = window.source.app.context.services.core.machines!.subscribe((event) => {
    if (event.type !== "machines") return;
    const row = event.machines.find((pc) => pc.id === machine.id && pc.route !== undefined && pc.security_notice === undefined);
    if (row) cleared.resolve(row);
  });
  cleanup.push(stopCleared);
  const seen = await window.request(seenAt, "POST", { carrier });
  expect(seen.status).toBe(204);
  expect(kept()?.unshown).toBeUndefined();
  expect((await bounded(cleared.promise)).security_carrier).toBeUndefined();
});
