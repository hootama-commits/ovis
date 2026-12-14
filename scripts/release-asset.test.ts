import { expect, test } from "bun:test";
import { releaseAsset, ReleaseAssetMissing } from "./release-asset.ts";

const source = "https://github.com/example/project/releases/download/v1/host.zip";
const tagPath = "/repos/example/project/releases/tags/v1";
const assetPath = "/repos/example/project/releases/assets/42";
const downloadPath = "/example/project/releases/download/v1/host.zip";
const token = "fixture-api-token";

type Seen = [string, string | null];
/** github.com, api.github.com and the storage host, each a local server that records the path and Authorization it got */
function standIn({ anonymous, api, storage = () => new Response("archive") }: {
  anonymous: (request: Request) => Response; api?: (request: Request) => Response; storage?: (request: Request) => Response;
}) {
  const seen = { anonymous: [] as Seen[], api: [] as Seen[], storage: [] as Seen[] };
  const serve = (into: Seen[], answer: (request: Request) => Response) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    into.push([new URL(request.url).pathname, request.headers.get("authorization")]);
    return answer(request);
  } });
  const servers = {
    "github.com": serve(seen.anonymous, anonymous),
    "api.github.com": serve(seen.api, api ?? (() => new Response(null, { status: 500 }))),
    storage: serve(seen.storage, storage),
  };
  const lines: string[] = [];
  return {
    seen, lines, log: (line: string) => lines.push(line),
    get(url: URL, init: RequestInit) {
      const server = url.hostname === "github.com" ? servers["github.com"] : url.hostname === "api.github.com" ? servers["api.github.com"] : servers.storage;
      return fetch(new URL(`${url.pathname}${url.search}`, server.url), init);
    },
    [Symbol.dispose]() { for (const server of Object.values(servers)) void server.stop(true); },
  };
}
const apiServes = (request: Request): Response => {
  const path = new URL(request.url).pathname;
  if (path === tagPath) return Response.json({ assets: [{ name: "other.zip", id: 41 }, { name: "host.zip", id: 42 }] });
  if (path === assetPath) return Response.redirect("https://objects.githubusercontent.com/archive?signature=fixture", 302);
  return new Response(null, { status: 404 });
};

test("downloads from the ordinary URL first, and asks the API nothing when that answers", async () => {
  using fixture = standIn({ anonymous: () => new Response("archive"), api: apiServes });
  const response = await releaseAsset(source, { token, get: fixture.get, log: fixture.log });
  expect(await response.text()).toBe("archive");
  expect(fixture.seen).toEqual({ anonymous: [[downloadPath, null]], api: [], storage: [] });
  expect(fixture.lines).toEqual([]);
});

test("takes a refused download through the API with the job token, which never reaches the storage host, and says so", async () => {
  using fixture = standIn({ anonymous: () => new Response(null, { status: 403 }), api: apiServes });
  const response = await releaseAsset(source, { token, get: fixture.get, log: fixture.log });
  expect(await response.text()).toBe("archive");
  expect(fixture.seen).toEqual({
    anonymous: [[downloadPath, null]],
    api: [[tagPath, `Bearer ${token}`], [assetPath, `Bearer ${token}`]],
    storage: [["/archive", null]],
  });
  expect(fixture.lines).toEqual(["github.com: HTTP 403 on the release download; fetched it through api.github.com with the job token instead"]);
});

test("fails with both statuses and the rate limit when the token is refused too, and never logs the token", async () => {
  using fixture = standIn({
    anonymous: () => new Response(null, { status: 403 }),
    api: () => new Response(`do not log ${token}`, { status: 401, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1765400000" } }),
  });
  const failed = releaseAsset(source, { token, get: fixture.get, log: fixture.log });
  await expect(failed).rejects.toThrow("github.com: HTTP 403, then api.github.com: HTTP 401 (rate limit remaining 0, reset 1765400000) while fetching a release asset");
  await failed.catch((error: Error) => expect(error.message).not.toContain(token));
  expect(fixture.seen.storage).toEqual([]);
  expect(fixture.lines).toEqual([]);
});

test("fails at once on a 404, without the token: there is no such asset", async () => {
  using fixture = standIn({ anonymous: () => new Response(null, { status: 404 }), api: apiServes });
  const failed = releaseAsset(source, { token, get: fixture.get });
  await expect(failed).rejects.toBeInstanceOf(ReleaseAssetMissing);
  await expect(failed).rejects.toThrow("github.com: HTTP 404 while fetching a release asset");
  expect(fixture.seen.api).toEqual([]);
});

test("reports a refused storage download behind the API without its signed URL", async () => {
  using fixture = standIn({ anonymous: () => new Response(null, { status: 503 }), api: apiServes, storage: () => new Response(null, { status: 403 }) });
  await expect(releaseAsset(source, { token, get: fixture.get })).rejects.toThrow("github.com: HTTP 503, then objects.githubusercontent.com: HTTP 403 while fetching a release asset");
});

test("follows a relative redirect from the asset endpoint, still without the token", async () => {
  using fixture = standIn({
    anonymous: () => new Response(null, { status: 403 }),
    api: (request) => {
      const path = new URL(request.url).pathname;
      if (path === tagPath) return Response.json({ assets: [{ name: "host.zip", id: 42 }] });
      if (path === assetPath) return new Response(null, { status: 302, headers: { location: "/stored/archive" } });
      return new Response("archive");
    },
  });
  const response = await releaseAsset(source, { token, get: fixture.get });
  expect(await response.text()).toBe("archive");
  expect(fixture.seen.api).toEqual([[tagPath, `Bearer ${token}`], [assetPath, `Bearer ${token}`], ["/stored/archive", null]]);
});

test("without a token, a refused download fails with its status and asks the API nothing", async () => {
  using fixture = standIn({ anonymous: () => new Response(null, { status: 403 }), api: apiServes });
  await expect(releaseAsset(source, { token: "", get: fixture.get })).rejects.toThrow("github.com: HTTP 403 while fetching a release asset");
  expect(fixture.seen.api).toEqual([]);
});

test("limits the wait for an answer, never the body that follows it: a slow download of a big file still arrives", async () => {
  // time is what is under test here: the answer comes at once and the body after the 50 ms limit
  using fixture = standIn({ anonymous: () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("arch")); setTimeout(() => { controller.enqueue(new TextEncoder().encode("ive")); controller.close(); }, 200); },
  })), api: apiServes });
  const response = await releaseAsset(source, { token, get: fixture.get, anonymousMs: 50 });
  expect(await response.text()).toBe("archive");
  expect(fixture.seen.api).toEqual([]);
});

test("takes the token route when the ordinary URL gives no answer in time", async () => {
  using fixture = standIn({ anonymous: () => new Promise<Response>(() => {}) as unknown as Response, api: apiServes });
  const response = await releaseAsset(source, { token, get: fixture.get, log: fixture.log, anonymousMs: 50 });
  expect(await response.text()).toBe("archive");
  expect(fixture.lines).toEqual(["github.com: release request failed before an HTTP response on the release download; fetched it through api.github.com with the job token instead"]);
});

test("tries nothing more once the caller's own deadline has passed", async () => {
  using fixture = standIn({ anonymous: () => new Response("archive"), api: apiServes });
  await expect(releaseAsset(source, { token, get: fixture.get, signal: AbortSignal.abort() })).rejects.toThrow("github.com: release request failed before an HTTP response while fetching a release asset");
  expect(fixture.seen.api).toEqual([]);
});

test("fails an answer that is no refusal (401, 410) with its status, without the token", async () => {
  for (const status of [401, 410]) {
    using fixture = standIn({ anonymous: () => new Response(null, { status }), api: apiServes });
    await expect(releaseAsset(source, { token, get: fixture.get })).rejects.toThrow(`github.com: HTTP ${status} while fetching a release asset`);
    expect(fixture.seen.api).toEqual([]);
  }
});

test("does not authenticate with a token a person keeps in their shell", () => {
  const script = new URL("./release-asset.ts", import.meta.url).href;
  const result = Bun.spawnSync([process.execPath, "-e", `
    import { releaseAsset } from ${JSON.stringify(script)};
    await releaseAsset(${JSON.stringify(source)}, { get: async (url) => {
      console.log(url.host);
      return new Response(null, { status: 403 });
    } });
  `], { env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString().trim()).toBe("github.com");
  expect(result.stderr.toString()).toContain("github.com: HTTP 403");
});
