import { expect, test } from "bun:test";
import { resolveTheme } from "@pierre/diffs";
import { HIGHLIGHTER_OPTIONS, SOURCE_THEME } from "./sourceTheme.ts";

test("the source theme resolves to the app's colour variables and its heading rule", async () => {
  const theme = await resolveTheme(SOURCE_THEME, HIGHLIGHTER_OPTIONS.preferredHighlighter);
  const textmate = theme.textmate;
  const color = textmate?.settings.find((rule) => [rule.scope].flat().includes("markup.heading"))?.settings.foreground;
  const heading = color === undefined ? undefined : textmate?.colorReplacements?.[color] ?? color;
  expect({ fg: theme.fg, bg: theme.bg, heading }).toEqual({
    fg: "var(--herdr-code-foreground)",
    bg: "var(--herdr-code-background)",
    heading: "var(--herdr-code-token-link)",
  });
});
