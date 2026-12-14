import { expect, spyOn, test } from "bun:test";

test("nine terminals fetch the engine file once and sit on two instances, and give their seats back", async () => {
  // a loader of its own, so no other test's engine is cached in it
  const loader = (await import(`./vt.ts?fresh=${Math.random()}`)) as typeof import("./vt.ts");
  const fetches = spyOn(globalThis, "fetch");
  try {
    const vts = await Promise.all(Array.from({ length: 9 }, () => loader.GhosttyVt.create(20, 4, {})));
    expect(fetches.mock.calls.filter(([input]) => String(input).endsWith("ghostty-vt.wasm"))).toHaveLength(1);
    const shared = loader.enginePoolStats().filter((each) => !each.alone);
    expect(shared.map((each) => each.terminals)).toEqual([8, 1]);
    for (const vt of vts) vt.dispose();
    expect(loader.enginePoolStats().filter((each) => !each.alone).map((each) => each.terminals)).toEqual([0]);
  } finally {
    fetches.mockRestore();
  }
});
