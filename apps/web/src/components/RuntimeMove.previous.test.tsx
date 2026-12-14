import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";

import type { HerdrCoreFacts, HerdrRuntimeFacts } from "../../../../packages/protocol/machines.ts";
import type { MovePlanResponse } from "../../../../packages/protocol/runtime-move.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { RuntimeFacts } from "./SettingsAboutPage.tsx";

const facts: HerdrRuntimeFacts = { serving: "herdr", source: "detected", tui: { installed: true, running: true }, app_installed: false, switch_to: "herdr-core", locked: null };
const CORE: HerdrCoreFacts = { version: "0.1.23", session: "default", running: false };
const plan = { workspaces: [], panes: [], ready: true, revision: "r" };
const withRunning: MovePlanResponse = { available: true, plan, status: { state: "idle" }, previous: { checked: true, shells: 0, running: [{ command: "sleep", cwd: "/w/one" }], others: 0 } };
const nothingLeft: MovePlanResponse = { available: true, plan, status: { state: "idle" } };

let page: Page;
let answers: MovePlanResponse[];
/** how many times the plan was read */
let reads = 0;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
let intervalSpy: ReturnType<typeof spyOn<typeof globalThis, "setInterval">>;
let clearSpy: ReturnType<typeof spyOn<typeof globalThis, "clearInterval">>;
/** the repeating timers the page asked for: held here, and run by the test itself */
let polls: { id: number; ms: number | undefined; run: () => void }[];
const cleared: unknown[] = [];

beforeEach(() => {
  page = openPage();
  answers = [];
  reads = 0;
  polls = [];
  cleared.length = 0;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
    if (url.pathname === "/api/health") return Response.json({ herdr_runtime: facts, web_ui: { boot_id: "boot-1" } });
    if (url.pathname === "/api/runtime/move") { reads++; return Response.json(answers.length > 1 ? answers.shift() : answers[0]); }
    return new Response(null, { status: 503 });
  }, { preconnect: () => {} }));
  intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms?: number) => {
    const id = 1000 + polls.length;
    polls.push({ id, ms, run });
    return id;
  }) as unknown as typeof setInterval);
  clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((id: unknown) => { cleared.push(id); }) as typeof clearInterval);
});
afterEach(async () => {
  await page.close();
  fetchSpy.mockRestore();
  intervalSpy.mockRestore();
  clearSpy.mockRestore();
});

/** lets the answers the page asked for arrive, a bounded number of turns, until `shown` holds */
async function until(shown: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !shown(); turn++) await act(async () => { await Promise.resolve(); });
  expect(shown()).toBe(true);
}
const text = (): string => page.container.textContent ?? "";
const coreRow = () => [...page.container.querySelectorAll(".settings-row")].find((element) => element.querySelector(".settings-label")?.textContent === "herdr-core");
const moveButton = () => [...coreRow()?.querySelectorAll<HTMLButtonElement>("button.btn") ?? []].find((button) => button.textContent === "Move…") ?? null;
const render = () => page.render(<SettingsProvider>
  <RuntimeFacts version="0.48.0" runtime="herdr" core={CORE} facts={facts} bootId="boot-1" onOpenPane={() => {}} />
</SettingsProvider>);
const EARLIER = "An earlier move left one terminal running on herdr-core";

test("reads the plan again while the herdr-core row lists an earlier move's terminals, and offers the move once nothing is left, without a remount", async () => {
  answers = [withRunning, nothingLeft];
  await render();
  await until(() => text().includes(EARLIER));
  expect(moveButton()?.disabled).toBe(true);
  // the row has no End for a program it leaves alone: only reading the plan again can show it is gone
  const poll = polls.find((entry) => entry.ms === 2000);
  expect(poll).toBeDefined();
  await act(async () => { poll!.run(); });
  await until(() => moveButton()?.disabled === false);
  expect(text()).not.toContain("An earlier move left");
  // gone from the page, it reads no more
  await page.render(<SettingsProvider>{null}</SettingsProvider>);
  expect(cleared).toContain(poll!.id);
});

test("lays the row's condition out below its head, the whole row wide, never in a column beside its actions", async () => {
  answers = [withRunning];
  await render();
  await until(() => text().includes(EARLIER));
  const row = coreRow()!;
  const lead = row.querySelector(".runtime-move-previous-lead")!;
  const condition = lead.closest(".settings-row-condition");
  expect(condition !== null && condition.parentElement === row).toBe(true);
  expect(lead.closest(".settings-row-text")).toBeNull();
  // the head stays label, fact and actions; the condition comes after all of them
  expect(row.lastElementChild === condition).toBe(true);
});

test("keeps the move held while the plan read again still lists an earlier move's terminals", async () => {
  answers = [withRunning];
  await render();
  await until(() => text().includes(EARLIER));
  const poll = polls.find((entry) => entry.ms === 2000);
  expect(poll).toBeDefined();
  await act(async () => { poll!.run(); });
  await until(() => reads >= 2);
  expect(text()).toContain(EARLIER);
  expect(moveButton()?.disabled).toBe(true);
});
