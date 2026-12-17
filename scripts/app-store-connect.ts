/**
 * App Store Connect for .github/workflows/ios-testflight.yml (apps/mobile/store/ios.md), as the API key in ASC_KEY_P8
 * (raw PEM or base64), ASC_KEY_ID and ASC_ISSUER_ID:
 *   prepare  before the archive: refuses a version already on the App Store, picks the build number (APP_BUILD, else one
 *            above the highest build uploaded), and writes the active App Store profiles of sh.ovis.app and
 *            sh.ovis.app.notifications that hold the certificate in DIST_CERT_PEM to PROFILE_DIR.
 *   submit   after the upload: waits for the build to be valid, attaches it to the version with RELEASE_NOTES (Korean
 *            localizations: RELEASE_NOTES_KO) and sends that version to App Review, released once approved.
 */
import { X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requestJson, requiredEnv, signJwt, writeOutputs } from "./store-api.ts";

export const APP_BUNDLE_ID = "sh.ovis.app";
export const NOTIFICATIONS_BUNDLE_ID = "sh.ovis.app.notifications";
const API = "https://api.appstoreconnect.apple.com";
/** App Store version states in which the version can still take a build and be submitted. */
const EDITABLE = new Set(["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED", "INVALID_BINARY", "READY_FOR_REVIEW"]);

type Ref = { id: string; type: string };
interface Resource { id: string; type: string; attributes?: Record<string, unknown>; relationships?: Record<string, { data?: Ref | Ref[] | null }> }
interface Page { data: Resource | Resource[]; included?: Resource[]; links?: { next?: string } }

export interface Profile { name: string; uuid: string; content: string; expires: string; bundleId: string; serials: string[] }
export interface VersionState { id: string; versionString: string; appStoreState?: string | undefined; appVersionState?: string | undefined }

const text = (resource: Resource | undefined, key: string): string | undefined => {
  const value = resource?.attributes?.[key];
  return typeof value === "string" ? value : undefined;
};
const refs = (resource: Resource, key: string): Ref[] => [resource.relationships?.[key]?.data ?? []].flat();
const serialOf = (serial: string): string => serial.replace(/^0+/, "").toUpperCase();
const query = (params: Record<string, string>): string => new URLSearchParams(params).toString();

/** The newest active App Store profile for `bundleId` that holds the certificate with `serial`. */
export function pickProfile(profiles: Profile[], bundleId: string, serial: string): Profile {
  const matching = profiles.filter((profile) => profile.bundleId === bundleId && profile.serials.map(serialOf).includes(serialOf(serial)));
  const newest = matching.sort((a, b) => b.expires.localeCompare(a.expires))[0];
  if (!newest) throw new Error(`No active IOS_APP_STORE profile for ${bundleId} holds the distribution certificate ${serial}: create one in the Apple Developer portal with that certificate`);
  return newest;
}

export function nextBuildNumber(uploaded: string[]): number {
  return Math.max(0, ...uploaded.filter((version) => /^\d+$/.test(version)).map(Number)) + 1;
}

export const isLive = (version: VersionState): boolean => version.appStoreState === "READY_FOR_SALE" || version.appVersionState === "READY_FOR_DISTRIBUTION";
export const isEditable = (version: VersionState): boolean => EDITABLE.has(version.appVersionState ?? version.appStoreState ?? "");

export const whatsNew = (locale: string, notes: { en: string; ko: string }): string => (locale.toLowerCase().startsWith("ko") ? notes.ko : notes.en);

function keyPem(): string {
  const raw = requiredEnv("ASC_KEY_P8");
  const pem = raw.includes("BEGIN PRIVATE KEY") ? raw : Buffer.from(raw, "base64").toString("utf8");
  if (!pem.includes("BEGIN PRIVATE KEY")) throw new Error("ASC_KEY_P8 is neither a PEM private key nor its base64");
  return pem;
}

async function asc(path: string, method = "GET", body?: unknown): Promise<Page | null> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = signJwt("ES256", keyPem(), { iss: requiredEnv("ASC_ISSUER_ID"), iat: now, exp: now + 600, aud: "appstoreconnect-v1" }, { kid: requiredEnv("ASC_KEY_ID") });
  return requestJson<Page>(path.startsWith("https://") ? path : `${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function list(path: string): Promise<{ data: Resource[]; included: Resource[] }> {
  const data: Resource[] = [];
  const included: Resource[] = [];
  for (let next: string | undefined = path; next !== undefined;) {
    const page: Page | null = await asc(next);
    data.push(...[page?.data ?? []].flat());
    included.push(...(page?.included ?? []));
    next = page?.links?.next;
  }
  return { data, included };
}

async function one(path: string, method: string, body: unknown): Promise<Resource> {
  const page = await asc(path, method, body);
  const resource = page && !Array.isArray(page.data) ? page.data : undefined;
  if (!resource) throw new Error(`${method} ${path} returned no resource`);
  return resource;
}

async function appId(): Promise<string> {
  const { data } = await list(`/v1/apps?${query({ "filter[bundleId]": APP_BUNDLE_ID, limit: "1" })}`);
  const id = data.find((app) => text(app, "bundleId") === APP_BUNDLE_ID)?.id;
  if (!id) throw new Error(`No App Store Connect app found for bundleId ${APP_BUNDLE_ID}`);
  return id;
}

async function versions(app: string): Promise<VersionState[]> {
  const { data } = await list(`/v1/apps/${app}/appStoreVersions?${query({ "filter[platform]": "IOS", "fields[appStoreVersions]": "versionString,appStoreState,appVersionState", limit: "200" })}`);
  return data.map((version) => ({ id: version.id, versionString: text(version, "versionString") ?? "", appStoreState: text(version, "appStoreState"), appVersionState: text(version, "appVersionState") }));
}

async function profiles(): Promise<Profile[]> {
  const { data, included } = await list(`/v1/profiles?${query({
    "filter[profileType]": "IOS_APP_STORE",
    "filter[profileState]": "ACTIVE",
    include: "bundleId,certificates",
    "fields[profiles]": "name,uuid,profileContent,expirationDate,bundleId,certificates",
    "fields[bundleIds]": "identifier",
    "fields[certificates]": "serialNumber",
    "limit[certificates]": "50",
    limit: "200",
  })}`);
  const find = (ref: Ref): Resource | undefined => included.find((resource) => resource.type === ref.type && resource.id === ref.id);
  return data.map((profile) => ({
    name: text(profile, "name") ?? "",
    uuid: text(profile, "uuid") ?? "",
    content: text(profile, "profileContent") ?? "",
    expires: text(profile, "expirationDate") ?? "",
    bundleId: text(find(refs(profile, "bundleId")[0] ?? { id: "", type: "" }), "identifier") ?? "",
    serials: refs(profile, "certificates").flatMap((ref) => text(find(ref), "serialNumber") ?? []),
  }));
}

async function prepare(): Promise<void> {
  const version = requiredEnv("APP_VERSION");
  const requested = process.env["APP_BUILD"] ?? "";
  const certificates = readFileSync(requiredEnv("DIST_CERT_PEM"), "utf8").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (certificates.length !== 1) throw new Error(`IOS_DIST_CERT_P12 must hold one distribution certificate, not ${certificates.length}`);
  const serial = new X509Certificate(certificates[0]!).serialNumber;
  const app = await appId();
  if ((await versions(app)).some((candidate) => candidate.versionString === version && isLive(candidate))) {
    throw new Error(`Version ${version} is already on the App Store: pass a higher version input or raise MARKETING_VERSION`);
  }
  let build: number;
  if (requested === "") {
    build = nextBuildNumber((await list(`/v1/builds?${query({ "filter[app]": app, "fields[builds]": "version", limit: "200" })}`)).data.map((candidate) => text(candidate, "version") ?? ""));
  } else {
    const taken = await list(`/v1/builds?${query({ "filter[app]": app, "filter[preReleaseVersion.platform]": "IOS", "filter[preReleaseVersion.version]": version, "filter[version]": requested, limit: "1" })}`);
    if (taken.data.length > 0) throw new Error(`Build ${version} (${requested}) already exists on App Store Connect: pass a higher build_number, or none`);
    build = Number(requested);
  }
  const available = await profiles();
  const dir = requiredEnv("PROFILE_DIR");
  mkdirSync(dir, { recursive: true });
  const picked = [APP_BUNDLE_ID, NOTIFICATIONS_BUNDLE_ID].map((bundleId) => pickProfile(available, bundleId, serial));
  for (const profile of picked) writeFileSync(join(dir, `${profile.uuid}.mobileprovision`), Buffer.from(profile.content, "base64"), { mode: 0o600 });
  console.log(`Build ${version} (${build}); profiles ${picked.map((profile) => `"${profile.name}"`).join(" and ")}`);
  writeOutputs({ build_number: String(build), app_profile: picked[0]!.name, notifications_profile: picked[1]!.name });
}

async function validBuild(app: string, version: string, build: string, deadline: number): Promise<Resource> {
  const path = `/v1/builds?${query({ "filter[app]": app, "filter[version]": build, "filter[preReleaseVersion.version]": version, "filter[preReleaseVersion.platform]": "IOS", limit: "1" })}`;
  while (Date.now() < deadline) {
    const found = (await list(path)).data[0];
    const state = text(found, "processingState");
    if (found && state === "VALID") return found;
    if (state === "FAILED" || state === "INVALID") throw new Error(`Build ${version} (${build}) is ${state} on App Store Connect`);
    console.log(`Build ${version} (${build}) is ${state ?? "not on App Store Connect yet"}; asking again in 30 s`);
    await Bun.sleep(30_000);
  }
  throw new Error(`Build ${version} (${build}) was not valid in time`);
}

async function editableVersion(app: string, version: string): Promise<string> {
  const all = await versions(app);
  const same = all.find((candidate) => candidate.versionString === version);
  const attributes = { versionString: version, releaseType: "AFTER_APPROVAL" };
  if (same && !isEditable(same)) throw new Error(`Version ${version} is ${same.appVersionState ?? same.appStoreState}, so it takes no new build`);
  const reused = same ?? all.find(isEditable);
  if (reused) return (await one(`/v1/appStoreVersions/${reused.id}`, "PATCH", { data: { type: "appStoreVersions", id: reused.id, attributes } })).id;
  return (await one("/v1/appStoreVersions", "POST", { data: { type: "appStoreVersions", attributes: { ...attributes, platform: "IOS" }, relationships: { app: { data: { type: "apps", id: app } } } } })).id;
}

async function submit(): Promise<void> {
  const version = requiredEnv("APP_VERSION");
  const build = requiredEnv("APP_BUILD");
  const notes = { en: requiredEnv("RELEASE_NOTES"), ko: requiredEnv("RELEASE_NOTES_KO") };
  const app = await appId();
  const found = await validBuild(app, version, build, Date.now() + Number(process.env["WAIT_MINUTES"] ?? "60") * 60_000);
  if (found.attributes?.["usesNonExemptEncryption"] == null) {
    await asc(`/v1/builds/${found.id}`, "PATCH", { data: { type: "builds", id: found.id, attributes: { usesNonExemptEncryption: false } } });
  }
  const versionId = await editableVersion(app, version);
  const localizations = await list(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?${query({ "fields[appStoreVersionLocalizations]": "locale", limit: "200" })}`);
  for (const localization of localizations.data) {
    await asc(`/v1/appStoreVersionLocalizations/${localization.id}`, "PATCH", { data: { type: "appStoreVersionLocalizations", id: localization.id, attributes: { whatsNew: whatsNew(text(localization, "locale") ?? "", notes) } } });
  }
  await asc(`/v1/appStoreVersions/${versionId}/relationships/build`, "PATCH", { data: { type: "builds", id: found.id } });
  const open = (await list(`/v1/reviewSubmissions?${query({ "filter[app]": app, "filter[platform]": "IOS", "filter[state]": "READY_FOR_REVIEW", limit: "1" })}`)).data[0];
  const submission = open ?? await one("/v1/reviewSubmissions", "POST", { data: { type: "reviewSubmissions", attributes: { platform: "IOS" }, relationships: { app: { data: { type: "apps", id: app } } } } });
  const items = await list(`/v1/reviewSubmissions/${submission.id}/items?${query({ "fields[reviewSubmissionItems]": "appStoreVersion", limit: "200" })}`);
  if (!items.data.some((item) => refs(item, "appStoreVersion").some((ref) => ref.id === versionId))) {
    await one("/v1/reviewSubmissionItems", "POST", { data: { type: "reviewSubmissionItems", relationships: { reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } }, appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } } } });
  }
  await one(`/v1/reviewSubmissions/${submission.id}`, "PATCH", { data: { type: "reviewSubmissions", id: submission.id, attributes: { submitted: true } } });
  console.log(`Submitted ${version} (${build}) for App Review (review submission ${submission.id}); it is released once approved`);
}

if (import.meta.main) {
  const command = process.argv[2];
  if (command === "prepare") await prepare();
  else if (command === "submit") await submit();
  else throw new Error(`Usage: bun scripts/app-store-connect.ts prepare|submit (got ${command ?? "nothing"})`);
}
