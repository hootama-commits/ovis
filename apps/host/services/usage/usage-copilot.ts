import { join } from "node:path";
import type { UsageWindow } from "../../../../packages/protocol/protocol.ts";
import { type UsageContext, type Found, type UsageProvider, UsageHttpError, type Json, record, text, number, percent, parseJson, readText, isoTime, requestJson } from "./usage-read.ts";

// ---- GitHub Copilot: the editor plugin's sign-in, else the GitHub CLI's ----

interface GitHubToken {
  token: string;
  login: string | null;
  /** from an editor's Copilot sign-in, not the GitHub CLI */
  editor: boolean;
}

function copilotFileTokens(source: string | null): GitHubToken[] {
  return Object.entries(record(parseJson(source))).flatMap(([host, entry]) => {
    const token = host.startsWith("github.com") ? text(record(entry)["oauth_token"]) : null;
    return token ? [{ token, login: text(record(entry)["user"]), editor: true }] : [];
  });
}

/** every github.com account the GitHub CLI holds a working sign-in for; the active one alone on an older CLI */
async function ghTokens(ctx: UsageContext): Promise<GitHubToken[]> {
  // only github.com: status checks every host it lists with that host's own credentials
  const accounts = record(record(parseJson(await ctx.run(["gh", "auth", "status", "--hostname", "github.com", "--json", "hosts"])))["hosts"])["github.com"];
  if (!Array.isArray(accounts)) {
    const token = text(await ctx.run(["gh", "auth", "token", "--hostname", "github.com"]));
    return token ? [{ token, login: null, editor: false }] : [];
  }
  const tokens = await Promise.all(accounts.map(async (entry): Promise<GitHubToken | null> => {
    const account = record(entry);
    const login = text(account["login"]);
    // gh has already found a sign-in in error (a revoked token) refused
    if (!login || account["state"] !== "success") return null;
    // a GH_TOKEN/GITHUB_TOKEN sign-in has no stored token: a per-user lookup finds nothing
    const fromEnv = ["GH_TOKEN", "GITHUB_TOKEN"].includes(text(account["tokenSource"]) ?? "");
    const token = text(await ctx.run(["gh", "auth", "token", "--hostname", "github.com", ...(fromEnv ? [] : ["--user", login])]));
    return token ? { token, login, editor: false } : null;
  }));
  return tokens.filter((token): token is GitHubToken => token !== null);
}

function copilotWindow(value: unknown, scope: string, resetsAt: string | null): UsageWindow | null {
  const quota = record(value);
  const entitlement = number(quota["entitlement"]);
  const left = number(quota["percent_remaining"]);
  if (quota["unlimited"] === true || entitlement === null || entitlement <= 0 || left === null) return null;
  return { kind: "month", scope, used_percent: percent(100 - left), resets_at: resetsAt, starts_at: null };
}

export const copilot: UsageProvider = {
  id: "copilot",
  async signIns(ctx) {
    const dir = join(ctx.env["XDG_CONFIG_HOME"] || join(ctx.home, ".config"), "github-copilot");
    const tokens = [...copilotFileTokens(readText(join(dir, "apps.json"))), ...copilotFileTokens(readText(join(dir, "hosts.json"))), ...await ghTokens(ctx)];
    const editorAccounts = tokens.flatMap(({ login, editor }) => editor && login ? [login.toLowerCase()] : []);
    // One sign-in per GitHub account. An editor sign-in can outlive its token by years: the same
    // account's next token (the GitHub CLI's) is tried after it. A token of no known login is a
    // sign-in of its own: it may be anyone's, and the first to answer would hide the others.
    const accounts = new Map<string, { login: string | null; tokens: string[]; editor: boolean }>();
    const seen = new Set<string>();
    let unknown = 0;
    for (const { token, login, editor } of tokens) {
      if (seen.has(token)) continue;
      seen.add(token);
      const id = login?.toLowerCase() ?? `#${++unknown}`;
      const account = accounts.get(id) ?? { login, tokens: [], editor: false };
      account.tokens.push(token);
      account.editor ||= editor;
      accounts.set(id, account);
    }
    return [...accounts].map(([id, { login, tokens: [token, ...fallbacks], editor }]): Found => ({
      source: login ? `github:${id}` : `github${id}`, token: token!, expiresAt: null, fallbacks, account: login ? { id, label: login } : null, cliOnly: !editor, editorAccounts,
    }));
  },
  async read(ctx, signIn) {
    // The tokens may belong to different GitHub accounts: the first one with Copilot answers. A 404
    // is an account without it; only when every token says so is Copilot left out.
    let body: Json | null = null;
    let refusal: UsageHttpError | null = null;
    for (const token of [signIn.token, ...signIn.fallbacks ?? []]) {
      try {
        body = await requestJson(ctx, "https://api.github.com/copilot_internal/user", {
          headers: {
            authorization: `token ${token}`, accept: "application/json", "user-agent": "GitHubCopilotChat/0.26.7",
            "editor-version": "vscode/1.96.2", "editor-plugin-version": "copilot-chat/0.26.7", "x-github-api-version": "2025-04-01",
          },
        });
        break;
      } catch (error) {
        if (!(error instanceof UsageHttpError) || ![401, 403, 404].includes(error.status)) throw error;
        if (error.status !== 404) refusal = error;
      }
    }
    if (body === null) {
      if (refusal) throw refusal;
      return null;
    }
    const resetsAt = isoTime(body["quota_reset_date"]);
    const snapshots = record(body["quota_snapshots"]);
    const windows = [
      copilotWindow(snapshots["premium_interactions"], "Premium", resetsAt),
      copilotWindow(snapshots["chat"], "Chat", resetsAt),
      copilotWindow(snapshots["completions"], "Completions", resetsAt),
    ].filter((window): window is UsageWindow => window !== null);
    // Copilot Free states what is left of a monthly allowance instead
    const left = record(body["limited_user_quotas"]);
    const monthly = record(body["monthly_quotas"]);
    for (const [key, scope] of [["chat", "Chat"], ["completions", "Completions"]] as const) {
      const total = number(monthly[key]);
      const remaining = number(left[key]);
      if (total && total > 0 && remaining !== null && !windows.some((window) => window.scope === scope)) {
        windows.push({ kind: "month", scope, used_percent: percent((total - remaining) / total * 100), resets_at: isoTime(body["limited_user_reset_date"]) ?? resetsAt, starts_at: null });
      }
    }
    // Copilot Free reports its plan as "individual"; only the SKU tells them apart
    const plan = text(body["access_type_sku"])?.includes("free") ? "free" : text(body["copilot_plan"]);
    const login = text(body["login"]);
    // GitHub grants Copilot Free to every account: a GitHub CLI sign-in alone is no sign of
    // using Copilot. An unnamed CLI token can still answer for a known editor account.
    const editorAccount = login !== null && signIn.editorAccounts?.includes(login.toLowerCase());
    if (plan === "free" && signIn.cliOnly && !editorAccount) return null;
    return { plan, windows, account: login ? { id: login.toLowerCase(), label: login } : null };
  },
};
