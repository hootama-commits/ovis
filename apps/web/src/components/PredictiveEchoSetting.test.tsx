import { afterEach, beforeEach, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { predictionStatus } from "../lib/predictionStatus.ts";
import type { PredictStatus } from "../lib/terminalInput/predict.ts";
import { PredictiveEchoSetting } from "./PredictiveEchoSetting.tsx";

let page: Page;
beforeEach(() => {
  page = openPage();
  // the experiment is Off unless chosen: a pause is told once it is on
  window.localStorage.setItem("ovis:terminal-predictive-echo", JSON.stringify("auto"));
});
afterEach(async () => {
  predictionStatus.set(null);
  await page.close();
});

const shown = (status: PredictStatus | null): string => {
  predictionStatus.set(status);
  return renderToStaticMarkup(createElement(SettingsProvider, null, createElement(PredictiveEchoSetting))).replace(/<[^>]*>/g, " ");
};

it("names the experiment, and says why typing is not shown early in the pane in use: another device, no line editor, a fast link", () => {
  expect(shown(null)).toContain("Predictive echo (experimental)");
  expect(shown("viewer")).toContain("Paused: another device is viewing this pane.");
  expect(shown("editor")).toContain("Paused: the program in this terminal is not a shell line editor with bracketed paste on.");
  expect(shown("fast")).toContain("Paused: the link to this PC is fast enough without it.");
  for (const status of ["active", "off", null] as const) expect(shown(status)).not.toContain("Paused");
});
