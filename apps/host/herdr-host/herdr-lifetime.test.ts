import { expect, it } from "bun:test";
import { HerdrLifetime } from "./herdr-lifetime.ts";

it("retains stores until the explicit observation of a new herdr, not an epoch getter", () => {
  let id = "old", resets = 0;
  const owner = new HerdrLifetime(() => id);
  owner.onReplace(() => { resets++; });
  const old = owner.epoch;
  id = "new";
  expect([owner.epoch, resets]).toEqual([old, 0]);
  owner.observe();
  owner.observe();
  expect(owner.epoch).not.toBe(old);
  expect(resets).toBe(1);
});
