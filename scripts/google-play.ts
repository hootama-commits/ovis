/**
 * Google Play for .github/workflows/android-play.yml (apps/mobile/store/android.md), through the Android Publisher v3
 * API as the service account whose JSON key is at PLAY_SERVICE_ACCOUNT_PATH:
 *   version <build.gradle>    sets defaultConfig's versionCode (VERSION_CODE, else one above every code Play has) and
 *                             versionName (VERSION_NAME, else the file's own, its patch raised past every name Play has)
 *                             in the CI checkout's build.gradle only
 *   upload <app-release.aab>  uploads the bundle and releases it, completed, on TRACK with RELEASE_NOTES (en-US) and
 *                             RELEASE_NOTES_KO (ko-KR)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { requestJson, requiredEnv, signJwt, writeOutputs } from "./store-api.ts";

export const PACKAGE = "sh.ovis.app";
export const TRACKS = ["internal", "production"] as const;
export type Track = (typeof TRACKS)[number];
const API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}`;
const UPLOAD = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}`;
const VERSION_CODE = /^(\s*)versionCode \d+$/gm;
const VERSION_NAME = /^(\s*)versionName "([^"]*)"$/gm;
const SEMVER = /\b\d+\.\d+\.\d+\b/g;

export interface PlayTrack { track: string; releases?: { name?: string; versionCodes?: string[] }[] }
export interface Release { name: string; versionCodes: string[]; status: "completed"; releaseNotes: { language: string; text: string }[] }

/** Every version code and every version name (as release names carry them, "21 (1.0.13)") that Play already has. */
export function playVersions(tracks: PlayTrack[], bundleCodes: number[]): { codes: number[]; names: string[] } {
  const releases = tracks.flatMap((track) => track.releases ?? []);
  return {
    codes: [...bundleCodes, ...releases.flatMap((release) => (release.versionCodes ?? []).map(Number))].filter(Number.isInteger),
    names: releases.flatMap((release) => release.name?.match(SEMVER) ?? []),
  };
}

export const nextVersionCode = (codes: number[]): number => Math.max(0, ...codes) + 1;

export function freeVersionName(name: string, taken: string[]): string {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(name);
  if (!parts) throw new Error(`versionName "${name}" is not X.Y.Z`);
  let patch = Number(parts[3]);
  while (taken.includes(`${parts[1]}.${parts[2]}.${patch}`)) patch += 1;
  return `${parts[1]}.${parts[2]}.${patch}`;
}

const single = (gradle: string, pattern: RegExp, what: string): RegExpExecArray => {
  const found = [...gradle.matchAll(pattern)];
  if (found.length !== 1) throw new Error(`build.gradle has ${found.length} ${what} lines, not one`);
  return found[0]!;
};

export const gradleVersionName = (gradle: string): string => single(gradle, VERSION_NAME, "versionName")[2]!;

export function setGradleVersion(gradle: string, code: number, name: string): string {
  single(gradle, VERSION_CODE, "versionCode");
  single(gradle, VERSION_NAME, "versionName");
  return gradle.replace(VERSION_CODE, `$1versionCode ${code}`).replace(VERSION_NAME, `$1versionName "${name}"`);
}

export function trackRelease(code: number, name: string, notes: { en: string; ko: string }): Release {
  return { name: `${code} (${name})`, versionCodes: [String(code)], status: "completed", releaseNotes: [{ language: "en-US", text: notes.en }, { language: "ko-KR", text: notes.ko }] };
}

async function accessToken(): Promise<string> {
  const account = JSON.parse(readFileSync(requiredEnv("PLAY_SERVICE_ACCOUNT_PATH"), "utf8")) as Record<string, unknown>;
  const [email, key] = [account["client_email"], account["private_key"]];
  if (typeof email !== "string" || typeof key !== "string") throw new Error("PLAY_SERVICE_ACCOUNT_JSON is not a service account key (client_email, private_key)");
  const tokenUri = typeof account["token_uri"] === "string" ? account["token_uri"] : "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt("RS256", key, { iss: email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: tokenUri, iat: now, exp: now + 3600 });
  const answer = await requestJson<{ access_token?: string }>(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!answer?.access_token) throw new Error("Google's token endpoint returned no access token");
  return answer.access_token;
}

function publisher(token: string) {
  return async <T>(path: string, method = "GET", body?: unknown): Promise<T | null> => requestJson<T>(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function newEdit(play: ReturnType<typeof publisher>): Promise<string> {
  const edit = await play<{ id?: string }>("/edits", "POST", {});
  if (!edit?.id) throw new Error("Google Play opened no edit");
  return edit.id;
}

async function version(gradlePath: string): Promise<void> {
  const play = publisher(await accessToken());
  const edit = await newEdit(play);
  const tracks = (await play<{ tracks?: PlayTrack[] }>(`/edits/${edit}/tracks`))?.tracks ?? [];
  const bundles = (await play<{ bundles?: { versionCode: number }[] }>(`/edits/${edit}/bundles`))?.bundles ?? [];
  await play(`/edits/${edit}`, "DELETE");
  const { codes, names } = playVersions(tracks, bundles.map((bundle) => bundle.versionCode));
  const gradle = readFileSync(gradlePath, "utf8");
  const code = process.env["VERSION_CODE"] ? Number(process.env["VERSION_CODE"]) : nextVersionCode(codes);
  if (codes.includes(code)) throw new Error(`versionCode ${code} is already on Google Play: pass a higher version_code, or none`);
  const name = process.env["VERSION_NAME"] || freeVersionName(gradleVersionName(gradle), names);
  writeFileSync(gradlePath, setGradleVersion(gradle, code, name));
  console.log(`versionCode ${code}, versionName ${name} (Play has codes up to ${Math.max(0, ...codes)})`);
  writeOutputs({ version_code: String(code), version_name: name });
}

async function upload(aab: string): Promise<void> {
  const code = Number(requiredEnv("VERSION_CODE"));
  const name = requiredEnv("VERSION_NAME");
  const track = requiredEnv("TRACK");
  if (!(TRACKS as readonly string[]).includes(track)) throw new Error(`TRACK must be one of ${TRACKS.join(", ")}, not ${track}`);
  const token = await accessToken();
  const play = publisher(token);
  const edit = await newEdit(play);
  const bundle = await requestJson<{ versionCode?: number }>(`${UPLOAD}/edits/${edit}/bundles?uploadType=media`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
    body: Bun.file(aab),
    timeoutMs: 15 * 60_000,
  });
  if (bundle?.versionCode !== code) throw new Error(`Google Play read versionCode ${bundle?.versionCode} from ${aab}, not ${code}`);
  const release = trackRelease(code, name, { en: requiredEnv("RELEASE_NOTES"), ko: requiredEnv("RELEASE_NOTES_KO") });
  await play(`/edits/${edit}/tracks/${track}`, "PUT", { track, releases: [release] });
  await play(`/edits/${edit}:commit`, "POST");
  console.log(`Released ${release.name} on the ${track} track of ${PACKAGE}`);
}

if (import.meta.main) {
  const [command, path] = process.argv.slice(2);
  if (command === "version" && path) await version(path);
  else if (command === "upload" && path) await upload(path);
  else throw new Error("Usage: bun scripts/google-play.ts version <build.gradle> | upload <app-release.aab>");
}
