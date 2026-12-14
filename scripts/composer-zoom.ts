import { join } from "node:path";
import type { Page } from "playwright-core";
import { appContext } from "./app-context.ts";

async function beforeDeadline<T>(ms: number, error: Error, run: () => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  const expired = Promise.withResolvers<never>();
  const onDeadline = () => expired.reject(error);
  deadline.addEventListener("abort", onDeadline, { once: true });
  try {
    return await Promise.race([expired.promise, Promise.resolve().then(run)]);
  } finally {
    deadline.removeEventListener("abort", onDeadline);
  }
}

function debugWithin<T>(step: string, run: () => Promise<T>): Promise<T> {
  return beforeDeadline(3_000, new Error(`${step} did not answer within 3 s`), run);
}

const traced = new WeakSet<Page>();

/** A Playwright wait that ran out, also when a step wrapped it (a zoom reflow rethrows its 5 s wait with the state). */
function timedOut(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause.name === "TimeoutError") return true;
  return false;
}

/**
 * Records the card in a light Chrome trace, so a stall can name the native call its main thread is parked in. A
 * Playwright wait that times out anywhere in the card (a press, a locator, not only the bounded zoom steps) reports
 * the same way before it fails the run.
 */
export async function withZoomTrace<T>(page: Page, run: () => Promise<T>): Promise<T> {
  const browser = page.context().browser()!;
  await beforeDeadline(10_000, new Error("startTracing did not answer within 10 s"), () => browser.startTracing(page, { categories: ["toplevel", "fonts", "cc", "viz"] }));
  traced.add(page);
  let failed = false;
  try {
    return await run();
  } catch (error) {
    failed = true;
    if (timedOut(error) && traced.has(page)) {
      const label = `card: ${(error as Error).message.split("\n")[0]}`;
      console.error(label);
      await zoomStack(page, label);
    }
    throw error;
  } finally {
    if (traced.delete(page)) {
      const stopped = beforeDeadline(10_000, new Error("stopTracing did not answer within 10 s"), () => browser.stopTracing());
      // the card's own failure is the one that fails the run: a trace that will not stop is only said
      if (failed) await stopped.catch((error: unknown) => console.error(`after the card failed: ${String(error)}`));
      else await stopped;
    }
  }
}

const FRAME_THREADS = /^(CrRendererMain|Compositor|CompositorTileWorker\d*|VizCompositorThread|CrGpuMain)$/;

/**
 * What each frame-producing thread was inside when the trace stopped, and the last thing it did: a parked thread keeps
 * its slices open, and the thread it waits for shows where the frame stopped. With UI_EVIDENCE_DIR set the whole trace
 * is kept there (CI uploads it).
 */
async function frameThreads(page: Page, label: string): Promise<string> {
  if (!traced.delete(page)) return "not traced";
  const buffer = await beforeDeadline(10_000, new Error("stopTracing did not answer within 10 s"), () => page.context().browser()!.stopTracing());
  const evidence = process.env["UI_EVIDENCE_DIR"];
  const kept = evidence
    ? await beforeDeadline(10_000, new Error("writing the trace did not finish within 10 s"), () => Bun.write(join(evidence, `composer-zoom-stall-${label.replace(/[^\w.-]+/g, "_").slice(0, 80)}.json`), buffer))
      .then(() => "", (error: unknown) => ` (trace not kept: ${String(error)})`)
    : "";
  const events = (JSON.parse(buffer.toString()) as { traceEvents: { pid: number; tid: number; ph: string; name: string; ts: number; dur?: number; args?: { name?: string } }[] }).traceEvents;
  const threads = new Map(events.filter((event) => event.ph === "M" && event.name === "thread_name" && FRAME_THREADS.test(event.args?.name ?? "")).map((event) => [`${event.pid}:${event.tid}`, event.args!.name!]));
  // a complete (X) event ends at ts + dur; a trace this long would overflow Math.max(...events)
  const endOf = (event: { ph: string; ts: number; dur?: number }): number => event.ph === "X" ? event.ts + (event.dur ?? 0) : event.ts;
  let end = 0;
  for (const event of events) if (event.ts && endOf(event) > end) end = endOf(event);
  const state = new Map<string, { open: string[]; last: string; lastEnd: number }>();
  for (const event of events.filter((item) => threads.has(`${item.pid}:${item.tid}`) && item.ph !== "M").sort((a, b) => a.ts - b.ts)) {
    const key = `${threads.get(`${event.pid}:${event.tid}`)} ${event.pid}:${event.tid}`;
    const thread = state.get(key) ?? { open: [], last: "", lastEnd: -1 };
    if (event.ph === "B") thread.open.push(event.name);
    else if (event.ph === "E") thread.open.pop();
    if (endOf(event) >= thread.lastEnd) {
      thread.lastEnd = endOf(event);
      thread.last = `${event.name} ${((end - thread.lastEnd) / 1000).toFixed(0)} ms before the end`;
    }
    state.set(key, thread);
  }
  return JSON.stringify(Object.fromEntries([...state].map(([key, { open, last }]) => [key, open.length > 0 ? `in ${open.join(" > ")}` : `no open slice, last ${last}`]))) + kept;
}

/** Renderer CPU seconds by process id: a spinning page climbs, a parked one stays flat. */
async function rendererCpu(page: Page): Promise<string> {
  const cdp = await page.context().browser()!.newBrowserCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo") as { processInfo: { type: string; id: number; cpuTime: number }[] };
  return processInfo.filter(({ type }) => type === "renderer").map(({ id, cpuTime }) => `${id}:${cpuTime.toFixed(2)}`).join(" ");
}

/** Whether the same browser still lays out text in a page of its own, at a size no page has asked for yet. */
async function freshPage(page: Page): Promise<string> {
  const context = await appContext(page.context().browser()!);
  try {
    const probe = await context.newPage();
    const width = await beforeDeadline(5_000, new Error("a fresh page did not lay out new text within 5 s"), () => probe.evaluate(() => {
      const text = document.body.appendChild(document.createElement("span"));
      text.style.font = "37.37px monospace";
      text.textContent = "probe";
      return text.getBoundingClientRect().width;
    }));
    return `laid out new text (width ${width})`;
  } finally {
    await context.close();
  }
}

async function zoomStack(page: Page, label: string): Promise<void> {
  const report = async (what: string, run: () => Promise<string>) => console.error(`${label}: ${what}: ${await run().catch((error: unknown) => `unavailable (${String(error)})`)}`);
  await report("renderer CPU", () => debugWithin("SystemInfo", () => rendererCpu(page)));
  await report("frame threads", () => frameThreads(page, label));
  await report("same browser, fresh page", () => beforeDeadline(10_000, new Error("the fresh page did not answer within 10 s"), () => freshPage(page)));
  try {
    const cdp = await debugWithin("newCDPSession", () => page.context().newCDPSession(page));
    try {
      const scripts = new Map<string, string>();
      cdp.on("Debugger.scriptParsed", ({ scriptId, url }) => scripts.set(scriptId, url));
      const paused = Promise.withResolvers<string[]>();
      cdp.once("Debugger.paused", ({ callFrames }) => paused.resolve(callFrames.slice(0, 10).map(({ functionName, location, url }) => {
        const source = url || scripts.get(location.scriptId) || `script ${location.scriptId}`;
        return `${functionName || "(anonymous)"} @ ${source}:${location.lineNumber + 1}:${(location.columnNumber ?? 0) + 1}`;
      })));
      await debugWithin("Debugger.enable", () => cdp.send("Debugger.enable"));
      const stack = await debugWithin("Debugger.pause", async () => {
        await cdp.send("Debugger.pause");
        return paused.promise;
      });
      console.error(`${label}: ${stack.length > 0 ? `stack: ${JSON.stringify(stack)}` : "no pause with script frames"}`);
    } finally {
      // Detaching also releases a pause before we read layout or close the context.
      await debugWithin("CDP detach", () => cdp.detach()).catch((error: unknown) => {
        console.error(`${label}: ${String(error)}`);
      });
    }
  } catch (error) {
    console.error(`${label}: no pause (${String(error)})`);
  }
  await report("renderer CPU after", () => debugWithin("SystemInfo", () => rendererCpu(page)));
}

export async function withComposerDeadline<T>(page: Page, label: string, run: () => Promise<T>): Promise<T> {
  // A Playwright wait can time out and still await cancellation code in the stalled
  // renderer. Report the process-side timeout before making any diagnostic calls.
  const timeout = new Error(`${label}: exceeded 10 s`);
  try {
    return await beforeDeadline(10_000, timeout, run);
  } catch (error) {
    if (error === timeout) {
      console.error(timeout.message);
      await zoomStack(page, label);
    }
    throw error;
  }
}

function zoomState({ zoom, short, snapshot }: { zoom: number; short: boolean; snapshot: boolean }) {
  const box = document.querySelector<HTMLTextAreaElement>("textarea.composer-text");
  const measure = document.querySelector<HTMLTextAreaElement>("textarea.composer-measure");
  const actualZoom = Number(getComputedStyle(document.documentElement).zoom);
  const height = box?.style.height ?? null;
  const measuredHeight = measure?.scrollHeight ?? null;
  const clientWidth = box?.clientWidth ?? null;
  const scrollWidth = box?.scrollWidth ?? null;
  const clientHeight = box?.clientHeight ?? null;
  const scrollHeight = box?.scrollHeight ?? null;
  const state = {
    zoom: { ok: actualZoom === zoom, expected: zoom, actual: actualZoom },
    heightVsMeasure: { ok: height !== null && Number.parseFloat(height) === measuredHeight, height, measuredHeight },
    horizontalFit: { ok: clientWidth !== null && clientWidth > 0 && scrollWidth !== null && scrollWidth <= clientWidth + 1, clientWidth, scrollWidth },
    verticalFit: { ok: !short || (clientHeight !== null && scrollHeight !== null && scrollHeight <= clientHeight + 1), required: short, clientHeight, scrollHeight },
  };
  return snapshot ? state : Object.values(state).every(({ ok }) => ok);
}

export async function applyComposerZoom(page: Page, zoom: number, short: boolean, label: string): Promise<void> {
  await withComposerDeadline(page, label, async () => {
    await page.evaluate((scale) => { document.documentElement.style.zoom = String(scale); }, zoom);
    try {
      const ready = await page.waitForFunction(zoomState, { zoom, short, snapshot: false }, { timeout: 5_000 });
      await ready.dispose();
    } catch (cause) {
      const state = await debugWithin("zoom state", () => page.evaluate(zoomState, { zoom, short, snapshot: true }))
        .then((value) => JSON.stringify(value), (error: unknown) => `unavailable (${String(error)})`);
      throw new Error(`${label}: reflow state ${state}`, { cause });
    }
  });
}
