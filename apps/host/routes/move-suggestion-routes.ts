import { ownerAccess } from "../services/access/access.ts";
import { badRequest, jsonResponse, setRequestRoute } from "../platform/http.ts";
import { DEFAULT_PORT } from "../../../packages/protocol/protocol.ts";
import { MOVE_SUGGESTION_PATH, type MoveSuggestionAnswered, type MoveSuggestionFacts } from "../../../packages/protocol/runtime-move.ts";
import { markMoveAnswered, moveAnswered, moveTried } from "../services/machines/move-history.ts";
import { defaultStateDir } from "../services/notify/push.ts";
import { NO_ROUTE, type RouteAnswer, type RouteRequest } from "./route-request.ts";

/**
 * The one-time move suggestion's facts on this PC: GET whether it was answered and whether a move was ever journaled,
 * POST the answer (idempotent). The owner's driving devices alone, directly or over the relay; never a watching device,
 * the bridge token, an open install's visitor or a Portal visitor.
 */
export function moveSuggestionRoutes(route: RouteRequest): RouteAnswer {
  const { request, pathname, ctx, access } = route;
  if (pathname !== MOVE_SUGGESTION_PATH) return NO_ROUTE;
  setRequestRoute(pathname);
  if (!ownerAccess(access)) return jsonResponse({ error: { code: "forbidden", message: "only the owner's own driving devices can read or answer this PC's move suggestion" } }, 403);
  const stateDir = ctx.services.options.stateDir ?? defaultStateDir();
  if (request.method === "GET") {
    const facts: MoveSuggestionFacts = { answered: moveAnswered(stateDir), tried: moveTried(stateDir, ctx.port ?? DEFAULT_PORT) };
    return jsonResponse(facts, 200, { "cache-control": "no-store" });
  }
  if (request.method !== "POST") return badRequest("method_not_allowed", "use GET or POST");
  try {
    markMoveAnswered(stateDir);
  } catch (error) {
    return jsonResponse({ error: { code: "answer_unwritable", message: error instanceof Error ? error.message : String(error) } }, 500);
  }
  const answered: MoveSuggestionAnswered = { answered: true };
  return jsonResponse(answered);
}
