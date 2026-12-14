import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runIsolatedUiContextChecks } from "./ui-contexts-run.ts";

describe("runIsolatedUiContextChecks", () => {
  // a run that may go on to herdr, as the integration runner's is; the unit runner sets HERDR_TEST_MODE=unit
  const before = { mode: process.env["HERDR_TEST_MODE"], live: process.env["HERDR_TEST_LIVE"] };
  beforeEach(() => {
    process.env["HERDR_TEST_MODE"] = "integration";
    delete process.env["HERDR_TEST_LIVE"];
  });
  afterEach(() => {
    for (const [name, value] of [["HERDR_TEST_MODE", before.mode], ["HERDR_TEST_LIVE", before.live]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  it("refuses a unit or live run before it builds the web client", async () => {
    for (const [name, value, said] of [["HERDR_TEST_MODE", "unit", "unit"], ["HERDR_TEST_LIVE", "1", "live"]] as const) {
      process.env[name] = value;
      let built = false;
      await expect(runIsolatedUiContextChecks("layout", async (): Promise<string> => { built = true; return "/the/run/client"; }, async () => {}), said).rejects.toThrow(said);
      expect(built, said).toBe(false);
      process.env["HERDR_TEST_MODE"] = "integration";
      delete process.env["HERDR_TEST_LIVE"];
    }
  });

  it("refuses with the build's error, and starts no herdr, server or browser, when the web client fails to build", async () => {
    const failure = new Error("vite: Transform failed in main.tsx");
    let started = false;
    await expect(runIsolatedUiContextChecks("layout", async (): Promise<string> => { throw failure; }, async () => { started = true; })).rejects.toBe(failure);
    expect(started).toBe(false);
  });

  it("starts the checks only once the web client's build has finished", async () => {
    const events: string[] = [];
    let finishBuild!: () => void;
    const built = new Promise<void>((resolve) => { finishBuild = resolve; });
    const ensure = async (): Promise<string> => {
      events.push("build started");
      await built;
      events.push("build finished");
      return "/the/run/client";
    };
    const run = runIsolatedUiContextChecks("layout", ensure, async () => { events.push("checks started"); });
    expect(events).toEqual(["build started"]);
    finishBuild();
    await run;
    expect(events).toEqual(["build started", "build finished", "checks started"]);
  });
});
