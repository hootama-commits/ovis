import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { appContext } from "./app-context.ts";
import { chromePath } from "./chrome-path.ts";

let js: string;
let browser: Browser;
let context: BrowserContext;
let page: Page;

// Keep the fixture build and browser launch outside the navigation deadlines, with their own bound: a hosted runner
// took about 10 s just to start Chrome (as the step2 upgrade tests bound theirs).
beforeAll(async () => {
  const { outputs: [bundle] } = await Bun.build({ entrypoints: ["./apps/web/src/lib/relay/shellRoute.ts"], target: "browser" });
  if (!bundle) throw new Error("No shell route bundle was built");
  js = await bundle.text();
  browser = await chromium.launch({ executablePath: chromePath(), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
}, 30_000);
beforeEach(async () => {
  context = await appContext(browser);
  page = await context.newPage();
});
afterEach(async () => { await context?.close(); });
afterAll(async () => { await browser?.close(); });

test("the browser carries a shell command across reload and returns to the list on Back", async () => {
  await page.route("https://fixture.test/**", (route) => {
    if (route.request().url().endsWith("/route.js")) return route.fulfill({ contentType: "text/javascript", body: js });
    return route.fulfill({ contentType: "text/html", body: `<button id="go">go</button><output></output><script type="module">
        import {shellRoute, setShellRoute, goToShell} from '/route.js';
        const draw = () => document.querySelector('output').textContent = JSON.stringify(shellRoute());
        window.addEventListener('pageshow', draw); window.addEventListener('popstate', draw);
        window.addEventListener('hashchange', () => document.body.dataset.fragment = location.hash);
        document.querySelector('button').onclick = () => {
          if (location.pathname !== '/') { goToShell(location.pathname + '#join', true); return; }
          setShellRoute({visited:true, launchedPc:'pc'});
          localStorage.clear(); sessionStorage.clear();
          goToShell('/s/pc/', false);
        };
        document.body.dataset.path = location.pathname; draw();
      </script>` });
  });
  await page.goto("https://fixture.test/");
  await page.locator("#go").click();
  await page.locator('body[data-path="/s/pc/"]').waitFor({ timeout: 3000 });
  expect(await page.evaluate(() => history.state.ovisRoute)).toEqual({ visited: true, launchedPc: "pc" });
  await page.locator("#go").click();
  await page.locator('body[data-fragment="#join"]').waitFor({ timeout: 3000 });
  await page.goBack();
  await page.waitForFunction(() => location.pathname === "/" && history.state?.ovisRoute?.visited === true, null, { timeout: 3000 });
  expect(new URL(page.url()).hash).toBe("#my-pcs");
  await page.reload();
  await page.locator('body[data-path="/"]').waitFor({ timeout: 3000 });
  expect(await page.evaluate(() => history.state.ovisRoute)).toEqual({ visited: true });
}, 15000);

test("Back and Forward between the list and the PC goToShell opened draw the page of the address they land on", async () => {
  const pc = "a".repeat(32);
  await page.route("https://fixture.test/**", (route) => {
    if (route.request().url().endsWith("/route.js")) return route.fulfill({ contentType: "text/javascript", body: js });
    return route.fulfill({ contentType: "text/html", body: `<button id="go">go</button><script type="module">
        import {goToShell, reloadOnForeignTraversal} from '/route.js';
        const drawn = /^\\/s\\/([0-9a-f]{32})\\//.exec(location.pathname)?.[1] ?? null;
        reloadOnForeignTraversal(() => drawn);
        window.addEventListener('popstate', () => history.replaceState(history.state, '', location.pathname + location.search + location.hash));
        document.body.dataset.path = location.pathname;
        document.querySelector('button').onclick = () => goToShell('/s/${pc}/', false);
      </script>` });
  });
  await page.goto("https://fixture.test/");
  await page.locator("#go").click();
  await page.locator(`body[data-path="/s/${pc}/"]`).waitFor({ timeout: 3000 });
  await page.goBack();
  await page.locator('body[data-path="/"]').waitFor({ timeout: 3000 });
  expect(new URL(page.url()).hash).toBe("#my-pcs");
  await page.goForward();
  await page.locator(`body[data-path="/s/${pc}/"]`).waitFor({ timeout: 3000 });
  await page.reload();
  await page.locator(`body[data-path="/s/${pc}/"]`).waitFor({ timeout: 3000 });
  await page.goBack();
  await page.locator('body[data-path="/"]').waitFor({ timeout: 3000 });
  expect(new URL(page.url()).pathname + new URL(page.url()).hash).toBe("/#my-pcs");
}, 20000);
