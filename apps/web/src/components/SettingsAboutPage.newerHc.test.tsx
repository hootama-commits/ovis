import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import type { HerdrCoreFacts, HerdrRuntimeFacts } from "../../../../packages/protocol/machines.ts";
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

const facts: HerdrRuntimeFacts = { serving: "herdr-core", source: "detected", tui: { installed: false, running: false }, app_installed: true, switch_to: null, locked: "desktop" };

async function shown(core: HerdrCoreFacts): Promise<{ notice: string | null; buttons: number }> {
  await page.render(
    <SettingsProvider>
      <RuntimeFacts version="0.1.18" runtime="herdr-core" core={core} facts={facts} bootId={null} onOpenPane={() => {}} />
    </SettingsProvider>,
  );
  return { notice: page.container.querySelector("[data-newer-hc]")?.textContent ?? null, buttons: page.container.querySelectorAll("button").length };
}

test("says quietly that a newer engine waits for the next start, with nothing to press", async () => {
  const without = await shown({ version: "0.1.23", session: "ovis", running: true });
  const waiting = await shown({ version: "0.1.23", session: "ovis", running: true, newer_waiting: true });
  expect(without.notice).toBeNull();
  expect(waiting).toEqual({ notice: "A newer terminal engine is installed; it will be used the next time the engine starts.", buttons: without.buttons });
});
