import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLiveBrowser } from "./live-browser-harness.ts";

const made: string[] = [];
const chrome = process.env["CHROME_PATH"];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
  if (chrome === undefined) delete process.env["CHROME_PATH"]; else process.env["CHROME_PATH"] = chrome;
});

/** A browser that only leaves a mark that it was started, then fails to start. */
function markingBrowser(): string {
  const dir = mkdtempSync(join(tmpdir(), "ovis-harness-browser-"));
  made.push(dir);
  const mark = join(dir, "started");
  writeFileSync(join(dir, "chrome"), `#!/bin/sh\ntouch ${JSON.stringify(mark)}\nexit 1\n`);
  chmodSync(join(dir, "chrome"), 0o755);
  process.env["CHROME_PATH"] = join(dir, "chrome");
  return mark;
}

describe("withLiveBrowser", () => {
  it("refuses with the build's error, and starts no server, browser or run, when the web client fails to build", async () => {
    const browserStarted = markingBrowser();
    let serverStarted = false;
    let ran = false;
    const failure = new Error("vite: Transform failed in main.tsx");
    const failing = async (): Promise<string> => { throw failure; };
    await expect(withLiveBrowser({ tempPrefix: "ovis-harness-", isolatedHerdr: false, server: () => { serverStarted = true; return {}; }, ensureClient: failing }, async () => { ran = true; })).rejects.toBe(failure);
    expect({ serverStarted, browserStarted: existsSync(browserStarted), ran }).toEqual({ serverStarted: false, browserStarted: false, ran: false });
  });

  it("starts its server and browser only once the web client's build has finished", async () => {
    const browserStarted = markingBrowser();
    const events: string[] = [];
    let finishBuild!: () => void;
    const built = new Promise<void>((resolve) => { finishBuild = resolve; });
    const ensureClient = async (): Promise<string> => {
      events.push("build started");
      await built;
      events.push("build finished");
      return "/the/run/client";
    };
    const run = withLiveBrowser({ tempPrefix: "ovis-harness-", isolatedHerdr: false, server: () => { events.push("server started"); return {}; }, ensureClient }, async () => {});
    expect(events).toEqual(["build started"]);
    finishBuild();
    // the marking browser fails to start, which ends the run once it has been started
    await expect(run).rejects.toThrow();
    expect(events).toEqual(["build started", "build finished", "server started"]);
    expect(existsSync(browserStarted)).toBe(true);
  });
});
