import { join } from "node:path";
import type { UsageWindow } from "../../../../packages/protocol/protocol.ts";
import { USER_AGENT, type Found, type UsageProvider, record, text, number, percent, parseJson, readText, isoTime, epochMs, requestJson, kindOf } from "./usage-read.ts";

// ---- Grok CLI: ~/.grok/auth.json ----

const PERIOD_KINDS: Record<string, UsageWindow["kind"]> = {
  USAGE_PERIOD_TYPE_DAILY: "day", USAGE_PERIOD_TYPE_WEEKLY: "week", USAGE_PERIOD_TYPE_MONTHLY: "month",
};

export const grok: UsageProvider = {
  id: "grok",
  async signIns(ctx) {
    return Object.entries(record(parseJson(readText(join(ctx.home, ".grok", "auth.json"))))).flatMap(([source, entry]): Found[] => {
      const value = record(entry);
      const token = text(value["key"]);
      // Only a provider-assigned account ID (`user_id` or `principal_id`) identifies the account across PCs;
      // a local slot name such as `default` stays place-keyed (`grok@<hash>`) so unrelated users never collide.
      const id = text(value["user_id"]) ?? text(value["principal_id"]);
      return token ? [{ source, token, expiresAt: epochMs(value["expires_at"] ?? value["expires"]), account: id ? { id, label: text(value["email"]) } : null }] : [];
    });
  },
  async read(ctx, signIn) {
    const body = await requestJson(ctx, "https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
      headers: { authorization: `Bearer ${signIn.token}`, "x-xai-token-auth": "xai-grok-cli", accept: "application/json", "user-agent": USER_AGENT },
    });
    const config = record(body["config"]);
    const period = record(config["currentPeriod"]);
    const stated = number(config["creditUsagePercent"]);
    const knownKind = PERIOD_KINDS[text(period["type"]) ?? ""];
    if (stated === null && knownKind === undefined) return { plan: null, windows: [] };
    const start = epochMs(period["start"]);
    const end = epochMs(period["end"]);
    const kind = knownKind ?? kindOf(start !== null && end !== null ? (end - start) / 1000 : null, "month");
    // proto-JSON leaves a zero out: a stated period without a percent is nothing used
    return { plan: null, windows: [{ kind, scope: null, used_percent: percent(stated ?? 0), resets_at: isoTime(period["end"]), starts_at: isoTime(period["start"]) }] };
  },
};
