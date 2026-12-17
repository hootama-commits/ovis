/**
 * What the store release workflows (.github/workflows/ios-testflight.yml and android-play.yml) share when they call App
 * Store Connect and Google Play: a signed JWT, a JSON request with a deadline whose failure names the endpoint and the
 * status but never a credential, and the step outputs GitHub reads.
 */
import { createPrivateKey, sign } from "node:crypto";
import { appendFileSync } from "node:fs";

export class StoreApiError extends Error {
  constructor(readonly status: number, readonly endpoint: string, body: string) {
    super(`${endpoint} returned HTTP ${status}: ${body.slice(0, 2000)}`);
    this.name = "StoreApiError";
  }
}

const base64url = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

/** A JWT signed with `pem`: ES256 for App Store Connect, RS256 for a Google service account. */
export function signJwt(alg: "ES256" | "RS256", pem: string, claims: Record<string, unknown>, header: Record<string, string> = {}): string {
  const unsigned = `${base64url(JSON.stringify({ alg, typ: "JWT", ...header }))}.${base64url(JSON.stringify(claims))}`;
  const key = createPrivateKey(pem);
  const signature = alg === "ES256" ? sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }) : sign("sha256", Buffer.from(unsigned), key);
  return `${unsigned}.${base64url(signature)}`;
}

export interface JsonRequest extends Omit<RequestInit, "signal"> {
  timeoutMs?: number;
}

/** Sends one request and returns its JSON body, or null for an empty one (204); any other status throws StoreApiError. */
export async function requestJson<T>(url: string, { timeoutMs = 60_000, ...init }: JsonRequest = {}): Promise<T | null> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  if (!response.ok) throw new StoreApiError(response.status, `${init.method ?? "GET"} ${new URL(url).pathname}`, text);
  return text === "" ? null : (JSON.parse(text) as T);
}

/** Hands `values` to later steps as this step's outputs ($GITHUB_OUTPUT), or prints them when run by hand. */
export function writeOutputs(values: Record<string, string>): void {
  const bad = Object.entries(values).find(([, value]) => /[\r\n]/.test(value));
  if (bad) throw new Error(`The output ${bad[0]} holds a line break, which a step output cannot carry`);
  const lines = Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("");
  const file = process.env["GITHUB_OUTPUT"];
  if (file) appendFileSync(file, lines);
  else process.stdout.write(lines);
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
