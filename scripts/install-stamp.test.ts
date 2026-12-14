import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALL_FIX, refuseStaleInstall, staleInstall, writeInstallStamp } from "./install-stamp.ts";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// a checkout as the stamp sees it: the manifest naming its patches, the lockfile, the patches and an installed node_modules
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "ovis-install-stamp-"));
  made.push(root);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ patchedDependencies: { "a@1.0.0": "patches/a@1.0.0.patch", "b@2.0.0": "apps/mobile/patches/b@2.0.0.patch" } }),
    "bun.lock": "{ lockfileVersion: 2 }\n",
    "patches/a@1.0.0.patch": "--- a\n+++ a\n",
    "apps/mobile/patches/b@2.0.0.patch": "--- b\n+++ b\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  mkdirSync(join(root, "node_modules"));
  return root;
}

const refusal = (message: string | null): void => {
  expect(message).not.toBeNull();
  expect(message!).not.toContain("\n");
  expect(message!.endsWith(`run \`${INSTALL_FIX}\``)).toBe(true);
};

describe("install stamp", () => {
  it("passes a fresh install", () => {
    const root = checkout();
    writeInstallStamp(root);
    expect(staleInstall(root)).toBeNull();
  });

  it("refuses an install without a stamp", () => {
    refusal(staleInstall(checkout()));
  });

  it.each([
    ["a changed lockfile", "bun.lock", "{ lockfileVersion: 2, changed: true }\n"],
    ["a changed patch", "patches/a@1.0.0.patch", "--- a\n+++ a changed\n"],
    ["a changed patch in another patch folder", "apps/mobile/patches/b@2.0.0.patch", "--- b\n+++ b changed\n"],
    ["an added patch", "patches/c@3.0.0.patch", "--- c\n+++ c\n"],
  ])("refuses an install made before %s", (_, path, text) => {
    const root = checkout();
    writeInstallStamp(root);
    writeFileSync(join(root, path), text);
    refusal(staleInstall(root));
  });

  it("refuses at the second check an install that went stale while check waited for a slot", () => {
    const root = checkout();
    writeInstallStamp(root);
    const exits: number[] = [];
    const said: string[] = [];
    const error = spyOn(console, "error").mockImplementation((line: string) => { said.push(line); });
    const waitForSlot = (): void => writeFileSync(join(root, "bun.lock"), "{ lockfileVersion: 2, moved: true }\n");
    try {
      refuseStaleInstall(root, (code) => exits.push(code));
      expect(exits).toEqual([]);
      waitForSlot();
      refuseStaleInstall(root, (code) => exits.push(code));
    } finally {
      error.mockRestore();
    }
    expect(exits).toEqual([2]);
    expect(said).toHaveLength(1);
    refusal(said[0]!);
  });

  it("judges no folder without a lockfile", () => {
    const root = checkout();
    rmSync(join(root, "bun.lock"));
    expect(staleInstall(root)).toBeNull();
  });

  it("names an input it cannot read instead of asking for a reinstall", () => {
    const root = checkout();
    writeInstallStamp(root);
    writeFileSync(join(root, "package.json"), "{");
    expect(staleInstall(root)).toStartWith("check: could not compare node_modules with bun.lock and the patches: ");
  });

  it("writes nothing where there is no node_modules", () => {
    const root = checkout();
    rmSync(join(root, "node_modules"), { recursive: true });
    writeInstallStamp(root);
    expect(existsSync(join(root, "node_modules"))).toBe(false);
  });
});

// this module copied into checkout A and run on checkout B, as a wrapper in B may run A's check.ts
describe("the checkout check runs on, not the one holding the script", () => {
  const scriptIn = (root: string): string => {
    mkdirSync(join(root, "scripts"));
    for (const name of ["install-stamp.ts", "no-heavy-here.ts"]) copyFileSync(join(import.meta.dir, name), join(root, "scripts", name));
    return join(root, "scripts", "install-stamp.ts");
  };
  const refuse = (script: string, root: string) => spawnSync(process.execPath, ["-e", `import { refuseCheckHere } from ${JSON.stringify(script)}; refuseCheckHere(${JSON.stringify(root)}); console.log("passed");`], { cwd: root, encoding: "utf8" });

  it("refuses an unstamped checkout though the script's own checkout is fresh", () => {
    const [a, b] = [checkout(), checkout()];
    const script = scriptIn(a);
    writeInstallStamp(a);
    const ran = refuse(script, b);
    expect(ran.status).toBe(2);
    expect(ran.stderr.trim().endsWith(`run \`${INSTALL_FIX}\``)).toBe(true);
  });

  it("passes a fresh checkout though the script's own checkout is stale", () => {
    const [a, b] = [checkout(), checkout()];
    const script = scriptIn(a);
    writeInstallStamp(a);
    writeFileSync(join(a, "bun.lock"), "{ lockfileVersion: 2, changed: true }\n");
    writeInstallStamp(b);
    const ran = refuse(script, b);
    expect([ran.status, ran.stdout.trim()]).toEqual([0, "passed"]);
  });

  it("stamps, as the postinstall, the checkout holding the script wherever it is run from", () => {
    const [a, b] = [checkout(), checkout()];
    expect(spawnSync(process.execPath, [scriptIn(a)], { cwd: b }).status).toBe(0);
    expect(staleInstall(a)).toBeNull();
    expect(staleInstall(b)).not.toBeNull();
  });
});
