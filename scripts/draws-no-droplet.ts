import type { BrowserContext } from "playwright-core";

/**
 * The demo's other agents finish or turn blocked at moments a script does not control, and each raises an alert
 * droplet over the top of the page, above an open dialog or drawer. It has taken a click meant for the Files dialog's
 * Changes tab (#4270), a wheel meant for the chat, and a held touch meant for a PC's name in the phone drawer, which
 * it then kept up for as long as the finger stayed down. Scripts with no check about droplets draw none: a sheet the
 * page adopts, not a style element, so the app's own document only and nothing its content policy reads.
 */
export async function drawsNoDroplet(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    if (window.top !== window) return;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(".droplet { visibility: hidden !important; }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
}
