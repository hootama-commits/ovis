/**
 * Runs the shell blocks of a Markdown guide that are tagged for it, in order, the way a new contributor types them
 * (.github/workflows/from-zero.yml runs CONTRIBUTING.md's on a fresh runner). A block is tagged by the word `from-zero`
 * in its fence's info string, after the language, which GitHub's rendering ignores:
 *
 *   ```bash from-zero
 *   bun install
 *   ```
 *
 * Every tagged block runs in one `bash -euo pipefail` session, in the guide's order, so a `cd` or an `export` in one
 * block holds in the blocks after it, as in the terminal the guide is followed in. Each block is printed before it
 * runs. A failure is what `bash -e` stops at: a command whose non-zero status is not tested (so not the left side of
 * `&&` or `||`, nor an `if` or `while` condition), a pipeline any part of which fails (pipefail), or an unset variable
 * (-u). It ends the run with a non-zero exit naming the block by its number and line. A run passes only when every block
 * reached its end: a block that ends the shell early, even with `exit 0`, fails the run and is named the same way. A
 * guide with no tagged block fails too, so dropping every tag does not pass by running nothing.
 *
 *   bun scripts/from-zero.ts [guide.md]    (default CONTRIBUTING.md; run from the directory the blocks expect)
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TAG = "from-zero";
const END = "FROM_ZERO_END_OF_BLOCK";

export interface Block {
  index: number;
  /** of the opening fence */
  line: number;
  code: string;
}

export function taggedBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let open: { fence: string; indent: RegExp; tagged: boolean; line: number; body: string[] } | null = null;
  for (const [i, line] of markdown.split(/\r?\n/).entries()) {
    if (open === null) {
      const start = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
      if (start) {
        // CommonMark removes up to the opening fence's indentation from each body line, so a block in a list item runs
        // as it reads (a heredoc's end marker indented like the fence still ends it), and any more indentation stays
        const indent = new RegExp(`^ {0,${start[1]!.length}}`);
        open = { fence: start[2]!, indent, tagged: start[3]!.trim().split(/\s+/).includes(TAG), line: i + 1, body: [] };
      }
      continue;
    }
    // CommonMark's closing fence: the opening fence's character, at least as many, and nothing after it
    const end = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (end && end[1]![0] === open.fence[0] && end[1]!.length >= open.fence.length) {
      if (open.tagged) blocks.push({ index: blocks.length + 1, line: open.line, code: open.body.join("\n") });
      open = null;
    } else open.body.push(line.replace(open.indent, ""));
  }
  if (open?.tagged) throw new Error(`The ${TAG} block at line ${open.line} is never closed`);
  return blocks;
}

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** One bash script that runs `blocks` in order, adding `start <n>` to `state` before each block and `done <n>` after it. */
export function sessionScript(blocks: Block[], guide: string, state: string): string {
  return blocks.map((block) => {
    if (block.code.split("\n").includes(END)) throw new Error(`Block ${block.index} (${guide}:${block.line}) holds the line ${END}`);
    return [
      `printf 'start %s\\n' ${block.index} >> ${quote(state)}`,
      `printf '\\n== from-zero: block %s (%s)\\n' ${block.index} ${quote(`${guide}:${block.line}`)}`,
      `cat <<'${END}'`, block.code, END,
      block.code,
      `printf 'done %s\\n' ${block.index} >> ${quote(state)}`,
    ].join("\n");
  }).join("\n");
}

export async function runGuide(guide: string, cwd = process.cwd()): Promise<number> {
  const blocks = taggedBlocks(readFileSync(join(cwd, guide), "utf8"));
  if (blocks.length === 0) {
    console.error(`from-zero: ${guide} has no block tagged ${TAG}`);
    return 1;
  }
  const dir = mkdtempSync(join(tmpdir(), "from-zero-"));
  try {
    const state = join(dir, "block");
    const script = join(dir, "session.sh");
    writeFileSync(script, sessionScript(blocks, guide, state));
    const code = await Bun.spawn(["bash", "-euo", "pipefail", script], { cwd, stdio: ["inherit", "inherit", "inherit"] }).exited;
    const marks = existsSync(state) ? readFileSync(state, "utf8").split("\n") : [];
    const finished = marks.filter((mark) => mark.startsWith("done ")).length === blocks.length;
    if (code === 0 && finished) {
      console.log(`\nfrom-zero: ${blocks.length} blocks of ${guide} passed`);
      return 0;
    }
    const failed = blocks[Math.max(marks.filter((mark) => mark.startsWith("start ")).length, 1) - 1]!;
    const where = `block ${failed.index} (${guide}:${failed.line})`;
    if (code === 0) {
      console.error(`\nfrom-zero: ${where} ended the shell before its end, with exit 0, so the blocks after it never ran`);
      return 1;
    }
    console.error(`\nfrom-zero: ${where} failed with exit ${code}`);
    return code;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await runGuide(process.argv[2] ?? "CONTRIBUTING.md"));
