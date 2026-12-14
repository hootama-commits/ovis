import { expect, it, spyOn } from "bun:test";
import { socketHandler } from "./socket-handler.ts";

it("hands a handler's throw to failed instead of throwing it", () => {
  const failed: unknown[] = [];
  const thrown = new TypeError("not a frame");
  const handler = socketHandler((event: string) => { if (event === "bad") throw thrown; }, (error) => { failed.push(error); });
  handler("good");
  expect(failed).toEqual([]);
  handler("bad");
  expect(failed).toEqual([thrown]);
});

it("hands an async handler's rejection to failed", async () => {
  const rejected = new Error("closed while reading");
  const failure = Promise.withResolvers<unknown>();
  socketHandler(async () => { throw rejected; }, failure.resolve)(undefined);
  expect(await failure.promise).toBe(rejected);
});

it("logs a failed that throws itself, and throws nothing", () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => socketHandler(() => { throw new Error("handler"); }, () => { throw new Error("cleanup"); })(undefined)).not.toThrow();
    expect(logged).toHaveBeenCalledTimes(1);
  } finally {
    logged.mockRestore();
  }
});
