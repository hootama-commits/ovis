import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { allowed, licenceProblems, readTree, type Policy, type Tree } from "./licenses.ts";
import policyFile from "./licenses.json";

const root = join(import.meta.dir, "..");
const policy = policyFile as Policy;
const tracked = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root }).stdout.toString().split("\0").filter(Boolean);

describe("licences", () => {
  it("holds for every installed package, every manifest and the notices", () => {
    const tree = readTree(root, tracked);
    expect(tree.installed.length).toBeGreaterThan(100);
    expect(licenceProblems(tree, policy)).toEqual([]);
  });

  it("reads SPDX expressions: one allowed side of an OR, every side of an AND", () => {
    expect(allowed("(MPL-2.0 OR Apache-2.0)", policy.allow)).toBe(true);
    expect(allowed("apache-2.0", policy.allow)).toBe(true);
    expect(allowed("MIT AND GPL-3.0", policy.allow)).toBe(false);
    expect(allowed("EPL-2.0", policy.allow)).toBe(false);
    expect(allowed("GPL-3.0-only AND (MIT OR BSD-3-Clause OR ISC)", policy.allow)).toBe(false);
    expect(allowed("(MIT OR Apache-2.0) AND BSD-3-Clause", policy.allow)).toBe(true);
    expect(allowed("MIT OR GPL-3.0-only AND Apache-2.0", policy.allow)).toBe(true);
    expect(allowed("Apache-2.0 WITH LLVM-exception", policy.allow)).toBe(true);
    expect(() => allowed("(MIT OR ISC", policy.allow)).toThrow("unbalanced");
  });

  describe("planted", () => {
    const clean = (): Tree => ({
      installed: [
        { name: "react", version: "19.3.0", license: "MIT" },
        { name: "khroma", version: "2.1.0", license: null },
        { name: "elkjs", version: "0.12.2", license: "EPL-2.0 OR GPL-3.0-or-later" },
        { name: "web-push", version: "3.6.7", license: "MPL-2.0" },
        { name: "lightningcss", version: "1.33.0", license: "MPL-2.0" },
        { name: "lightningcss-darwin-arm64", version: "1.33.0", license: "MPL-2.0" },
      ],
      manifests: [{ path: "package.json", dependencies: { react: "^19.3.0", "web-push": "^3.6.7" }, patchedDependencies: {} }],
      tracked: ["package.json", "patches/bun-types@1.4.2.patch"],
      notices: "react web-push",
    });

    it("passes the clean tree it plants into", () => {
      expect(licenceProblems(clean(), policy)).toEqual([]);
    });

    it("refuses a GPL dependency", () => {
      const tree = clean();
      tree.installed.push({ name: "some-gpl-lib", version: "1.0.0", license: "GPL-3.0-only" });
      expect(licenceProblems(tree, policy)).toEqual([
        "some-gpl-lib@1.0.0 is under GPL-3.0-only, which is not on the allow-list in scripts/licenses.json: replace it with a permissively licensed package, or get the lead's reviewed exception first.",
      ]);
    });

    it("refuses an exception at a version nobody reviewed, and says what to recheck", () => {
      const tree = clean();
      tree.installed[3] = { name: "web-push", version: "3.6.8", license: "MPL-2.0" };
      const problems = licenceProblems(tree, policy);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toStartWith("web-push@3.6.8 (MPL-2.0) was reviewed as web-push@3.6.7 (MPL-2.0): before changing its exception");
      expect(problems[0]).toContain("still ships it unmodified");
    });

    it("refuses a patch of an exception, in a manifest and as a patch file", () => {
      const tree = clean();
      tree.manifests[0]!.patchedDependencies = { "elkjs@0.12.2": "patches/elkjs@0.12.2.patch" };
      tree.tracked.push("patches/elkjs@0.12.2.patch");
      expect(licenceProblems(tree, policy)).toEqual([
        "package.json patches elkjs@0.12.2, an exception under EPL-2.0 OR GPL-3.0-or-later that Ovis may only ship unmodified: drop the patch, or get the lead to review publishing the changed files.",
        "patches/elkjs@0.12.2.patch is a patch of elkjs, an exception under EPL-2.0 OR GPL-3.0-or-later that Ovis may only ship unmodified: delete it.",
      ]);
    });

    it("refuses a vendored copy of an exception", () => {
      const tree = clean();
      tree.tracked.push("packages/crypto/vendor/web-push/index.js");
      expect(licenceProblems(tree, policy)).toEqual([
        "packages/crypto/vendor/web-push/index.js sits in a folder named after web-push, which looks like a vendored copy of an exception under MPL-2.0: Ovis uses it only as installed, unmodified.",
      ]);
    });

    it("refuses a vendored copy of an exception's platform package", () => {
      const tree = clean();
      tree.tracked.push("packages/crypto/vendor/lightningcss-linux-x64-gnu/index.js");
      expect(licenceProblems(tree, policy)).toEqual([
        "packages/crypto/vendor/lightningcss-linux-x64-gnu/index.js sits in a folder named after lightningcss, which looks like a vendored copy of an exception under MPL-2.0: Ovis uses it only as installed, unmodified.",
      ]);
    });

    it("refuses a dependency whose name the notices hold only inside a longer name", () => {
      const tree = clean();
      tree.notices = "react-dom web-push";
      expect(licenceProblems(tree, policy)).toEqual([
        "package.json depends on react, which THIRD_PARTY_NOTICES.md does not name: add its licence and copyright notice there.",
      ]);
    });

    it("refuses a runtime dependency the notices do not name", () => {
      const tree = clean();
      tree.notices = "react";
      expect(licenceProblems(tree, policy)).toEqual([
        "package.json depends on web-push, which THIRD_PARTY_NOTICES.md does not name: add its licence and copyright notice there.",
      ]);
    });
  });
});
