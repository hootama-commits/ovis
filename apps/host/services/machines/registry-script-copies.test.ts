import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { POSIX_REGISTRATIONS } from "./remote-host.ts";

const mobile = join(import.meta.dir, "../../../mobile");

/** the one-line string literal `declaration` opens in `file`, as written there */
async function literal(file: string, declaration: string): Promise<string | undefined> {
  const line = (await Bun.file(join(mobile, file)).text()).split("\n").find((text) => text.trimStart().startsWith(declaration));
  return line?.trimStart().slice(declaration.length).replace(/;$/, "");
}

describe("the phone apps read a PC's bridge registry with the script Ovis on a PC reads it with", () => {
  // a JSON string literal is a Java and a Swift literal of the same text while the text is printable ASCII and newlines
  const expected = JSON.stringify(POSIX_REGISTRATIONS);

  it("is printable ASCII and newlines, so one literal spells it in Java and Swift alike", () => {
    expect(POSIX_REGISTRATIONS).toMatch(/^[\x20-\x7e\n]+$/);
  });

  it.each([
    ["Android", "android/app/src/main/java/sh/ovis/app/RegistryCheck.java", "static final String SCRIPT = "],
    ["iOS", "ios/OvisSshCore/Sources/OvisSshCore/RegistryCheck.swift", "public static let script = "],
  ])("%s carries it byte for byte", async (_, file, declaration) => {
    expect(await literal(file, declaration)).toBe(expected);
  });
});
