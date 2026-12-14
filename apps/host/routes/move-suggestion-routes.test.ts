import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Access } from "../services/access/access.ts";
import { MOVE_ANSWER_FILE } from "../services/machines/move-history.ts";
import { moveSuggestionRoutes } from "./move-suggestion-routes.ts";
import type { RouteRequest } from "./route-request.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** the route as the dispatcher hands it: who asks (`access`, the bridge token) and this server's state folder */
function ask(method: "GET" | "POST", access: Access, bridgeAuthorized = false): { dir: string; answer: Promise<Response> } {
  const dir = mkdtempSync(join(tmpdir(), "move-suggestion-route-"));
  dirs.push(dir);
  const route = {
    request: new Request("http://127.0.0.1:7421/api/runtime/move-suggestion", { method }),
    pathname: "/api/runtime/move-suggestion",
    ctx: { port: 7421, services: { options: { stateDir: dir } } },
    access,
    bridgeAuthorized,
  } as unknown as RouteRequest;
  const answer = moveSuggestionRoutes(route);
  if (!(answer instanceof Response)) throw new Error("the route did not answer");
  return { dir, answer: Promise.resolve(answer) };
}

const owner: Access = { level: "full", via: "token", role: "drive" };
const relayDriver: Access = { level: "full", via: "relay", role: "drive" };
const watching: Access = { level: "full", via: "relay", role: "watch" };
const openInstall: Access = { level: "full", via: "open", role: "drive" };
const portalVisitor: Access = { level: "full", via: "portal", role: "drive" };
const nobody: Access = { level: "none", reason: "token_required" };

test.each([["the owner directly", owner], ["a relay device that drives", relayDriver]] as const)("%s reads the facts and marks the answer", async (_who, access) => {
  const read = ask("GET", access);
  expect(await (await read.answer).json()).toEqual({ answered: false, tried: false });
  const mark = ask("POST", access);
  const marked = await mark.answer;
  expect(marked.status).toBe(200);
  expect(await marked.json()).toEqual({ answered: true });
  expect(existsSync(join(mark.dir, MOVE_ANSWER_FILE))).toBe(true);
});

test.each([
  ["a watching device", watching, false],
  ["the connection server's bridge token alone", nobody, true],
  ["a visitor of an open install", openInstall, false],
  ["a Portal visitor", portalVisitor, false],
] as const)("%s is refused, and marks nothing", async (_who, access, bridge) => {
  const read = ask("GET", access, bridge);
  expect((await read.answer).status).toBe(403);
  const mark = ask("POST", access, bridge);
  expect((await mark.answer).status).toBe(403);
  expect(existsSync(join(mark.dir, MOVE_ANSWER_FILE))).toBe(false);
});
