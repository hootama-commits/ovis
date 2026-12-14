import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taggedBlocks } from "./from-zero.ts";

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

async function run(guide: string): Promise<{ code: number; out: string; err: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "from-zero-test-"));
  scratch.push(dir);
  writeFileSync(join(dir, "GUIDE.md"), guide);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "from-zero.ts"), "GUIDE.md"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err, dir };
}

describe("from-zero", () => {
  test("takes the tagged blocks in order and passes over the untagged ones", () => {
    const guide = [
      "# Guide", // 1
      "```bash", "echo untagged", "```", // 2-4
      "```bash from-zero", "echo one", "echo two", "```", // 5-8
      "```sh", "echo from-zero in the body is no tag", "```", // 9-11
      "~~~sh from-zero", "echo three", "~~~", // 12-14
      "````bash from-zero", "```", "echo four", "````", // 15-18
      "```from-zero-ish", "echo not the tag", "```", // 19-21
    ].join("\n");
    expect(taggedBlocks(guide)).toEqual([
      { index: 1, line: 5, code: "echo one\necho two" },
      { index: 2, line: 12, code: "echo three" },
      { index: 3, line: 15, code: "```\necho four" },
    ]);
  });

  test("removes the opening fence's indentation from the body, as CommonMark does, and keeps any more than that", async () => {
    const guide = [
      "- A step:", "",
      "  ```bash from-zero", "  cat >> marks <<'EOF'", "    first", "  EOF", " echo second >> marks", "  ```",
    ].join("\n");
    const result = await run(guide);
    expect(result.code, result.err).toBe(0);
    expect(readFileSync(join(result.dir, "marks"), "utf8")).toBe("  first\nsecond\n");
    expect(taggedBlocks(guide)).toEqual([{ index: 1, line: 3, code: "cat >> marks <<'EOF'\n  first\nEOF\necho second >> marks" }]);
  });

  test("refuses a tagged block that is never closed", () => {
    expect(() => taggedBlocks("```bash from-zero\necho open\n")).toThrow("The from-zero block at line 1 is never closed");
  });

  test("runs the blocks in one shell, printing each before it runs", async () => {
    const result = await run([
      "```bash from-zero", "mkdir made && cd made", "export KEPT=yes", "```",
      "```bash", "exit 1", "```",
      "```bash from-zero", "test \"$KEPT\" = yes", "basename \"$PWD\" > ../seen", "```",
    ].join("\n"));
    expect(result.code).toBe(0);
    expect(readFileSync(join(result.dir, "seen"), "utf8")).toBe("made\n");
    expect(result.out).toContain("== from-zero: block 1 (GUIDE.md:1)\nmkdir made && cd made\nexport KEPT=yes\n");
    expect(result.out).toContain("== from-zero: block 2 (GUIDE.md:8)\n");
    expect(result.out).toContain("from-zero: 2 blocks of GUIDE.md passed");
  });

  test("stops at the block that fails, names it, and runs nothing after it", async () => {
    for (const wrong of ["ovis-from-zero-no-such-command --help", "false | true", "echo \"$UNSET_IN_FROM_ZERO\""]) {
      const result = await run([
        "```bash from-zero", "touch first", "```",
        "```bash from-zero", wrong, "touch after-wrong", "```",
        "```bash from-zero", "touch third", "```",
      ].join("\n"));
      expect(result.code, wrong).not.toBe(0);
      expect(result.err, wrong).toContain(`from-zero: block 2 (GUIDE.md:4) failed with exit ${result.code}`);
      expect(existsSync(join(result.dir, "first")), wrong).toBe(true);
      expect(existsSync(join(result.dir, "after-wrong")), wrong).toBe(false);
      expect(existsSync(join(result.dir, "third")), wrong).toBe(false);
    }
  });

  test("fails a block that ends the shell early with exit 0, naming it, whether blocks or only commands come after", async () => {
    const early = await run([
      "```bash from-zero", "touch first", "exit 0", "```",
      "```bash from-zero", "touch second", "```",
    ].join("\n"));
    expect(early.code).toBe(1);
    expect(early.err).toContain("from-zero: block 1 (GUIDE.md:1) ended the shell before its end, with exit 0, so the blocks after it never ran");
    expect(early.out).not.toContain("passed");
    expect(existsSync(join(early.dir, "second"))).toBe(false);

    const last = await run([
      "```bash from-zero", "touch first", "```",
      "```bash from-zero", "exit 0", "touch never", "```",
    ].join("\n"));
    expect(last.code).toBe(1);
    expect(last.err).toContain("from-zero: block 2 (GUIDE.md:4) ended the shell before its end");
    expect(existsSync(join(last.dir, "never"))).toBe(false);
  });

  test("fails a guide with no tagged block", async () => {
    const result = await run("```bash\necho untagged\n```\n");
    expect(result.code).toBe(1);
    expect(result.err).toContain("from-zero: GUIDE.md has no block tagged from-zero");
  });
});
