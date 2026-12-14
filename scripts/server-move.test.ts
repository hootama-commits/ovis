import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILES, git, LAYERS, move, read, repoOf, tree } from "./server-move.fixture.ts";

describe("server-move", () => {
  it("leaves a simulated importer's relative specifier for manual review", () => {
    const file = "apps/host/bundle.test.ts";
    const source = 'leavesBundle("apps/host/account/mailbox.ts", "../relay/identity.ts");\nconst self = import(`./bundle.test.ts?case=${name}`);\n';
    const root = repoOf({ [file]: source, "apps/host/relay/identity.ts": "", "relay/worker.ts": "" });
    const { code, out } = move(root, "--only", "relay");
    expect(read(root, file)).toBe(source);
    expect(code).toBe(2);
    expect(out).toContain(`${file}:1:`);
    expect(out).toContain("../relay/identity.ts");
  });

  it("moves only the selected root and preserves imports across both sides, including directory imports", () => {
    // a directory import, written out of a literal so this file's own import rule (extensions required) does not read it
    const directory = "../src/lib";
    const root = repoOf({
      "src/lib/index.ts": 'export { x } from "../../shared/x.js";\n',
      "shared/x.ts": `export const x = 1; export const lib = () => import("${directory}");\n`,
    });
    expect(move(root, "--only", "web").code).toBe(0);
    expect(read(root, "apps/web/src/lib/index.ts")).toContain('"../../../../shared/x.js"');
    expect(read(root, "shared/x.ts")).toContain('"../apps/web/src/lib"');
  });

  it("keeps a brace glob's tracked membership across moved and stationary roots", async () => {
    const root = repoOf({
      "src/x.ts": "", "scripts/x.ts": "", "other/no.ts": "",
      "scripts/scan.ts": 'const files = (pattern: string) => [...new Bun.Glob(pattern).scanSync({cwd: import.meta.dir + "/.."})];\nexport const source = files("{src,scripts}/**/*.ts");\n',
    });
    expect(move(root, "--only", "web").code).toBe(0);
    const scan = await import(join(root, "scripts/scan.ts"));
    expect(scan.source.sort()).toEqual(["apps/web/src/x.ts", "scripts/scan.ts", "scripts/x.ts"]);
  });

  it("updates a workflow's directory, file filter and cache key without changing remote URLs", () => {
    const root = repoOf({
      "src/x.ts": "",
      ".github/workflows/build.yml": "working-directory: src\npaths:\n  - 'src/**'\nkey: ${{ hashFiles('src/x.ts') }}\nurl: https://example.org/src/x.ts\n",
    });
    expect(move(root, "--only", "web").code).toBe(0);
    expect(read(root, ".github/workflows/build.yml")).toBe("working-directory: apps/web/src\npaths:\n  - 'apps/web/src/**'\nkey: ${{ hashFiles('apps/web/src/x.ts') }}\nurl: https://example.org/src/x.ts\n");
  });

  it("never substitutes a directory for the last word of a regexp or a bundled asset name", () => {
    const root = repoOf({
      "relay/x.ts": "", "index.html": "",
      "scripts/shell.ts": 'export const lost = /lost the relay/;\nexport const asset = "index.html";\n',
    });
    expect(move(root, "--only", "all").out).toContain("bare index.html");
    expect(read(root, "scripts/shell.ts")).toBe('export const lost = /lost the relay/;\nexport const asset = "index.html";\n');
  });

  it("moves literal checkout paths but not paths rooted at a shell variable", () => {
    const file = "scripts/setup.sh";
    const args = '"$src/node_modules" "${src}/scripts" "${src/lib/replacement}"';
    const root = repoOf({ "src/lib/x.ts": "", [file]: `printf '%s\\n' ${args} "src/lib/x.ts"\n` });
    const result = move(root, "--only", "web");
    expect(result.code, result.out).toBe(0);
    expect(read(root, file)).toBe(`printf '%s\\n' ${args} "apps/web/src/lib/x.ts"\n`);
  });

  it("moves a frozen baseline but keeps the paths it recorded at its commit", () => {
    const baseline = '{"commit":"199df986f7","sources":["src/lib/x.ts"]}\n';
    const root = repoOf({ "src/lib/x.ts": "", "src/lib/themes.legacy-baseline.json": baseline, "scripts/read.ts": 'export const at = "src/lib/x.ts";\n' });
    const result = move(root, "--only", "web");
    expect(result.code, result.out).toBe(0);
    expect(read(root, "apps/web/src/lib/themes.legacy-baseline.json")).toBe(baseline);
    expect(read(root, "scripts/read.ts")).toBe('export const at = "apps/web/src/lib/x.ts";\n');
  });

  it("reports moved folder pieces used by a CI script to stage or load a separate tree", () => {
    const file = "scripts/pwa-browser-qa.ts";
    const lines = [
      'const entry = join(tree, "integrations", "adapter.ts");',
      'for (const dir of ["integrations", "untouched"]) copy(join(root, dir), join(stage, dir));',
      'const generated = `${stage}/integrations/${name}.js`;',
      'const other = `${stage}/untouched/${name}.js`;',
      'const built = join(import.meta.dir, "../integrations", `${name}.js`);',
      'const imported = `${tree}/integrations/adapter.ts`;',
      'const all = join(repo, "server");',
    ];
    const source = lines.join("\n") + "\n";
    const root = repoOf({
      "integrations/adapter.ts": "", "untouched/a.ts": "", "server/a.ts": "", "server/main.ts": "", [file]: source,
    });
    const { code, out } = move(root, "--only", "host");
    expect(code).toBe(2);
    for (const line of [1, 2, 3, 5, 6, 7]) expect(out).toContain(`${file}:${line}:`);
    expect(out).not.toContain(`${file}:4:`);
    expect(read(root, file)).toBe(source);
  });

  it("moves package script paths but keeps script names, pin values and ratchet values", () => {
    const root = repoOf({
      "src/x.ts": "",
      "package.json": '{"scripts":{"src":"bun src/x.ts","check":"bun run src && bun test src"}}',
      ".claude/skills/verify-x/pins.json": '{"src/x.ts#v1":"src/x.ts"}',
      "scripts/ratchets/sizes.json": '{"src/x.ts":"src/x.ts"}',
    });
    expect(move(root, "--only", "web").code).toBe(0);
    expect(JSON.parse(read(root, "package.json")).scripts).toEqual({ src: "bun apps/web/src/x.ts", check: "bun run src && bun test apps/web/src" });
    expect(JSON.parse(read(root, ".claude/skills/verify-x/pins.json"))).toEqual({ "apps/web/src/x.ts#v1": "src/x.ts" });
    expect(JSON.parse(read(root, "scripts/ratchets/sizes.json"))).toEqual({ "apps/web/src/x.ts": "src/x.ts" });
  });

  it("updates a project's include and paths, and resolves extends from the project's new directory", () => {
    const root = repoOf({
      "src/x.ts": "", "tsconfig.json": '{"include":["src"],"compilerOptions":{"paths":{"@x":["./src/x.ts"]}}}',
      "tui/tsconfig.json": '{"extends":"../tsconfig.json","include":["../src"]}',
    });
    expect(move(root, "--only", "all").code).toBe(0);
    expect(JSON.parse(read(root, "tsconfig.json"))).toEqual({ include: ["apps/web/src"], compilerOptions: { paths: { "@x": ["./apps/web/src/x.ts"] } } });
    expect(JSON.parse(read(root, "apps/tui/tsconfig.json"))).toEqual({ extends: "../../tsconfig.json", include: ["../web/src"] });
  });

  it("reads tsconfig files as JSONC, including a leading notice and trailing commas", () => {
    const config = '/* Apache-2.0 notice */\n{\n  "include": [/* web */ "src",], // source files\n}\n';
    const root = repoOf({ "src/x.ts": "", "tsconfig.json": config });
    const planned = move(root, "--only", "web", "--plan");
    expect(planned.out).not.toContain("JSON Parse error");
    expect(planned.code).toBe(0);
    expect(read(root, "tsconfig.json")).toBe(config);
    const result = move(root, "--only", "web");
    expect(result.code, result.out).toBe(0);
    expect(read(root, "tsconfig.json")).toBe(config.replace('"src"', '"apps/web/src"'));
  });

  it("takes a per-file package row before its original root and retargets host layer rows exactly once", () => {
    const root = repoOf({
      "server/layers.ts": LAYERS, "server/widget.ts": 'import "../shared/x.ts";\n', "server/gadget.ts": "",
      "shared/x.ts": "", "shared/other.ts": "",
      "scripts/ratchets/package-files.json": '{"packages/crypto":["shared/x.ts"]}',
      "scripts/ratchets/roots.json": '{"host":"server","web":"src"}',
    });
    const before = tree(root);
    expect(move(root, "--only", "all", "--plan").code).toBe(0);
    expect(tree(root)).toBe(before);
    expect(move(root, "--only", "all").code).toBe(0);
    expect(read(root, "packages/crypto/x.ts")).toBe("");
    expect(read(root, "packages/protocol/other.ts")).toBe("");
    expect(read(root, "apps/host/panes/gadget.ts")).toBe("");
    expect(read(root, "apps/host/layers.ts")).not.toContain('"widget.ts": "platform"');
    expect(JSON.parse(read(root, "scripts/ratchets/roots.json")).host).toBe("apps/host");
    const moved = tree(root);
    expect(move(root, "--only", "all").out).toContain("moved 0 files");
    expect(tree(root)).toBe(moved);
  });

  it("refuses a glob that would silently include additional files in a destination", () => {
    const root = repoOf({
      "src/x.ts": "", "src/y.ts": "", "apps/web/src/not-from-src.ts": "",
      "scripts/scan.ts": 'export const pattern = "src/*.ts";\n',
    });
    const before = tree(root);
    expect(move(root, "--only", "web").code).toBe(1);
    expect(tree(root)).toBe(before);
  });

  it("keeps a resident workspace manifest outside the moved workflow filter", () => {
    const root = repoOf({
      "server/a.ts": "", "apps/host/package.json": "{}",
      ".github/workflows/host.yml": "paths:\n  - 'server/**'\n",
    });
    expect(move(root, "--only", "host").code).toBe(0);
    expect(read(root, ".github/workflows/host.yml")).toBe("paths:\n  - 'apps/host/a.ts'\n");
  });

  it("does not move a more specific root in its parent's wave, or lose a file-only package's references", () => {
    const root = repoOf({
      "app/package.json": "{}", "app/electron/main.ts": "",
      "shared/relay-mux.ts": "", "docs/mux.md": "`shared/relay-mux.ts`\n",
    });
    expect(move(root, "--only", "mobile", "mux").code).toBe(0);
    expect(read(root, "apps/mobile/package.json")).toBe("{}");
    expect(read(root, "app/electron/main.ts")).toBe("");
    expect(read(root, "docs/mux.md")).toBe("`packages/mux/relay-mux.ts`\n");
  });

  it("refuses a moved entry reference even when its relative spelling would not change", () => {
    const root = repoOf({
      "server/layers.ts": LAYERS, "server/widget.ts": "", "server/gadget.ts": "", "server/worker.ts": "",
      "server/index.ts": 'export const worker = new URL("./worker.ts", import.meta.url);\n',
    });
    const before = tree(root);
    expect(move(root, "--only", "host").code).toBe(1);
    expect(tree(root)).toBe(before);
  });

  it("moves a TSX test with its explicitly mapped source unless the test has its own row", () => {
    const root = repoOf({
      "src/Panel.tsx": "",
      "src/Panel.test.tsx": "",
      "src/Panel.browser.test.tsx": "",
      "scripts/ratchets/package-files.json": '{"packages/ui":["src/Panel.tsx"],"packages/browser":["src/Panel.browser.test.tsx"]}',
    });
    expect(move(root, "--only", "ui").code).toBe(0);
    expect(git(root, "ls-files", "packages/ui", "src").trim().split("\n")).toEqual([
      "packages/ui/Panel.test.tsx", "packages/ui/Panel.tsx", "src/Panel.browser.test.tsx",
    ]);
    expect(move(root, "--only", "browser").code).toBe(0);
    expect(read(root, "packages/browser/Panel.browser.test.tsx")).toBe("");
  });

  it("leaves a qualified files call for manual review when its glob needs to split", () => {
    const source = 'export const source = scanner.files("{src,scripts}/**/*.ts");\n';
    const root = repoOf({ "src/x.ts": "", "scripts/scan.ts": source });
    const { code, out } = move(root, "--only", "web");
    expect(code).toBe(2);
    expect(out).toContain("scripts/scan.ts:1:");
    expect(read(root, "scripts/scan.ts")).toBe(source);
  });

  it("refuses an empty glob whose new directory already holds a match", () => {
    const root = repoOf({
      "src/sub/banner.txt": "",
      "apps/web/src/sub/foreign.ts": "",
      "scripts/scan.ts": 'export const pattern = "src/sub/*.ts";\n',
    });
    const before = tree(root);
    const { code, out } = move(root, "--only", "web");
    expect(code).toBe(1);
    expect(out).toContain("scripts/scan.ts:1: the glob src/sub/*.ts");
    expect(tree(root)).toBe(before);
  });

  it("reports root scripts that rely on the implicit Vite config or HTML entry", () => {
    const manifest = '{"scripts":{"dev":"bun --bun vite","build:shell":"bun --bun vite build --mode shell","preview":"vite preview","note":"echo vite"}}';
    const root = repoOf({ "vite.config.ts": "", "index.html": "", "package.json": manifest });
    const { code, out } = move(root, "--only", "web");
    expect(code).toBe(2);
    expect(out.match(/package\.json scripts\.[\w:-]+(?=: )/g)).toEqual([
      "package.json scripts.dev", "package.json scripts.build:shell", "package.json scripts.preview",
    ]);
    expect(out).toContain("implicit Vite config or HTML entry");
    expect(read(root, "package.json")).toBe(manifest);
  });

  it("refuses a join to a bundled entry even when the relative path stays the same", () => {
    const root = repoOf({
      "server/layers.ts": LAYERS, "server/widget.ts": "", "server/gadget.ts": "", "server/worker.ts": "",
      "server/index.ts": 'import { join } from "node:path";\nexport const worker = join(import.meta.dir, "worker.ts");\n',
    });
    const before = tree(root);
    const { code, out } = move(root, "--only", "host");
    expect(code).toBe(1);
    expect(out).toContain("server/index.ts:2 names the thread entry apps/host/worker.ts");
    expect(tree(root)).toBe(before);
  });

  it("reports an included file lost when an excluded and an included directory converge", () => {
    const root = repoOf({
      "tsconfig.json": '{"include":["server","integrations"],"exclude":["server/integrations"]}',
      "server/integrations/excluded.ts": "",
      "integrations/included.ts": "",
    });
    const { code, out } = move(root, "--only", "host");
    expect(code).toBe(2);
    expect(out).toContain("tsconfig.json: apps/host/integrations/included.ts");
    expect(out).not.toContain("tsconfig.json: apps/host/integrations/excluded.ts");
  });

  it("moves a pending file and its test only in their final workspace's wave", () => {
    const root = repoOf({
      "scripts/ratchets/moves.json": '{"prefixes":{"server":"apps/host","server/platform":"apps/platform"},"files":{"server/gadget.ts":"packages/tools/gadget.ts"}}',
      "server/layers.ts": LAYERS,
      "server/widget.ts": "",
      "server/widget.test.ts": "",
      "server/gadget.ts": "",
    });
    const host = move(root, "--only", "host", "--plan");
    expect(host.code).toBe(0);
    expect(host.out).not.toMatch(/^server\/(?:widget|gadget)/m);
    expect(move(root, "--only", "host").code).toBe(0);
    expect(read(root, "apps/host/layers.ts")).toBe(LAYERS);
    expect(move(root, "--only", "platform").code).toBe(0);
    expect(git(root, "ls-files", "apps/platform").trim().split("\n")).toEqual(["apps/platform/widget.test.ts", "apps/platform/widget.ts"]);
    expect(read(root, "apps/host/layers.ts")).not.toContain('"widget.ts": "platform"');
    expect(read(root, "apps/host/layers.ts")).toContain('"gadget.ts": "panes"');
    expect(move(root, "--only", "tools").code).toBe(0);
    expect(read(root, "packages/tools/gadget.ts")).toBe("");
    expect(read(root, "apps/host/layers.ts")).not.toContain('"gadget.ts": "panes"');
  });

  it("reports each protected conventions reference to the moved Vite config without editing it", () => {
    const file = "scripts/conventions.test.ts";
    const source = 'const sources = ["vite.config.ts"];\n\nconst buildScripts = ["vite.config.ts"];\n';
    const root = repoOf({ "vite.config.ts": "", [file]: source });
    const { code, out } = move(root, "--only", "web");
    expect(code).toBe(2);
    expect(out).toContain(`${file}:1:`);
    expect(out).toContain(`${file}:3:`);
    expect(read(root, file)).toBe(source);
    expect(read(root, "apps/web/vite.config.ts")).toBe("");
  });

  it("moves a folder's files with their tests, rewrites what names them, and deletes their rows", () => {
    const root = repoOf(FILES);
    const first = move(root, "platform");
    expect(first.out).toContain("moved 2 files (1 tests) for platform");
    expect(git(root, "status", "--short", "--", "server/platform")).toContain("server/platform/widget.test.ts");
    expect(read(root, "server/platform/widget.ts")).toContain('from "../gadget.ts"');

    const second = move(root, "panes");
    expect(second.code).toBe(0);
    expect(read(root, "server/platform/widget.ts")).toBe([
      'import { join } from "node:path";',
      'import { gadget } from "../panes/gadget.ts";',
      'export const fixture = join(import.meta.dir, "../fixtures/w.txt");',
      'export const data = new URL("../data.json", import.meta.url);',
      "export const here = import.meta.dir;",
      "export const widget = () => gadget;",
      "",
    ].join("\n"));
    expect(read(root, "server/platform/widget.test.ts")).toContain('mock.module("../panes/gadget.ts"');
    expect(read(root, "server/index.ts")).toContain('from "./platform/widget.ts"');
    expect(read(root, ".github/workflows/ci.yml")).toContain("- 'server/platform/widget.ts'\n      - 'server/panes/gad*'");
    expect(read(root, ".claude/skills/verify-widget/pins.json")).toContain('"server/platform/widget.ts#widget": "5f2b"');
    expect(read(root, "scripts/ratchets/long-files.json")).toContain('"server/panes/gadget.ts": 1600');
    expect(JSON.parse(read(root, "scripts/ratchets/import-cycles.json"))).toEqual([["server/index.ts", "server/panes/gadget.ts"]]);
    expect(read(root, "scripts/build.ts")).toContain('join(root, "server", "platform", "widget.ts")');
    expect(read(root, "docs/widget.md")).toBe("The [widget](../server/platform/widget.ts) reads `server/panes/gadget.ts`.\n");
    expect(read(root, "CHANGELOG.md")).toBe(FILES["CHANGELOG.md"]!);
    expect(read(root, "server/layers.ts")).toContain("export const PENDING: Record<string, string> = {\n};\n");
  });

  it("lists what it cannot rewrite, and leaves it as written", () => {
    const root = repoOf(FILES);
    const { code, out } = move(root, "platform", "panes");
    expect(code).toBe(2);
    expect(out).toContain("check by hand (1):\n  server/platform/widget.ts:5: import.meta.dir used in a way this tool does not read");
  });

  it("changes nothing on a second run, and gives the same tree in waves as in one run", () => {
    const waves = repoOf(FILES);
    move(waves, "platform");
    move(waves, "panes");
    const once = repoOf(FILES);
    move(once, "platform", "panes");
    expect(tree(waves)).toBe(tree(once));
    const again = move(once, "platform", "panes");
    expect(again.code).toBe(0);
    expect(again.out).toContain("moved 0 files");
    expect(tree(once)).toBe(tree(waves));
  });

  it("refuses a file that names a thread's entry from its own place, and changes nothing", () => {
    const root = repoOf({
      ...FILES,
      "server/layers.ts": LAYERS.replace('"widget.ts": "platform",', '"widget.ts": "platform",\n  "pool.ts": "platform",'),
      "server/pool.ts": 'export const worker = new URL("./worker.ts", import.meta.url);\n',
    });
    const before = tree(root);
    const { code, out } = move(root, "platform");
    expect(code).toBe(1);
    expect(out).toContain('server/pool.ts:1 names the thread entry server/worker.ts from its own place');
    expect(out).toContain('ask threadEntry("worker.ts") of server/entries.ts');
    expect(tree(root)).toBe(before);
  });

  it("never rewrites the text it keeps, though it names a moved file, and says where it kept it", () => {
    const mark = "Generated by the herdr web UI's status-line installer (server/statusline-install.ts); do not edit.";
    const root = repoOf({
      ...FILES,
      "server/layers.ts": LAYERS.replace('"widget.ts": "platform",', '"widget.ts": "platform",\n  "statusline-install.ts": "platform",'),
      // in two pieces, so that the moves of this repository's own files leave the fixture's path alone
      ["server/" + "statusline-install.ts"]: `// moves with server/widget.ts\nexport const GENERATED = ${JSON.stringify(mark)};\n`,
    });
    const { out } = move(root, "platform");
    expect(read(root, "server/platform/statusline-install.ts")).toBe(`// moves with server/platform/widget.ts\nexport const GENERATED = ${JSON.stringify(mark)};\n`);
    expect(out).toContain("kept as written (1):\n  server/platform/statusline-install.ts:2: the status line's mark");
  });

  it("lists a regular expression that matches a moved file at one of its places only", () => {
    const root = repoOf({
      ...FILES,
      "scripts/picks.ts": "export const old = /^server\\/widget\\.ts$/;\nexport const either = /^server\\/(?:[\\w-]+\\/)*widget\\.ts$/;\nexport const built = new RegExp(\"server/gadget\");\n",
    });
    const { out } = move(root, "platform", "panes");
    expect(out).toContain("scripts/picks.ts:1: a regular expression matches server/widget.ts on one side of its move only");
    expect(out).toContain("scripts/picks.ts:3: a regular expression matches server/gadget.ts on one side of its move only");
    expect(out).not.toContain("scripts/picks.ts:2:");
  });

  it("rewrites every text file but release history, and leaves binary files alone", () => {
    const binary = "PNG\u0000server/widget.ts";
    const root = repoOf({
      ...FILES,
      "server/layers.ts": `// server/widget.ts is pending\n${LAYERS}`,
      "app/Link.java": "/** as server/widget.ts does */\n",
      "app/Link.swift": "/// as server/widget.ts does\n",
      "app/icon.png": binary,
    });
    move(root, "platform");
    expect(read(root, "app/Link.java")).toBe("/** as server/platform/widget.ts does */\n");
    expect(read(root, "app/Link.swift")).toBe("/// as server/platform/widget.ts does\n");
    expect(read(root, "app/icon.png")).toBe(binary);
    expect(read(root, "server/layers.ts")).toStartWith("// server/platform/widget.ts is pending\n");
  });

  it("deletes a PENDING row however it is written, and refuses a table it cannot read", () => {
    const rows = "  'widget.ts': 'platform', // first\n  \"gadget.ts\":\"panes\", \"other.ts\": \"platform\",\n";
    const root = repoOf({
      ...FILES,
      "server/layers.ts": LAYERS.replace('  "widget.ts": "platform",\n  "gadget.ts": "panes",\n', rows),
      "server/other.ts": "export const other = 1;\n",
    });
    expect(move(root, "panes").code).toBe(0);
    expect(read(root, "server/layers.ts")).toContain("{\n  'widget.ts': 'platform', // first\n  \"other.ts\": \"platform\",\n};");
    // widget.ts's import.meta.dir is left to a person, which is no refusal
    expect(move(root, "platform").code).toBe(2);
    expect(read(root, "server/layers.ts")).toContain("export const PENDING: Record<string, string> = {\n};\n");

    const spread = repoOf({ ...FILES, "server/layers.ts": `const MORE = { "gadget.ts": "panes" };\n${LAYERS.replace('  "gadget.ts": "panes",\n', "  ...MORE,\n")}` });
    const before = tree(spread);
    const refused = move(spread, "platform");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("server/layers.ts PENDING, line 7: ...MORE");
    expect(tree(spread)).toBe(before);
  });

  it("refuses a target that any file in the working tree holds, and moves nothing", () => {
    const root = repoOf(FILES);
    // untracked, and the second of the run's moves: the first would be done when the second failed
    mkdirSync(join(root, "server/panes"), { recursive: true });
    writeFileSync(join(root, "server/panes/gadget.ts"), "export const mine = 1;\n");
    const { code, out } = move(root, "platform", "panes");
    expect(code).toBe(1);
    expect(out).toContain("server/gadget.ts -> server/panes/gadget.ts: a file is already there.");
    expect(git(root, "status", "--porcelain")).toBe("?? server/panes/\n");
  });

  it("rewrites a .js specifier of a moved .ts file, and keeps it .js", () => {
    const root = repoOf({
      ...FILES,
      "server/index.ts": 'import { widget } from "./widget.js";\nexport const started = widget();\n',
      "server/widget.ts": FILES["server/widget.ts"]!.replace('"./gadget.ts"', '"./gadget.js"'),
    });
    const { out } = move(root, "platform");
    expect(read(root, "server/index.ts")).toContain('from "./platform/widget.js"');
    expect(read(root, "server/platform/widget.ts")).toContain('from "../gadget.js"');
    expect(out).not.toContain(".js");
  });

  it("lists a moved file's own place handed to a call that builds no path from it", () => {
    const root = repoOf({
      ...FILES,
      "server/widget.ts": `${FILES["server/widget.ts"]!}import { readdirSync } from "node:fs";\nexport const listed = readdirSync(import.meta.dir);\nexport const folder = join(import.meta.dir);\n`,
    });
    const { code, out } = move(root, "platform");
    expect(code).toBe(2);
    expect(out).toContain("server/platform/widget.ts:8: import.meta.dir used in a way this tool does not read");
    expect(out).toContain("server/platform/widget.ts:9: import.meta.dir used in a way this tool does not read");
  });

  it("refuses a row whose file is gone", () => {
    const root = repoOf({ ...FILES, "server/layers.ts": LAYERS.replace('"widget.ts": "platform",', '"widget.ts": "platform",\n  "gone.ts": "platform",') });
    const { code, out } = move(root, "platform");
    expect(code).toBe(1);
    expect(out).toContain("server/layers.ts PENDING names server/gone.ts, which is not here: delete the row.");
  });
});
