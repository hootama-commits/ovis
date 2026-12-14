import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { relativeImports, repo } from "./source-scan.ts";

// Wrangler writes paths relative to the config into both the JS and its source map.
// Keep the release layout one directory below the checkout, with the real packages/
// and installed packages alongside it. Only module paths crossing that boundary move.
const command = process.argv.slice(2);
if (!command.length) throw new Error("Usage: bun scripts/with-relay-build-layout.ts <command> [arguments...]");
const source = join(repo, "apps/relay");
const stage = mkdtempSync(join(repo, ".relay-build-"));
try {
  cpSync(source, stage, { recursive: true, filter: (path) => !["node_modules", ".wrangler"].includes(basename(path)) });
  for (const file of new Bun.Glob("**/*.{ts,js,mjs}").scanSync({ cwd: stage })) {
    const dest = join(stage, file);
    const code = readFileSync(dest, "utf8");
    let moved = code;
    for (const { specifier, start, end } of relativeImports(file, code).reverse()) {
      const target = resolve(source, dirname(file), specifier);
      const fromRoot = relative(source, target);
      if (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`)) continue;
      const path = relative(dirname(dest), target).split(sep).join("/");
      moved = moved.slice(0, start) + path + moved.slice(end);
    }
    if (moved !== code) writeFileSync(dest, moved);
  }
  process.exitCode = await Bun.spawn(command, { cwd: stage, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
