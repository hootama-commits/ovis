import { afterEach, describe, expect, it } from "bun:test";
import { readProcessBirth } from "./process-owner.ts";
import { stopPinned } from "./pinned-stop.ts";

const spawned: ReturnType<typeof Bun.spawn>[] = [];
afterEach(() => { for (const child of spawned.splice(0)) child.kill(); });
const sleeper = () => { const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); spawned.push(child); return child; };
const birthOf = (pid: number) => {
  const reading = readProcessBirth(pid);
  if (reading.state !== "identified") throw new Error(`no birth read for ${pid}`);
  return reading.birth;
};

describe.skipIf(process.platform !== "linux")("a stop through a handle bound to the process checked", () => {
  it("stops the process of the recorded birth, and none other at that pid", async () => {
    const bridge = sleeper(), other = sleeper();
    const recorded = birthOf(bridge.pid);
    // a registration at a pid another process holds now, which started later: two processes started in the same clock
    // tick share a birth, so the earlier one is written out
    const [boot, ticks] = birthOf(other.pid).value.split(":");
    expect(stopPinned(other.pid, { platform: "linux", value: `${boot}:${Number(ticks) - 1}` })).toBe("another");
    expect(() => process.kill(other.pid, 0)).not.toThrow();
    expect(stopPinned(bridge.pid, recorded)).toBe("stopped");
    await bridge.exited;
    expect(bridge.signalCode).toBe("SIGTERM");
    expect(stopPinned(bridge.pid, recorded)).toBe("gone");
  });

  it("refuses a birth recorded on another platform", () => {
    const child = sleeper();
    expect(stopPinned(child.pid, { platform: "win32", value: "1" })).toBe("unsupported");
    expect(() => process.kill(child.pid, 0)).not.toThrow();
  });
});
