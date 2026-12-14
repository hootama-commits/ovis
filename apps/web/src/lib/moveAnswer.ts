/**
 * The one-time move suggestion's answer on its way to the PC that served the page (POST /api/runtime/move-suggestion):
 * kept in this tab's session storage under that PC's relay id until the PC takes it, so a reload in the same tab sends
 * it again, and another PC's page under the same origin never reads it as its own. A PC with no relay id ("") has no
 * identity a later page could check (an SSH tunnel can move the same address to another PC), so its answer is never
 * kept: the page that gave it sends it while it lives. Storage is only the reload's copy; the page's own state sends.
 */
const PENDING_PREFIX = "ovis:move-suggestion-answer:";

export function answerPending(pc: string): boolean {
  if (pc === "") return false;
  try { return window.sessionStorage.getItem(PENDING_PREFIX + pc) !== null; }
  catch { return false; } // storage blocked: the answer lives as long as the page
}

export function holdAnswer(pc: string, pending: boolean): void {
  if (pc === "") return;
  try {
    if (pending) window.sessionStorage.setItem(PENDING_PREFIX + pc, "1");
    else window.sessionStorage.removeItem(PENDING_PREFIX + pc);
  } catch { /* storage blocked: the answer lives as long as the page */ }
}
