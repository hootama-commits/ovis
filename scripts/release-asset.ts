const api = "https://api.github.com";
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
/** how long the anonymous try may wait for an answer before the job's token is tried, inside the caller's own deadline */
const ANONYMOUS_MS = 30_000;

export class ReleaseAssetMissing extends Error {}

type Get = (url: URL, init: RequestInit) => Promise<Response>;

// Keep the token out of the environment explicitly passed to children, but retain it for subsequent downloads.
// This does not hide the process's initial environment from other processes; the CI step is the boundary.
// A token in a person's shell must not change local anonymous downloads.
const inActions = process.env["GITHUB_ACTIONS"] === "true";
const jobToken = inActions ? process.env["GITHUB_TOKEN"] : undefined;
if (inActions) delete process.env["GITHUB_TOKEN"];

export const hasCiToken = (): boolean => Boolean(jobToken);

// The last refusal decides: a token refused after a 503 is not tried again.
export const isTransientReleaseAssetError = (error: unknown): boolean => error instanceof Error && !(error instanceof ReleaseAssetMissing)
  && /before an HTTP response|HTTP (?:408|429|5\d\d)\b/.test(error.message.split(", then ").at(-1) ?? "");

/** The answer's HTTP status, and the rate limit GitHub reports with a refusal (an empty quota reads like a permission error). */
function told(response: Response, target: URL): string {
  const host = response.redirected ? new URL(response.url).host : target.host;
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = response.headers.get("x-ratelimit-reset");
  const limit = remaining === null ? "" : ` (rate limit remaining ${remaining}${reset === null ? "" : `, reset ${reset}`})`;
  return `${host}: HTTP ${response.status}${limit}`;
}

/**
 * Downloads a GitHub release asset from its ordinary URL. Only when that is refused (403, 429, 5xx, or no answer in
 * time; never a 404, which means there is no such asset) and the job's token is there, it is downloaded through the
 * API with the token, which goes in an Authorization header to api.github.com alone: the API's redirect to the storage
 * host is followed as a new request without it. API calls stay to those rare refusals: the job token's hourly quota is
 * shared by the whole repository. A failure names each host and status, never the token or a signed storage URL.
 */
export async function releaseAsset(
  source: string,
  { token = jobToken, signal = AbortSignal.timeout(90_000), get = fetch, log = (line: string) => console.error(line), anonymousMs = ANONYMOUS_MS }: {
    token?: string; signal?: AbortSignal; get?: Get; log?: (line: string) => void; anonymousMs?: number;
  } = {},
): Promise<Response> {
  const url = new URL(source);
  const request = async (target: URL, init: RequestInit = {}, within: AbortSignal = signal): Promise<Response> => {
    try {
      return await get(target, { ...init, signal: within });
    } catch {
      // Fetch errors can contain the signed storage URL. Report only the host.
      throw new Error(`${target.host}: release request failed before an HTTP response`);
    }
  };
  let anonymous: Response | null = null;
  let refused: string;
  // the limit is on the answer only: once it came, the body may take the caller's whole deadline (a 30 MB binary on a slow link)
  const unanswered = new AbortController();
  const timer = setTimeout(() => unanswered.abort(), anonymousMs);
  try {
    anonymous = await request(url, {}, AbortSignal.any([signal, unanswered.signal]));
    if (anonymous.ok) return anonymous;
    refused = told(anonymous, url);
    void anonymous.body?.cancel();
  } catch (error) {
    refused = error instanceof Error ? error.message : `${url.host}: release request failed`;
  } finally {
    clearTimeout(timer);
  }
  const status = anonymous?.status;
  if (status === 404) throw new ReleaseAssetMissing(`${refused} while fetching a release asset`);
  const refusal = status === undefined || status === 403 || status === 429 || status >= 500;
  if (!refusal || !token || signal.aborted) throw new Error(`${refused} while fetching a release asset`);
  try {
    const response = await throughApi(url, token, request);
    log(`${refused} on the release download; fetched it through api.github.com with the job token instead`);
    return response;
  } catch (error) {
    const then = error instanceof Error ? error.message : "the API download failed";
    throw new Error(`${refused}, then ${then}`);
  }
}

async function throughApi(url: URL, token: string, request: (target: URL, init?: RequestInit) => Promise<Response>): Promise<Response> {
  const match = /^\/([\w.-]+\/[\w.-]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  const [, repo, tag, file] = match ?? [];
  if (url.origin !== "https://github.com" || !repo || !tag || !file) throw new Error(`${url.host}: not a GitHub release download URL`);
  const checked = (response: Response, target: URL): Response => {
    if (response.ok) return response;
    throw new Error(`${told(response, target)} while fetching a release asset`);
  };
  const metadata = new URL(`/repos/${repo}/releases/tags/${tag}`, api);
  const authenticated = (target: URL, accept: string) => request(target, {
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, Accept: accept },
  });
  const release = checked(await authenticated(metadata, "application/vnd.github+json"), metadata);
  let body: unknown;
  try {
    body = await release.json();
  } catch {
    throw new Error(`${metadata.host}: HTTP ${release.status} returned unreadable release metadata`);
  }
  if (!body || typeof body !== "object" || !("assets" in body) || !Array.isArray(body.assets)) {
    throw new Error(`${metadata.host}: HTTP ${release.status} returned invalid release metadata`);
  }
  const asset: unknown = body.assets.find((entry: unknown) => entry && typeof entry === "object"
    && "name" in entry && entry.name === decodeURIComponent(file));
  if (!asset || typeof asset !== "object" || !("id" in asset) || typeof asset.id !== "number" || !Number.isSafeInteger(asset.id) || asset.id <= 0) {
    throw new Error(`${metadata.host}: HTTP ${release.status}, the release lists no such asset`);
  }
  const endpoint = new URL(`/repos/${repo}/releases/assets/${asset.id}`, api);
  const response = await authenticated(endpoint, "application/octet-stream");
  if (!redirectStatuses.has(response.status)) return checked(response, endpoint);

  const location = response.headers.get("location");
  const storage = location && URL.parse(location, endpoint.href);
  if (!storage || storage.protocol !== "https:" || storage.username || storage.password) {
    throw new Error(`${endpoint.host}: HTTP ${response.status} returned an invalid release asset redirect`);
  }
  return checked(await request(storage), storage);
}

if (import.meta.main) {
  const [url, output, ...extra] = process.argv.slice(2);
  if (!url || extra.length) {
    console.error("Usage: bun ./scripts/release-asset.ts <release-download-url> [output-file]");
    process.exit(2);
  }
  // Three tries on no answer, 408, 429 or 5xx, as in the curl calls this replaced.
  for (let attempt = 1; ; attempt++) {
    try {
      const asset = await releaseAsset(url);
      if (output) await Bun.write(output, asset);
      else await Bun.write(Bun.stdout, asset);
      break;
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Release download failed");
      if (attempt < 3 && isTransientReleaseAssetError(error)) continue;
      process.exit(error instanceof ReleaseAssetMissing ? 3 : 1);
    }
  }
}
