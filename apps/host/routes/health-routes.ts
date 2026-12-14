import { jsonResponse, setRequestRoute } from "../platform/http.ts";
import { errorResponse } from "../herdr/worded-errors.ts";
import type { HealthAuth, SecuritySummary } from "../../../packages/protocol/protocol.ts";
import { bearerMatches } from "../services/access/auth.ts";
import { bindScope, lanExposed } from "../services/access/access.ts";
import { machineHealth } from "../services/machines/machine-profile.ts";
import { appBuild } from "../services/updates/app-revision.ts";
import { attachableIdentity } from "../herdr/terminal-select.ts";
import { BRIDGE_PROTOCOL } from "../../../packages/protocol/machines.ts";
import { runtime } from "../herdr-core/runtime.ts";
import { ping } from "../herdr/client.ts";
import { NO_ROUTE, type RouteAnswer, type RouteRequest } from "./route-request.ts";

/** /api/health: who the caller is here, and what this PC and its herdr are. */
export function healthRoutes(route: RouteRequest): RouteAnswer | Promise<RouteAnswer> {
  const { request, url, pathname, ctx, access, bridgeAuthorized, requestIngress, ownWindow, authenticated } = route;
  const { options, hostname, token, bootId, devices } = ctx.services;
  const { sidecar } = ctx.services.core;
  if (pathname === "/api/health") return (async () => {
    setRequestRoute(pathname);
    const own = ownWindow && devices.accountPolicyActive() ? { own_window: true as const } : {};
    const auth: HealthAuth = access.level === "full"
      ? { required: false, authenticated: true, via: access.via, role: access.role, ...(access.via === "token" && bearerMatches(request, token) ? { bearer: true as const } : {}), ...(access.portal ? { portal: access.portal } : {}), ...own }
      // a window refused at the door of a locked PC is told the PC is locked, never offered a pairing it cannot use (T47, N4)
      : { required: true, authenticated, ...(authenticated ? {} : { reason: access.reason }), ...own };
    // this server is open to the network with no token and nothing paired, told to a client
    // that got in and to nobody else: naming it to an anonymous caller would be
    // reconnaissance, not help. Nothing here changes who is let in (apps/host/services/access/access.ts).
    const directCarriers = ctx.services.relay.status().direct?.carriers ?? [];
    const lan_exposure = access.level !== "full" ? undefined
      : lanExposed({ hostname, tokenConfigured: token !== "", gated: devices.gated }) ? { host: hostname } : undefined;
    // the relay's direct carrier: on the network, but for devices paired through the relay only, and said in those
    // words. A field of its own: a 0.4.x client takes any lan_exposure for an open server.
    const direct_exposure = access.level !== "full" || lan_exposure || directCarriers.length === 0 ? undefined
      : { host: new URL(directCarriers[0]!.replace(/^ws:/, "http:")).hostname };
    const exposure = { ...(lan_exposure ? { lan_exposure } : {}), ...(direct_exposure ? { direct_exposure } : {}) };
    // what protects this server, for a client that got in (a watching one too) and nobody else;
    // per request, so never stored. The ingress is this request's, proven or `unknown`
    const ingress = requestIngress(true);
    const security: SecuritySummary | undefined = access.level === "full" ? {
      token_configured: token !== "",
      pairing_gate: devices.error !== null || devices.failsClosed ? "unavailable" : devices.gated ? "closed" : "open",
      bind_scope: bindScope(hostname),
      observed_ingress: ingress,
      public_exposure: ingress === "funnel" ? "observed" : "unknown",
    } : undefined;
    const securityHeaders: Record<string, string> = security ? { "cache-control": "no-store" } : {};
    const relay = access.level === "full" ? { relay: ctx.services.relay.status() } : {};
    const serverId = access.level === "full" && access.via !== "open" ? ctx.services.relay.serverId() : undefined;
    // what this PC has of the Herdr app's runtime, for Settings: never waited for, no path in it.
    // Only a driving owner is told: a session name can name a project, which a watching device, a
    // stranger on an open install or a Portal visitor (who may not switch it) has no need to read
    const owner = access.level === "full" && access.role === "drive" && access.via !== "open" && access.via !== "portal";
    // the connection server that reaches this PC with its bridge token shows its move badge from them
    const herdr_runtime = owner || bridgeAuthorized ? options.runtimeService?.facts() : undefined;
    // the devices the owner is shown apart (`ovis status`): outside the account, and members on their own word
    const account_devices = owner ? devices.accountGroups() : undefined;
    if (options.profile === "machine") {
      const health = await machineHealth(options.machineEngine ?? "herdr", await options.machineRefusal?.());
      return jsonResponse({ ok: true, auth, version: appBuild.version(), runtime: "herdr", ...relay, ...health,
        ...(health.herdr ? { herdr: attachableIdentity(health.herdr, sidecar) } : {}), ...(account_devices ? { account_devices } : {}),
        ...(security ? { security } : {}), web_ui: { boot_id: bootId, ...(serverId ? { server_id: serverId } : {}) },
      }, 200, { "cache-control": "no-store" });
    }
    // this PC's own window, and the port it reaches this server on: where the page may sign in to the account through
    // the loopback redirect, an app's own sign-in (apps/web/src/lib/account/ownWindow.ts); any other window signs in with a code
    const own_window = ownWindow && ctx.port !== undefined ? { port: ctx.port } : undefined;
    if (url.searchParams.get("scope") === "bridge") return jsonResponse({ ok: true, auth, bridge_protocol: BRIDGE_PROTOCOL, ...relay, ...(own_window ? { own_window } : {}), ...(security ? { security } : {}), web_ui: { boot_id: bootId }, runtime: runtime(), ...(options.launchAccepted ? { accepted: options.launchAccepted() } : {}), ...(herdr_runtime ? { herdr_runtime } : {}) }, 200, securityHeaders);
    const herdr_core = owner ? options.herdrCoreFacts?.() : undefined;
    try {
      const info = await ping();
      // a forced answer (tests) and a runtime without the PTY sidecar are told the way a Windows herdr's own would be
      const herdr = attachableIdentity(info, sidecar);
      // this server's own version (its build's, as Settings shows it), told with the other facts to a client that got in
      return jsonResponse({ ok: true, herdr, auth, ...(access.level === "full" ? { version: appBuild.version() } : {}), ...relay, ...exposure, ...(security ? { security } : {}), ...(herdr_core ? { herdr_core } : {}), ...(herdr_runtime ? { herdr_runtime } : {}), ...(account_devices ? { account_devices } : {}),
        web_ui: { boot_id: bootId, revision: process.env["OVIS_REVISION"] ?? null, ...(serverId ? { server_id: serverId } : {}) } }, 200, securityHeaders);
    } catch (error) {
      const failed = errorResponse(error);
      if (!lan_exposure && !direct_exposure) return failed;
      const body: unknown = await failed.json();
      return jsonResponse({ ...(body !== null && typeof body === "object" ? body : {}), ...exposure }, failed.status, { "cache-control": "no-store" });
    }
  })();
  return NO_ROUTE;
}
