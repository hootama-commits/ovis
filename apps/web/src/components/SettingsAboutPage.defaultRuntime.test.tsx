import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import type { HerdrRuntimeFacts } from "../../../../packages/protocol/machines.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { RuntimeFacts } from "./SettingsAboutPage.tsx";

let page: Page;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
beforeEach(() => {
  page = openPage();
  // no bridge health and no move plan: the rows come from the facts given
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(null, { status: 503 }), { preconnect: () => {} }));
});
afterEach(async () => {
  await page.close();
  fetchSpy.mockRestore();
});

const facts = (change: Partial<HerdrRuntimeFacts>): HerdrRuntimeFacts => ({ serving: "herdr", source: "detected", tui: { installed: true, running: true }, app_installed: false, switch_to: "herdr-core", locked: null, ...change });

async function defaultsShown(given: HerdrRuntimeFacts): Promise<(string | null)[]> {
  await page.render(
    <SettingsProvider>
      <RuntimeFacts version="0.5.16" runtime={given.serving} core={{ version: "0.1.23", session: "test", running: false }} facts={given} bootId={null} onOpenPane={() => {}} />
    </SettingsProvider>,
  );
  // a marked tag that shows nothing counts as no tag
  return [...page.container.querySelectorAll("[data-default-runtime]")].map((element) => element.textContent === "" ? null : element.getAttribute("data-default-runtime"));
}

test("tags as the default the runtime the server says it picks by itself on this PC", async () => {
  expect(await defaultsShown(facts({ default_runtime: "herdr" }))).toEqual(["herdr"]);
  expect(await defaultsShown(facts({ serving: "herdr-core", switch_to: "herdr", default_runtime: "herdr-core" }))).toEqual(["herdr-core"]);
  // a saved choice serves herdr-core on a PC whose facts pick herdr
  expect(await defaultsShown(facts({ serving: "herdr-core", source: "saved", switch_to: "herdr", default_runtime: "herdr" }))).toEqual(["herdr"]);
});

test("tags no runtime as the default for an older server that does not say which it picks", async () => {
  expect(await defaultsShown(facts({}))).toEqual([]);
});
