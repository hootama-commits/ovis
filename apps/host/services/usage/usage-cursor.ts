import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { UsageWindow } from "../../../../packages/protocol/protocol.ts";
import { MAX_READ_BYTES, USER_AGENT, type UsageContext, type Account, type SignIn, type UsageProvider, record, text, number, percent, parseJson, readText, isoTime, requestJson, keychainFound, jwtClaims, jwtExpiry, fromKeychain } from "./usage-read.ts";

// ---- Cursor: the app's state.vscdb, or the cursor-agent CLI's keychain item ----

function cursorDatabase(ctx: UsageContext): string {
  return ctx.platform === "darwin"
    ? join(ctx.home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb")
    : join(ctx.env["XDG_CONFIG_HOME"] || join(ctx.home, ".config"), "Cursor", "User", "globalStorage", "state.vscdb");
}

function cursorAppSignIn(path: string): SignIn | null {
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const value = (key: string) => text(db!.query<{ value: unknown }, [string, number]>("SELECT value FROM ItemTable WHERE key = ? AND length(value) <= ?").get(key, MAX_READ_BYTES)?.value);
    const token = value("cursorAuth/accessToken");
    return token ? { token, expiresAt: jwtExpiry(token), plan: value("cursorAuth/stripeMembershipType"), account: cursorAccount(token, value("cursorAuth/cachedEmail")) } : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** a Cursor account by its token's subject, named by the email Cursor keeps beside it */
function cursorAccount(token: string, email: string | null): Account | null {
  const id = text(jwtClaims(token)["sub"]);
  return id ? { id, label: email } : null;
}

export const cursor: UsageProvider = {
  id: "cursor",
  async signIns(ctx) {
    const app = cursorAppSignIn(cursorDatabase(ctx));
    const cliEmail = text(record(record(parseJson(readText(join(ctx.home, ".cursor", "cli-config.json"))))["authInfo"])["email"]);
    const cli = await fromKeychain(ctx, "cursor-access-token", [undefined], (value) => {
      const token = text(value);
      return token ? { token, expiresAt: jwtExpiry(token), account: cursorAccount(token, cliEmail) } : null;
    });
    if (!app) return keychainFound(cli, "cli");
    if (!cli || cli === "locked") return [{ ...app, source: "app" }];
    if (app.account?.id !== cli.account?.id) return [{ ...app, source: "app" }, { ...cli, source: "cli" }];
    return (cli.expiresAt ?? 0) > (app.expiresAt ?? 0) ? [{ ...cli, plan: app.plan ?? null, account: app.account, source: "cli" }] : [{ ...app, source: "app" }];
  },
  async read(ctx, signIn) {
    const body = await requestJson(ctx, "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage", {
      method: "POST",
      headers: { authorization: `Bearer ${signIn.token}`, "content-type": "application/json", "connect-protocol-version": "1", "user-agent": USER_AGENT },
      body: "{}",
    });
    const plan = record(body["planUsage"]);
    const limit = number(plan["limit"]);
    const remaining = number(plan["remaining"]);
    const used = number(plan["totalPercentUsed"]) ?? (limit && remaining !== null ? (limit - remaining) / limit * 100 : null);
    const resetsAt = isoTime(body["billingCycleEnd"]);
    // the plan-wide share, then the two allowances inside it: Cursor's own models (Auto) and the rest (API)
    const windows = [[used, null], [number(plan["autoPercentUsed"]), "Cursor models"], [number(plan["apiPercentUsed"]), "Other models"]]
      .filter((entry): entry is [number, string | null] => entry[0] !== null)
      .map(([share, scope]): UsageWindow => ({ kind: "month", scope, used_percent: percent(share), resets_at: resetsAt, starts_at: null }));
    return { plan: null, windows };
  },
};
