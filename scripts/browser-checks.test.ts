import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempDir } from "../packages/protocol/fs-test-helpers.ts";
import { findBrowserChecks } from "./browser-checks.ts";

it("selects live account browser checks for a moved host route, and recognizes packaged hc sources", () => {
  const account = findBrowserChecks(["apps/host/account/routes.ts"], { limit: 0 });
  expect(account.surfaces).toContain("account");
  expect(account.matches.some((match) => match.reasons.some((reason) => reason.startsWith("surface account")))).toBe(true);
  expect(account.matches.filter((match) => match.kind === "demo")).toEqual([]);
  expect(findBrowserChecks(["packages/hc/snapshot.ts"]).surfaces).toContain("machines");
});

it("selects the account browser checks for a change in the account client's package", () => {
  const account = findBrowserChecks(["packages/account/store.ts"], { limit: 0 });
  expect(account.surfaces).toContain("account");
  expect(account.matches.some((match) => match.reasons.some((reason) => reason.startsWith("surface account")))).toBe(true);
});

it("indexes source tokens under the host, compatibility and hc roots", async () => {
  await withTempDir("browser-host-index-", async (root) => {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts/ci-browser.sh"), "run_script scripts/check-fixture.ts\n");
    writeFileSync(join(root, "scripts/check-fixture.ts"), 'const route = "/api/fixture-token";');
    for (const dir of ["apps/host/account", "server", "packages/hc"]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "fixture.ts"), 'export const route = "/api/fixture-token";');
    }
    for (const dir of ["apps/host/account", "server", "packages/hc"]) {
      expect(findBrowserChecks([`${dir}/fixture.ts`], { root }).matches[0]?.reasons).toContain("tokens /api/fixture-token");
    }
  });
});
