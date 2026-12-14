import { describe, expect, it, spyOn } from "bun:test";
import { createElement } from "react";

import * as i18n from "./i18n.ts";
import { openPage } from "./page.fixture.ts";
import { SettingsProvider } from "./settings.ts";
import { SETTINGS_STORAGE_KEY } from "./themeBoot.ts";

describe("a page", () => {
  // the settings set the language `t()` reads outside a component as they render (settings.ts); a page that leaves it
  // changed would show the next test file in the same bun process another language
  it("puts back the language it opened in, once its settings chose another", async () => {
    const incoming = i18n.currentLanguage();
    i18n.setCurrentLanguage("ja");
    try {
      const page = openPage();
      const loaded = spyOn(i18n, "languageLoaded").mockReturnValue(true);
      page.window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ language: "ko" }));
      const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: page.window.localStorage });
      try {
        await page.render(createElement(SettingsProvider, null));
        expect(i18n.currentLanguage()).toBe("ko");
      } finally {
        loaded.mockRestore();
        if (storage) Object.defineProperty(globalThis, "localStorage", storage);
        else Reflect.deleteProperty(globalThis, "localStorage");
        await page.close();
      }
      expect(i18n.currentLanguage()).toBe("ja");
    } finally {
      i18n.setCurrentLanguage(incoming);
    }
  });
});
