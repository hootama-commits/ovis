import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Route } from "playwright-core";
import { appContext } from "./app-context.ts";
import { chromePath } from "./chrome-path.ts";
import { fulfillFromPages, loadPagesSite, type PagesSite } from "./pages-static.ts";

// skipped, not failed, on a machine with no browser to drive (the browser lane always has one)
const noBrowser = !existsSync(chromePath());
const STYLED = "rgb(1, 2, 3)";

let dir: string;
let site: PagesSite;
let browser: Browser;
/** Every fetch a route handler made, through route.fetch or the process's own fetch: none, as the site is answered here. */
let fetched: string[] = [];
/** What fulfillFromPages threw: none, as the relay scripts' whileOpen hands a throw on where an abort fails one request. */
let thrown: string[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ovis-pages-route-"));
  mkdirSync(join(dir, "assets"));
  mkdirSync(join(dir, "s", "pc"), { recursive: true });
  writeFileSync(join(dir, "index.html"), '<link rel="stylesheet" href="/assets/list.css"><script type="module" src="/assets/list.js"></script>');
  writeFileSync(join(dir, "assets", "list.css"), `[data-view] { color: ${STYLED} }`);
  writeFileSync(join(dir, "assets", "list.js"), "const view = document.createElement('div'); view.dataset.view = 'my-pcs'; view.textContent = 'My PCs'; document.body.append(view);");
  writeFileSync(join(dir, "s", "pc", "index.html"), '<div data-view="pc">PC</div>');
  writeFileSync(join(dir, "_redirects"), "/loop-a /loop-b 302\n/loop-b /loop-a 302\n/away //elsewhere.test/path 302\n");
  site = loadPagesSite(dir);
  if (!noBrowser) browser = await chromium.launch({ executablePath: chromePath(), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
}, 30_000);
beforeEach(() => {
  fetched = [];
  thrown = [];
  globalThis.fetch = Object.assign((input: RequestInfo | URL) => {
    fetched.push(`fetch ${String(input instanceof Request ? input.url : input)}`);
    return Promise.reject(new Error("a route handler fetched"));
  }, { preconnect: realFetch.preconnect });
});
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(async () => {
  await browser?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** `route` with its fetch refused at once and recorded, so an answer that proxies fails rather than racing a socket. */
function refusingFetch(route: Route): Route {
  return new Proxy(route, {
    get(target, key) {
      if (key === "fetch") {
        return (options?: { url?: string }) => {
          fetched.push(`route.fetch ${options?.url ?? target.request().url()}`);
          return Promise.reject(new Error("a route handler proxied"));
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A context whose hosted shell is answered by fulfillFromPages, and whose every other request is recorded and refused. */
async function hostedShell() {
  const context = await appContext(browser);
  const escaped: string[] = [];
  await context.route(/.*/, (route) => { escaped.push(route.request().url()); return route.abort(); });
  await context.route(/^https:\/\/app\.ovis\.sh\//, async (route) => {
    try { await fulfillFromPages(refusingFetch(route), site); } catch (error) { thrown.push(String(error)); await route.abort(); }
  });
  return { context, page: await context.newPage(), escaped };
}

test.skipIf(noBrowser)("every load of the hosted shell, the second too, is answered from the site in this process", async () => {
  const { context, page, escaped } = await hostedShell();
  try {
    for (const load of [() => page.goto("https://app.ovis.sh/"), () => page.reload()]) {
      await load();
      const view = page.locator('[data-view="my-pcs"]');
      await view.waitFor({ timeout: 5000 });
      expect(await view.evaluate((element) => getComputedStyle(element).color)).toBe(STYLED);
    }
    expect({ fetched, escaped, thrown }).toEqual({ fetched: [], escaped: [], thrown: [] });
  } finally {
    await context.close();
  }
}, 15000);

test.skipIf(noBrowser)("a redirect within the shell is followed in the route, so the browser never follows it to the real host", async () => {
  const { context, page, escaped } = await hostedShell();
  try {
    const response = await page.goto("https://app.ovis.sh/s/pc");
    expect(response?.status()).toBe(200);
    expect(response?.request().redirectedFrom()).toBeNull();
    await page.locator('[data-view="pc"]').waitFor({ timeout: 5000 });
    expect({ fetched, escaped, thrown }).toEqual({ fetched: [], escaped: [], thrown: [] });
  } finally {
    await context.close();
  }
}, 15000);

test.skipIf(noBrowser)("a redirect loop fails the request once past the limit, never waiting on it", async () => {
  const { context, page, escaped } = await hostedShell();
  try {
    const failed = page.waitForEvent("requestfailed");
    await page.goto("https://app.ovis.sh/loop-a").catch(() => {});
    expect((await failed).failure()?.errorText).toBe("net::ERR_FAILED");
    expect({ fetched, escaped, thrown }).toEqual({ fetched: [], escaped: [], thrown: [] });
  } finally {
    await context.close();
  }
}, 15000);

test.skipIf(noBrowser)("a protocol-relative Location is another origin, refused rather than served as this site", async () => {
  const { context, page, escaped } = await hostedShell();
  try {
    const failed = page.waitForEvent("requestfailed");
    await page.goto("https://app.ovis.sh/away").catch(() => {});
    expect((await failed).failure()?.errorText).toBe("net::ERR_BLOCKED_BY_CLIENT");
    expect({ fetched, escaped, thrown }).toEqual({ fetched: [], escaped: [], thrown: [] });
  } finally {
    await context.close();
  }
}, 15000);
