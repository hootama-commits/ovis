import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { unitHerdrOnly } from "../../../../scripts/test-herdr.ts";
import { bounded, relayConnection, relayDevice, relayFixture, TestClock } from "../../../host/relay/test-helpers.ts";
import type { SuiteNotice } from "../../../../packages/crypto/suite-record.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import type { RelayChannelOptions } from "../lib/relay/channel.ts";
import { openRelayTransport, type RelayTransport } from "../lib/relay/transport.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { installOtherPcs, OtherPcs, otherPcId, type OtherPcTransport } from "../lib/relay/otherPcs.ts";
import { nativeTransport, setTransport } from "../lib/transport.ts";
import { SecurityNotice } from "./SecurityNotice.tsx";

let restoreHerdr: (() => void) | undefined;
beforeAll(() => { restoreHerdr = unitHerdrOnly(); });
afterAll(() => { restoreHerdr?.(); restoreHerdr = undefined; });

let browser: Page;
const cleanups: (() => unknown)[] = [];
beforeEach(() => { browser = openPage(); });
afterEach(async () => {
  // unmounted first: closing the transport tells its listeners the carrier is gone
  await browser.close();
  for (const step of cleanups.splice(0).reverse()) await step();
  setTransport(nativeTransport);
});

const offer = { v: 1 as const, server_id: "0123456789abcdef0123456789abcdef", server_public_key: "", relay: "wss://relay.example" };
/** the notice's words, without its OK control */
const shown = (): string => browser.container.querySelector(".security-notice-text")?.textContent ?? "";
const draw = (pc: string | undefined, machineId = "local", row?: { id: string; security_notice?: "pc_older" | "pc_suite_off"; security_carrier?: string; bridge_fallback?: true }): Promise<void> => browser.render(createElement(SettingsProvider, null, createElement(SecurityNotice, { machineId, pc, ...(row ? { row } : {}) })));

/** A relay transport whose every carrier reports `notice`, as the channel does after a weaker suite than this device had. */
async function relayWith(notice: SuiteNotice) {
  const app = relayFixture();
  cleanups.push(() => app.close());
  const device = await relayDevice(app);
  const clock = new TestClock();
  const connections: Awaited<ReturnType<typeof relayConnection>>[] = [];
  const transport = await openRelayTransport(offer, {
    clock,
    openChannel: async (_offer, configGiven?: RelayChannelOptions) => { const config = configGiven ?? {};
      const connection = await relayConnection(app, {});
      connections.push(connection);
      await connection.auth(device);
      const notify = config.onClose ?? (() => {});
      void connection.closed.then(() => notify(new TypeError("Carrier dropped")));
      return {
        carrierOpen: true, mux: connection.mux, role: "drive", connectionId: "ef".repeat(16), sessionId: "ab".repeat(16),
        server: { version: "0.5.16", relayProtocol: 1 },
        device: { server_id: offer.server_id, device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey, label: "Test", server_public_key: "", relay: offer.relay },
        security: { suite: 1, notice },
        close: () => connection.stop(),
      };
    },
  });
  cleanups.push(() => transport.close());
  return { transport, clock, connections };
}

/** Settles once the transport has a carrier up again that is not `before`'s. */
function nextCarrier(transport: RelayTransport, before: RelayTransport["security"]): Promise<void> {
  return bounded(new Promise<void>((resolve) => {
    const stop = transport.onRouteChange(() => { if (transport.security !== undefined && transport.security !== before) { stop(); resolve(); } });
  }));
}

describe("the notice of a weaker security suite", () => {
  it("shows what the relay carrier up now reports, with the PC's name, and comes back with the next carrier after a dismiss", async () => {
    const { transport, clock, connections } = await relayWith("pc_older");
    setTransport(transport);
    await draw("Desk PC");
    expect(shown()).toBe("Security downgraded. Update Ovis on Desk PC.");
    expect(browser.one("[data-security-notice]").getAttribute("data-security-notice")).toBe("pc_older");
    await act(async () => { browser.one<HTMLButtonElement>("button").click(); });
    expect(shown()).toBe("");
    const first = transport.security;
    const back = nextCarrier(transport, first);
    await act(async () => {
      connections[0]!.stop();
      await bounded(connections[0]!.closed);
      clock.advance(60_000);
      await back;
    });
    expect(shown()).toBe("Security downgraded. Update Ovis on Desk PC.");
  });

  it("says the PC turned the stronger suite off, and says nothing without a notice", async () => {
    setTransport({ ...nativeTransport, security: { suite: 1, notice: "pc_suite_off" } });
    await draw("Desk PC");
    expect(shown()).toBe("Desk PC turned off stronger encryption.");
    await browser.render(null);
    setTransport({ ...nativeTransport, security: { suite: 1 } });
    await draw("Desk PC");
    expect(shown()).toBe("");
    await browser.render(null);
    setTransport(nativeTransport);
    await draw(undefined);
    expect(shown()).toBe("");
  });
  it("shows the notice of a sidebar PC's session while that PC is selected, not the page's own healthy one, until dismissed", async () => {
    const security = { suite: 1, notice: "pc_older" as const };
    const transport = { route: "relay", security, close: () => {}, fetch: async () => Response.json({}), onRouteChange: () => () => {} } as unknown as OtherPcTransport;
    let opened: Promise<OtherPcTransport> | undefined;
    const pcs = new OtherPcs({
      open: () => (opened = Promise.resolve(transport)), events: () => () => {}, hidden: () => false, onVisibility: () => () => {},
      setTimeout: () => () => {}, storage: null, foldKey: (machineId) => machineId,
    });
    pcs.setCandidates([{ server_id: "pc1", name: "Laptop", relay: "wss://relay.ovis.sh" }]);
    pcs.setInUse(otherPcId("pc1"));
    // the list's own handler of the open is registered on its promise first: awaiting it after runs after that handler
    await opened;
    installOtherPcs(pcs);
    cleanups.push(() => installOtherPcs(null));
    setTransport({ ...nativeTransport, security: { suite: 1 } });
    await draw("Desk PC");
    expect(shown()).toBe("");
    await browser.render(null);
    await draw("Laptop", otherPcId("pc1"));
    expect(shown()).toBe("Security downgraded. Update Ovis on Laptop.");
    await act(async () => { browser.one<HTMLButtonElement>("button").click(); });
    expect(shown()).toBe("");
  });
  it("draws a notice its channel names after admission, once the PC's suite history has it", async () => {
    let security: { suite: number; notice?: SuiteNotice } = { suite: 1 };
    const saved = Promise.withResolvers<void>();
    const app = relayFixture();
    cleanups.push(() => app.close());
    const device = await relayDevice(app);
    const transport = await openRelayTransport(offer, {
      clock: new TestClock(),
      openChannel: async () => {
        const connection = await relayConnection(app, {});
        await connection.auth(device);
        return {
          carrierOpen: true, mux: connection.mux, role: "drive", connectionId: "ef".repeat(16), sessionId: "ab".repeat(16),
          server: { version: "0.5.16", relayProtocol: 1 },
          device: { server_id: offer.server_id, device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey, label: "Test", server_public_key: "", relay: offer.relay },
          get security() { return security; }, historySaved: saved.promise,
          close: () => connection.stop(),
        };
      },
    });
    cleanups.push(() => transport.close());
    setTransport(transport);
    await draw("Desk PC");
    expect(shown()).toBe("");
    // the channel names the notice as its observation is written, then settles historySaved
    await act(async () => { security = { suite: 1, notice: "pc_older" }; saved.resolve(); await saved.promise; });
    expect(shown()).toBe("Security downgraded. Update Ovis on Desk PC.");
  });

  /** This page's PC: a relay transport whose carrier names `pc_suite_off`, over a store whose history records what clears it. */
  async function owedOnPagePc() {
    const cleared: string[] = [];
    const app = relayFixture();
    cleanups.push(() => app.close());
    const device = await relayDevice(app);
    const store = {
      get: async () => undefined, list: async () => [], remove: async () => {},
      update: async (_id: string, change: (row: undefined) => never) => change(undefined),
      suites: { update: async (_id: string, _key: string, change: (current: { best: number; unshown?: "pc_suite_off" }) => unknown) => {
        const next = change({ best: 1, unshown: "pc_suite_off" }) as { unshown?: string } | undefined;
        cleared.push(next === undefined ? "left" : next.unshown === undefined ? "cleared" : "kept");
      } },
    };
    const transport = await openRelayTransport(offer, {
      clock: new TestClock(), store: store as never,
      openChannel: async () => {
        const connection = await relayConnection(app, {});
        await connection.auth(device);
        return {
          carrierOpen: true, mux: connection.mux, role: "drive", connectionId: "ef".repeat(16), sessionId: "ab".repeat(16),
          server: { version: "0.5.16", relayProtocol: 1 },
          device: { server_id: offer.server_id, device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey, label: "Test", server_public_key: "pc-key", relay: offer.relay },
          security: { suite: 1, notice: "pc_suite_off" },
          close: () => connection.stop(),
        };
      },
    });
    cleanups.push(() => transport.close());
    return { transport, cleared };
  }

  const ok = (): Promise<void> => act(async () => { browser.one<HTMLButtonElement>("button").click(); });

  // DESIGN 2.3, Q13: a one-time notice is used up only by the person's OK on its banner, never by being drawn
  it("leaves this page's PC's one-time notice owed while another PC is selected, and while its own banner is only drawn", async () => {
    const { transport, cleared } = await owedOnPagePc();
    setTransport(transport);
    const laptop = { route: "relay", security: { suite: 1 }, close: () => {}, fetch: async () => Response.json({}), onRouteChange: () => () => {} } as unknown as OtherPcTransport;
    let opened: Promise<OtherPcTransport> | undefined;
    const pcs = new OtherPcs({
      open: () => (opened = Promise.resolve(laptop)), events: () => () => {}, hidden: () => false, onVisibility: () => () => {},
      setTimeout: () => () => {}, storage: null, foldKey: (machineId) => machineId,
    });
    pcs.setCandidates([{ server_id: "pc1", name: "Laptop", relay: "wss://relay.ovis.sh" }]);
    pcs.setInUse(otherPcId("pc1"));
    await opened;
    installOtherPcs(pcs);
    cleanups.push(() => installOtherPcs(null));
    await draw("Laptop", otherPcId("pc1"));
    expect({ shown: shown(), cleared }).toEqual({ shown: "", cleared: [] });
    await browser.render(null);
    await draw("Desk PC");
    expect({ shown: shown(), cleared }).toEqual({ shown: "Desk PC turned off stronger encryption.", cleared: [] });
  });

  // Sol, PR 11 final check 3: Settings is a sibling modal over the pane, not an inert ancestor of the banner
  it("leaves a notice that came under the Settings overlay owed when its carrier is replaced first, and shows it with the next", async () => {
    const first = await owedOnPagePc();
    setTransport(first.transport);
    await browser.render(createElement("div", null,
      createElement(SettingsProvider, null, createElement(SecurityNotice, { machineId: "local", pc: "Desk PC" })),
      createElement("div", { role: "dialog", "aria-modal": "true", className: "settings-dialog" }, "Settings")));
    expect(first.cleared).toEqual([]);
    await act(async () => { first.transport.close(); });
    await browser.render(null);
    const next = await owedOnPagePc();
    setTransport(next.transport);
    await draw("Desk PC");
    expect({ shown: shown(), cleared: [...first.cleared, ...next.cleared] }).toEqual({ shown: "Desk PC turned off stronger encryption.", cleared: [] });
  });

  it("uses the notice up exactly once, by OK, for the carrier whose notice the banner showed", async () => {
    const { transport, cleared } = await owedOnPagePc();
    setTransport(transport);
    await draw("Desk PC");
    await ok();
    expect({ shown: shown(), cleared }).toEqual({ shown: "", cleared: ["cleared"] });
    await browser.render(null);
    await draw("Desk PC");
    expect({ shown: shown(), cleared }).toEqual({ shown: "", cleared: ["cleared"] });
    // what another carrier named, or a notice no carrier names now, clears nothing
    transport.acknowledgeNotice({ suite: 1, notice: "pc_suite_off" });
    expect(cleared).toEqual(["cleared"]);
  });

  it("hides an older PC's notice for this carrier on OK and tells no history", async () => {
    setTransport({ ...nativeTransport, security: { suite: 1, notice: "pc_older" }, acknowledgeNotice: () => { throw new Error("pc_older is not used up"); } });
    await draw("Desk PC");
    expect(shown()).toBe("Security downgraded. Update Ovis on Desk PC.");
    await ok();
    expect(shown()).toBe("");
  });

  it("shows the notice a relay PC this server opens names on its roster row, and tells the server once its OK is pressed", async () => {
    const posted: string[] = [];
    setTransport({ ...nativeTransport, security: { suite: 1 }, fetch: async (input, init) => { posted.push(`${init?.method} ${String(input)} ${String(init?.body)}`); return new Response(null, { status: 204 }); } });
    await draw("Laptop", "account-pc1", { id: "account-pc1", security_notice: "pc_suite_off", security_carrier: "carrier-a" });
    expect({ shown: shown(), posted }).toEqual({ shown: "Laptop turned off stronger encryption.", posted: [] });
    await ok();
    expect(posted).toEqual(['POST /api/machines/account-pc1/security-notice-seen {"carrier":"carrier-a"}']);
    await browser.render(null);
    await draw("Laptop", "account-pc1", { id: "account-pc1" });
    expect(shown()).toBe("");
    // an older PC is named on every connection: nothing to tell its server
    await browser.render(null);
    await draw("Laptop", "account-pc1", { id: "account-pc1", security_notice: "pc_older", security_carrier: "carrier-b" });
    await ok();
    expect({ shown: shown(), posted: posted.length }).toEqual({ shown: "", posted: 1 });
  });

  it("asks quietly to update Ovis on an SSH PC its server reaches without the protected channel, until OK", async () => {
    setTransport({ ...nativeTransport, security: { suite: 1 } });
    // a PC of its own: an OK hides a row's note for the rest of the page's life
    const id = `ssh-desk-${crypto.randomUUID()}`;
    await draw("Desk", id, { id, bridge_fallback: true });
    expect(shown()).toBe("Update Ovis on Desk for a safer connection.");
    expect(browser.container.querySelector("[data-security-notice]")?.getAttribute("role")).toBe("status");
    await ok();
    expect(shown()).toBe("");
    await browser.render(null);
    await draw("Desk", id, { id, bridge_fallback: true });
    expect(shown()).toBe("");
  });

  it("keeps a roster row's notice dismissed for its carrier after another PC was selected, and shows the next carrier's", async () => {
    setTransport({ ...nativeTransport, security: { suite: 1 } });
    await draw("Laptop", "account-pc2", { id: "account-pc2", security_notice: "pc_older", security_carrier: "carrier-a" });
    await ok();
    expect(shown()).toBe("");
    // another PC selected, then this one again: the same banner, in the same place
    await draw("Desk PC", "local");
    await draw("Laptop", "account-pc2", { id: "account-pc2", security_notice: "pc_older", security_carrier: "carrier-a" });
    expect(shown()).toBe("");
    // the server replaced the carrier, and the new one names the notice again
    await draw("Laptop", "account-pc2", { id: "account-pc2", security_notice: "pc_older", security_carrier: "carrier-b" });
    expect(shown()).toBe("Security downgraded. Update Ovis on Laptop.");
  });

  it("never shows this page's PC's notice for another PC of its server that names none", async () => {
    setTransport({ ...nativeTransport, security: { suite: 1, notice: "pc_suite_off" } });
    await draw("Server PC", "ssh-server", { id: "ssh-server" });
    expect(shown()).toBe("");
    await draw("Desk PC", "local", { id: "local" });
    expect(shown()).toBe("Desk PC turned off stronger encryption.");
  });
});
