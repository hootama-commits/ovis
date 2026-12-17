import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { freeVersionName, gradleVersionName, nextVersionCode, playVersions, setGradleVersion, trackRelease } from "./google-play.ts";
import { root } from "./shell-workflow-rules.ts";

const GRADLE = readFileSync(join(root, "apps/mobile/android/app/build.gradle"), "utf8");

describe("google-play.ts", () => {
  test("takes every version code on any track or among the uploaded bundles, and the names release names carry", () => {
    const tracks = [
      { track: "production", releases: [{ name: "13 (1.0.5)", versionCodes: ["13"] }] },
      { track: "internal", releases: [{ name: "21 (1.0.13)", versionCodes: ["21"] }, { versionCodes: ["20"] }] },
      { track: "beta" },
    ];
    const found = playVersions(tracks, [22]);
    expect(found.codes.sort((a, b) => a - b)).toEqual([13, 20, 21, 22]);
    expect(found.names).toEqual(["1.0.5", "1.0.13"]);
    expect(nextVersionCode(found.codes)).toBe(23);
    expect(nextVersionCode([])).toBe(1);
  });

  test("raises the patch of the tag's versionName only past the names Play already has", () => {
    expect(freeVersionName("1.0.13", [])).toBe("1.0.13");
    expect(freeVersionName("1.0.13", ["1.0.13", "1.0.14", "1.0.16"])).toBe("1.0.15");
    expect(() => freeVersionName("1.0", [])).toThrow("is not X.Y.Z");
  });

  test("rewrites only defaultConfig's versionCode and versionName of the app's build.gradle", () => {
    const edited = setGradleVersion(GRADLE, 42, "1.2.3");
    expect(edited).toContain("        versionCode 42\n        versionName \"1.2.3\"\n");
    expect(gradleVersionName(edited)).toBe("1.2.3");
    expect(edited.split("\n").filter((line, at) => line !== GRADLE.split("\n")[at])).toEqual(["        versionCode 42", "        versionName \"1.2.3\""]);
    expect(() => setGradleVersion(GRADLE.replace(/^\s*versionCode \d+$/m, ""), 42, "1.2.3")).toThrow("0 versionCode lines");
  });

  test("releases one completed version code with English and Korean notes, named as Play Console names it", () => {
    expect(trackRelease(42, "1.2.3", { en: "Fixes.", ko: "수정." })).toEqual({
      name: "42 (1.2.3)",
      versionCodes: ["42"],
      status: "completed",
      releaseNotes: [{ language: "en-US", text: "Fixes." }, { language: "ko-KR", text: "수정." }],
    });
  });
});
