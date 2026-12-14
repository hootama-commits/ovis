import { expect, it } from "bun:test";
import type { HerdrPane, SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { HerdrLifetime } from "../herdr-host/herdr-lifetime.ts";
import { PromptMonitor } from "./prompt-monitor.ts";

it("ends every watch when another herdr answers, and tells no read begun before to the pane reusing its ID", async () => {
  let identity = "herdr-a";
  const lifetime = new HerdrLifetime(() => identity);
  const reading = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string>();
  const changed: string[] = [];
  const ended: string[] = [];
  const monitor = new PromptMonitor({
    snapshot: async () => ({ panes: [{ pane_id: "w1:p1" } as HerdrPane] }) as SessionSnapshot,
    read: () => { reading.resolve(); return answer.promise; },
    capture: () => lifetime.capture(),
  }, (paneId) => changed.push(paneId), (paneId) => ended.push(paneId), 60_000);
  // as server-core wires it: the hub's one boundary
  lifetime.onReplace(() => monitor.replaced());
  try {
    monitor.watch("w1:p1");
    const tick = monitor.tick();
    await reading.promise;
    identity = "herdr-b";
    answer.resolve("Allow this command?");
    await tick;
    expect(changed).toEqual([]);
    expect(ended).toEqual(["w1:p1"]);
    expect([monitor.size, monitor.current("w1:p1")]).toEqual([0, undefined]);
  } finally { monitor.stop(); }
});
