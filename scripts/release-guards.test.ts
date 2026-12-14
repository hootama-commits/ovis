import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUNDLE_PLATFORMS, BUNDLE_WORKFLOW, bundleInput, bunPins, bundleProblems, check, DEPLOYED_FILE, gatesAt, type Get, manifestUrl, publishedProblems, releaseCheck, WORKER_SOURCES, workerFingerprint, workerProblems } from "./release-guards.ts";
import { ARTIFACT_KINDS, gateProblems, GATES_FILE, gatesFor, readArtifactKinds, readGates, treeGateProblems } from "./release-gates.ts";
import { bundleManifestSource } from "../apps/host/services/machines/remote-bundle.ts";
import { REMOTE_BUNDLE_VERSION } from "../packages/protocol/machines.ts";

const made: string[] = [];
const ID = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
const run = (dir: string, ...args: string[]): void => {
  const result = spawnSync("git", ["-C", dir, ...ID, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
};
afterEach(() => { for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("bundleProblems", () => {
  it("passes a bundle published from these inputs, or one raised and not yet published", () => {
    expect(bundleProblems({ version: 27, published: [26, 27], changed: [], publishing: false })).toEqual([]);
    expect(bundleProblems({ version: 28, published: [26, 27], changed: null, publishing: false })).toEqual([]);
    expect(bundleProblems({ version: 27, published: [26, 27], changed: [], publishing: true })).toEqual([]);
  });

  it("fails a release whose server changed under a bundle number that is already published", () => {
    const [problem] = bundleProblems({ version: 27, published: [27], changed: ["apps/host/index.ts"], publishing: false });
    expect(problem).toContain("apps/host/index.ts");
    expect(problem).toContain("from 27 to 28");
  });

  it("fails the Release run until the raised bundle is published, and a number below a published one", () => {
    expect(bundleProblems({ version: 28, published: [27], changed: null, publishing: true })[0]).toContain("Push the tag remote-v28");
    expect(bundleProblems({ version: 26, published: [27], changed: [], publishing: false })[0]).toContain("raise it to 28");
  });

  it("counts what the bundle runs, not its tests, docs or fixtures", () => {
    expect(["apps/host/index.ts", "packages/protocol/machines.ts", "apps/host/integrations/gjc.ts", "bun.lock", "patches/x.patch", "scripts/build-remote-bundle.ts", "scripts/server-artifact.ts", "scripts/install-gjc-integration.ts", "scripts/install-pi-integration.ts", "apps/host/integrations/pi-ask.ts", "scripts/pty-sidecar.ts", "crates/pty-sidecar/src/main.rs", "crates/pty-sidecar/Cargo.lock"].every(bundleInput)).toBe(true);
    expect(["apps/host/index.test.ts", "apps/host/integrations/gjc.test.ts", "scripts/install-gjc-integration.test.ts", "scripts/install-pi-integration.test.ts", "apps/host/AGENTS.md", "apps/host/fixtures/a.json", "apps/web/src/App.tsx", "serverless.ts", "scripts/release-notes.ts", "crates/pty-sidecar/README.md"].some(bundleInput)).toBe(false);
  });
});

describe("publishedProblems", () => {
  const github = (files: Record<string, unknown>): Get => async (url, init) => {
    if (init.method === "HEAD") return new Response(null, { status: 200 });
    if (!(url in files)) return new Response("Not Found", { status: 404 });
    const file = files[url];
    if (typeof file === "number") return new Response("x", { status: 206, headers: { "content-range": `bytes 0-0/${file}` } });
    return new Response(typeof file === "string" ? file : JSON.stringify(file), { status: 200 });
  };
  const asset = (platform: string) => `https://github.com/ovis-sh/ovis/releases/download/remote-v39/herdr-web-ui-${platform}.tgz`;
  const manifest = (version: string, platforms = BUNDLE_PLATFORMS) => ({ version, assets: Object.fromEntries(platforms.map((platform) => [platform, { url: asset(platform), sha256: "a".repeat(64) }])) });
  const archives: Record<string, number> = Object.fromEntries(BUNDLE_PLATFORMS.map((platform) => [asset(platform), 214_845_782]));

  it("reads the manifest URL remote PCs download, for every platform the bundle workflow publishes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "hwc-bundles-"));
    made.push(directory);
    for (const platform of BUNDLE_PLATFORMS) expect(await bundleManifestSource(platform, { directory, manifest: "" })).toBe(manifestUrl(Number(REMOTE_BUNDLE_VERSION)));
    const published = /assert len\(result\['assets'\]\) == (\d+)/.exec(readFileSync(join(import.meta.dir, "..", BUNDLE_WORKFLOW), "utf8"))?.[1];
    expect(BUNDLE_PLATFORMS).toHaveLength(Number(published));
  });

  it("passes a bundle whose manifest and archives are all published", async () => {
    expect(await publishedProblems(39, github({ [manifestUrl(39)]: manifest("39"), ...archives }))).toEqual([]);
  });

  it("fails a bundle that is only tagged, while its workflow has not published the manifest", async () => {
    const [problem] = await publishedProblems(39, github(archives));
    expect(problem).toContain("remote-v39 is tagged but not published");
    expect(problem).toContain(`${manifestUrl(39)} answered 404`);
    const offline: Get = async () => { throw new Error("getaddrinfo ENOTFOUND github.com"); };
    expect((await publishedProblems(39, offline))[0]).toContain("ENOTFOUND");
  });

  it("fails a manifest of another version, one missing a platform, and an archive that cannot be downloaded", async () => {
    expect((await publishedProblems(39, github({ [manifestUrl(39)]: manifest("38"), ...archives })))[0]).toContain('names version "38"');
    expect((await publishedProblems(39, github({ [manifestUrl(39)]: null, ...archives })))[0]).toContain("names version null");
    expect((await publishedProblems(39, github({ [manifestUrl(39)]: manifest("39", BUNDLE_PLATFORMS.slice(1)), ...archives })))[0]).toContain("no bundle for linux-x64");
    const { [asset("win32-x64")]: _, ...partial } = archives;
    expect((await publishedProblems(39, github({ [manifestUrl(39)]: manifest("39"), ...partial })))[0]).toContain(`${asset("win32-x64")} answered 404`);
    expect((await publishedProblems(39, github({ [manifestUrl(39)]: manifest("39"), ...archives, [asset("linux-arm64")]: 0 })))[0]).toContain(`${asset("linux-arm64")} is empty`);
  });

  it("fails an archive that announces its size but never delivers its first byte", async () => {
    const broken = (body: () => ReadableStream<Uint8Array> | null): Get => async (url, init) => {
      if (url === manifestUrl(39)) return github({ [manifestUrl(39)]: manifest("39") })(url, init);
      return new Response(body(), { status: 206, headers: { "content-range": "bytes 0-0/100" } });
    };
    const failing = () => new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error("connection reset")); } });
    expect((await publishedProblems(39, broken(failing)))[0]).toContain(`${asset("linux-x64")} failed before its first byte (connection reset)`);
    expect((await publishedProblems(39, broken(() => null)))[0]).toContain(`${asset("linux-x64")} is empty`);
    expect((await publishedProblems(39, broken(() => new ReadableStream({ start(controller) { controller.close(); } }))))[0]).toContain(`${asset("linux-x64")} is empty`);
  });

  it("passes an archive of undeclared size once its first byte arrives, and fails one that declares zero bytes", async () => {
    const whole = (headers: Record<string, string>): Get => async (url, init) => {
      if (url === manifestUrl(39)) return github({ [manifestUrl(39)]: manifest("39") })(url, init);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); controller.close(); } }), { status: 200, headers });
    };
    const response = await whole({})(asset("linux-x64"), {});
    expect(response.headers.get("content-length")).toBeNull();
    expect(await publishedProblems(39, whole({}))).toEqual([]);
    expect((await publishedProblems(39, whole({ "content-length": "0" })))[0]).toContain(`${asset("linux-x64")} is empty`);
  });

  it("fails a manifest remote PCs would refuse as too large, and one that is not JSON", async () => {
    const padded = JSON.stringify({ ...manifest("39"), padding: "x".repeat(1024 * 1024) });
    expect((await publishedProblems(39, github({ [manifestUrl(39)]: padded, ...archives })))[0]).toContain("is larger than remote PCs accept");
    expect((await publishedProblems(39, github({ [manifestUrl(39)]: "<html>", ...archives })))[0]).toContain("is not JSON");
  });
});

describe("workerProblems", () => {
  it("passes the recorded deploy and tells how to deploy and record any other source", () => {
    const current = workerFingerprint(["worker", "schema"]);
    expect(workerProblems(current, current)).toEqual([]);
    expect(workerFingerprint(["worker", "schema\r\n"])).toBe(workerFingerprint(["worker", "schema\n"]));
    expect(workerProblems(workerFingerprint(["worker", "schema with attachLimit"]), current)[0]).toContain("bun scripts/release-guards.ts --worker-deployed");
    expect(workerProblems(current, undefined)).toHaveLength(1);
  });

  it("keeps the fingerprint when the sources move, and changes it for any other edit", () => {
    const worker = (from: string, body = "export default { fetch };") => `import { schema } from "${from}telemetry.ts";\nimport type { T } from '${from}telemetry.ts';\nconst late = await import("${from}telemetry.ts");\n${body}\n`;
    const before = workerFingerprint([worker("../shared/"), "export const schema = 1;"]);
    expect(workerFingerprint([worker("../../packages/protocol/"), "export const schema = 1;"])).toBe(before);
    expect(workerFingerprint([worker("./"), "export const schema = 1;"])).toBe(before);
    // a changed line of the Worker or of the pinned schema file
    expect(workerFingerprint([worker("../shared/", "export default { fetch, scheduled };"), "export const schema = 1;"])).not.toBe(before);
    expect(workerFingerprint([worker("../shared/"), "export const schema = 2;"])).not.toBe(before);
    // an import of a different file, wherever it sits
    expect(workerFingerprint([worker("../packages/protocol/").replace('"../packages/protocol/telemetry.ts"', '"../packages/protocol/telemetry-v2.ts"'), "export const schema = 1;"])).not.toBe(before);
    // import-looking text inside a string is what the Worker answers, not an import
    const answers = (path: string) => `export default { fetch: () => new Response(\`import("${path}schema.ts")\`) };\n`;
    expect(workerFingerprint([answers("./old/"), "s"])).not.toBe(workerFingerprint([answers("./new/"), "s"]));
    // a package import is code, not a place: it is kept as written
    expect(workerFingerprint([worker("../packages/protocol/").replace('"../packages/protocol/telemetry.ts"', '"telemetry.ts"'), "export const schema = 1;"])).not.toBe(before);
  });
});

describe("release gates", () => {
  const gate = { id: "G-1", what: "The host half ships with the web half.", when: { path: "host.ts", contains: "SENDS_X" }, requires: [{ path: "web.ts", contains: "handlesX" }, { path: "notice.tsx", contains: "X notice" }] };
  const tree = (files: Record<string, string>) => (path: string) => files[path] ?? null;

  it("fails a tree with the host half and not the web half, naming what is missing", () => {
    const problems = gateProblems(tree({ "host.ts": "export const SENDS_X = 1;", "web.ts": "function handlesX() {}" }), [gate]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Release gate G-1");
    expect(problems[0]).toContain('notice.tsx lacks "X notice"');
    expect(problems[0]).not.toContain("web.ts lacks");
  });

  it("passes both halves, and a tree without the host half", () => {
    expect(gateProblems(tree({ "host.ts": "SENDS_X", "web.ts": "handlesX", "notice.tsx": "X notice" }), [gate])).toEqual([]);
    expect(gateProblems(tree({ "web.ts": "nothing" }), [gate])).toEqual([]);
  });

  it("lets main hold a pending gate's first half before the rest lands, and still refuses it for a release", () => {
    const pending = { ...gate, pending: { issue: 1, until: "2026-12-20" } };
    const firstHalf = tree({ "host.ts": "SENDS_X" });
    expect(treeGateProblems(firstHalf, [pending], "2026-12-11")).toEqual([]);
    expect(gateProblems(firstHalf, [pending]).join("\n")).toContain("Release gate G-1");
    // a gate without it is held on main as before
    expect(treeGateProblems(firstHalf, [gate], "2026-12-11").join("\n")).toContain("Release gate G-1");
  });

  it("ends a pending gate on its date, at most 30 days ahead, and takes only an issue and a date", () => {
    const pending = (until: string) => ({ ...gate, pending: { issue: 1, until } });
    const firstHalf = tree({ "host.ts": "SENDS_X" });
    expect(treeGateProblems(firstHalf, [pending("2026-12-11")], "2026-12-11")).toEqual([]);
    expect(treeGateProblems(firstHalf, [pending("2026-12-10")], "2026-12-11").join("\n")).toContain("ran out after 2026-12-10");
    expect(treeGateProblems(firstHalf, [pending("2027-01-10")], "2026-12-11")).toEqual([]);
    expect(treeGateProblems(firstHalf, [pending("2027-01-11")], "2026-12-11").join("\n")).toContain("more than 30 days ahead");
    for (const mark of ["#1", "", { issue: 0, until: "2026-12-20" }, { issue: "1", until: "2026-12-20" }, { issue: 1, until: "2026-02-30" }, { issue: 1, until: "soon" }, { issue: 1, until: "2026-12-20", note: "x" }]) {
      expect(() => readGates(JSON.stringify({ gates: [{ ...gate, pending: mark }] }))).toThrow("pending mark");
    }
  });

  it("holds the host, the bridge and the desktop app to SSH-1 while the channel lacks its hardening, and nothing else", () => {
    const gates = readGates(readFileSync(join(import.meta.dir, "..", GATES_FILE), "utf8"));
    // the channel alone: none of the markers its hardening adds, each named as missing, whatever the gate file lists
    const ssh1 = gates.find((gate) => gate.id === "SSH-1")!;
    const channelOnly = (path: string) => (path === "apps/host/services/machines/bridge-channel.ts" ? 'export const CHANNEL = "ovis-bridge-channel/1";' : null);
    const hardening = ssh1.requires.map((half) => `${half.path} lacks "${half.contains}"`);
    expect(hardening.length).toBeGreaterThan(0);
    for (const kind of ARTIFACT_KINDS) {
      const problems = gateProblems(channelOnly, gatesFor(gates, [kind]));
      const held = ["host", "bridge", "desktop"].includes(kind);
      expect([kind, problems.map((problem) => problem.slice(0, problem.indexOf(":")))]).toEqual([kind, held ? ["Release gate SSH-1"] : []]);
      if (held) for (const marker of hardening) expect([kind, problems[0]]).toEqual([kind, expect.stringContaining(marker)]);
    }
  });

  // written out, not read from the gate file: a marker lost from SSH-1 there fails here
  it("holds SSH-1 to every marker of the bridge channel's hardening", () => {
    const ssh1 = readGates(readFileSync(join(import.meta.dir, "..", GATES_FILE), "utf8")).find((gate) => gate.id === "SSH-1")!;
    const machines = (file: string) => `apps/host/services/machines/${file}`;
    expect(ssh1.requires).toEqual([
      ...["\".ovis\", \"bridges\"", "writeLegacyRegistration(", "migrateLegacyRegistrations(", "SetAccessRuleProtection($true, $false)"].map((contains) => ({ path: machines("bridge.ts"), contains })),
      ...["legacyRegistrations(", "ovis_fdstat", "ovis_absent", "new HomeUnsafe(", "RegistryUnsafe", "ls -led", "nfs4", "Test-OvisOwnerOnly", "ItemNotFoundException"].map((contains) => ({ path: machines("remote-host.ts"), contains })),
      ...["openSync(file, \"wx+\"", "flushFolders("].map((contains) => ({ path: machines("bridge-pins.ts"), contains })),
      { path: machines("bridge-channel.ts"), contains: "private dropPartial()" },
    ]);
  });

  it("takes applies only as a non-empty list of known kinds, each once", () => {
    expect(readGates(JSON.stringify({ gates: [{ ...gate, applies: ["host", "bridge"] }] }))[0]!.applies).toEqual(["host", "bridge"]);
    expect(readGates(JSON.stringify({ gates: [gate] }))[0]!.applies).toBeUndefined();
    for (const applies of [[], ["web"], ["host", "host"], "host", ["Host"], [1]]) {
      expect(() => readGates(JSON.stringify({ gates: [{ ...gate, applies }] }))).toThrow("applies");
    }
  });

  it("holds on this tree, and refuses a gate file without its halves", () => {
    const root = join(import.meta.dir, "..");
    const gates = readGates(readFileSync(join(root, GATES_FILE), "utf8"));
    expect(gates.map((entry) => entry.id)).toContain("E-08");
    const read = (path: string) => { try { return readFileSync(join(root, path), "utf8"); } catch { return null; } };
    expect(treeGateProblems(read, gates)).toEqual([]);
    for (const entry of gates) {
      expect(read(entry.when.path)?.includes(entry.when.contains)).toBe(true);
      // a pending gate is pending only while its rest is missing: the pull request that lands it drops the mark
      if (entry.pending !== undefined) {
        expect(gateProblems(read, [entry])).not.toEqual([]);
        continue;
      }
      // each required half on its own: the gate fails when that one marker is gone
      for (const half of entry.requires) {
        const without = (path: string) => (path === half.path ? (read(path) ?? "").replaceAll(half.contains, "") : read(path));
        expect(gateProblems(without, [entry]).join("\n")).toContain(`${half.path} lacks`);
      }
    }
    expect(() => readGates(JSON.stringify({ gates: [{ ...gate, requires: [] }] }))).toThrow("at least one requires half");
    expect(() => readGates(JSON.stringify({ gates: [{ ...gate, when: { path: "host.ts", contains: "" } }] }))).toThrow();
  });
});

describe("gatesAt", () => {
  const until = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const gateFile = (applies?: unknown) => JSON.stringify({ gates: [{ id: "G-1", what: "Host with web.", when: { path: "host.ts", contains: "SENDS" }, requires: [{ path: "web.ts", contains: "handles" }], pending: { issue: 1, until }, ...(applies === undefined ? {} : { applies }) }] });
  const MISSING = `Release gate G-1: Host with web. host.ts holds "SENDS", but web.ts lacks "handles". Land the missing half first (${GATES_FILE}).`;
  /** A repository whose commits are: the first half alone, both halves, and both halves without the gate file. */
  function history(applies?: unknown): { dir: string; firstHalf: string; both: string; noGates: string; commit: (files: Record<string, string | null>) => string } {
    const dir = mkdtempSync(join(tmpdir(), "hwc-gates-at-"));
    made.push(dir);
    const commit = (files: Record<string, string | null>): string => {
      for (const [path, text] of Object.entries(files)) {
        if (text === null) rmSync(join(dir, path));
        else { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
      }
      run(dir, "add", "-A");
      run(dir, "commit", "-qm", "next");
      return spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    };
    run(dir, "init", "-q");
    const firstHalf = commit({ [GATES_FILE]: gateFile(applies), "host.ts": "SENDS", "web.ts": "nothing" });
    const both = commit({ "web.ts": "handles" });
    const noGates = commit({ [GATES_FILE]: null });
    return { dir, firstHalf, both, noGates, commit };
  }

  it("skips a path the commit's tree does not hold, and refuses a path it holds but cannot read", () => {
    const { dir, firstHalf, commit } = history();
    const noRest = commit({ [GATES_FILE]: gateFile(), "web.ts": null });
    const neither = commit({ "host.ts": null });
    expect(gatesAt(dir, noRest, ["host"])).toEqual([MISSING]);
    expect(gatesAt(dir, neither, ["host"])).toEqual([]);
    // a corrupt object: web.ts stays in firstHalf's tree, its blob is gone
    const blob = spawnSync("git", ["-C", dir, "rev-parse", `${firstHalf}:web.ts`], { encoding: "utf8" }).stdout.trim();
    rmSync(join(dir, ".git/objects", blob.slice(0, 2), blob.slice(2)));
    expect(() => gatesAt(dir, firstHalf, ["host"])).toThrow(`web.ts at ${firstHalf}`);
  });

  it("refuses a commit holding a pending gate's first half without its rest, reading every file from that commit", () => {
    const { dir, firstHalf, both } = history();
    expect(gatesAt(dir, firstHalf, ["host"])).toEqual([MISSING]);
    expect(gatesAt(dir, both, ["host"])).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses a gate path that is a symlink in the commit, or under one, which a checkout would follow", () => {
    const { dir, commit } = history();
    // host.ts links to real.ts, which holds the marker: git show would return the link's target path instead
    rmSync(join(dir, "host.ts"));
    symlinkSync("real.ts", join(dir, "host.ts"));
    const linked = commit({ [GATES_FILE]: gateFile(), "real.ts": "SENDS" });
    expect(() => gatesAt(dir, linked, ["host"])).toThrow(`host.ts at ${linked} is a symlink`);
    // lib links to src: lib/host.ts is in no tree, yet a checkout reads src/host.ts through it
    symlinkSync("src", join(dir, "lib"));
    const under = commit({ [GATES_FILE]: gateFile().replace('"host.ts"', '"lib/host.ts"'), "src/host.ts": "SENDS" });
    expect(() => gatesAt(dir, under, ["host"])).toThrow(`lib at ${under} is a symlink`);
  });

  it("blocks every kind with a gate that names none", () => {
    const { dir, firstHalf } = history();
    for (const kind of ARTIFACT_KINDS) expect([kind, gatesAt(dir, firstHalf, [kind])]).toEqual([kind, [MISSING]]);
  });

  it("holds a host-only pending gate to beta and the remote bundles, and lets the relay and the site deploy", () => {
    const { dir, firstHalf } = history(["host"]);
    // each workflow's own --artifact list (scripts/release-gates-workflow.test.ts holds them to what the workflow ships)
    const kinds = (file: string): string => /--artifact (\S+)/.exec(readFileSync(join(import.meta.dir, "..", ".github/workflows", file), "utf8"))?.[1] ?? "(none)";
    const blocked = (file: string): boolean => gatesAt(dir, firstHalf, readArtifactKinds(kinds(file))).length > 0;
    expect(["beta.yml", "remote-bundles.yml", "relay-deploy.yml", "pages.yml", "shell-preview.yml"].map((file) => [file, blocked(file)])).toEqual([
      ["beta.yml", true], ["remote-bundles.yml", true], ["relay-deploy.yml", false], ["pages.yml", false], ["shell-preview.yml", false],
    ]);
    expect(gatesAt(dir, firstHalf, ["relay", "host"])).toEqual([MISSING]);
  });

  it("refuses a commit without the gate file, and a commit this repository does not have", () => {
    const { dir, noGates } = history(["relay"]);
    expect(() => gatesAt(dir, noGates, ["host"])).toThrow(`${GATES_FILE} is missing`);
    expect(() => gatesAt(dir, "0123456789abcdef0123456789abcdef01234567", ["host"])).toThrow("0123456789abcdef0123456789abcdef01234567");
  });

  it("reads --artifact as known kinds, each once", () => {
    expect(readArtifactKinds("host,desktop,mobile")).toEqual(["host", "desktop", "mobile"]);
    for (const text of ["", "host,", "web", "host,host", "Host"]) expect(() => readArtifactKinds(text)).toThrow("--artifact");
  });

  it("exits 1 with each problem as an error annotation, and 0 with one line when the gates hold", () => {
    const { dir, firstHalf, both, noGates } = history();
    const cli = (...args: string[]) => {
      // the script reads the repository it sits in; GIT_DIR points its git at the fixture's instead
      const result = spawnSync(process.execPath, [join(import.meta.dir, "release-guards.ts"), ...args], { encoding: "utf8", env: { ...process.env, GIT_DIR: join(dir, ".git") } });
      return { code: result.status, out: result.stdout, err: result.stderr };
    };
    expect(cli("--gates-at", firstHalf, "--artifact", "relay")).toMatchObject({ code: 1, err: expect.stringContaining(`::error::${MISSING}`) });
    expect(cli("--gates-at", noGates, "--artifact", "relay")).toMatchObject({ code: 1, err: expect.stringContaining(`::error::${GATES_FILE} is missing`) });
    for (const args of [["--gates-at"], ["--gates-at", both], ["--gates-at", both, "--artifact"], ["--gates-at", both, "--artifact", "web"], ["--gates-at", both, "--artifact", "site", "--artifact", "host"], ["--gates-at", both, "--artifact", "host", "x"]]) {
      expect([args, cli(...args)]).toMatchObject([args, { code: 1, err: expect.stringContaining("::error::") }]);
    }
    const passed = cli("--gates-at", both, "--artifact", "host,relay");
    expect(passed).toMatchObject({ code: 0, err: "" });
    expect(passed.out.trim().split("\n")).toEqual([expect.stringContaining(both)]);
  });
});

describe("check", () => {
  function released(edit: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "hwc-release-"));
    made.push(dir);
    const git = (...args: string[]) => run(dir, ...args);
    const write = (files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
    };
    const metadata = (version: string) => ({
      "package.json": JSON.stringify({ version, dependencies: { a: "1" } }),
      "herdr-plugin.toml": `version = "${version}"\n`,
      "CHANGELOG.md": `## [Unreleased]\n\n## [${version}]\n\n- Fixed.\n`,
      "release-summaries.json": JSON.stringify({ [version]: Object.fromEntries(["en", "ko", "ja", "zh"].map((language) => [language, { fixed: ["Fixed."] }])) }),
    });
    const worker = { "apps/telemetry/worker.ts": "worker", "packages/protocol/telemetry.ts": "schema" };
    write({ ...metadata("1.0.0"), ...worker, "packages/protocol/machines.ts": 'export const REMOTE_BUNDLE_VERSION = "1";\n', "apps/host/index.ts": "a", "apps/web/src/App.tsx": "a",
      [DEPLOYED_FILE]: JSON.stringify({ sha256: workerFingerprint(WORKER_SOURCES.map((path) => worker[path as keyof typeof worker])) }),
      [GATES_FILE]: JSON.stringify({ gates: [] }) });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "1.0.0");
    git("tag", "v1.0.0");
    git("tag", "remote-v1");
    write(edit);
    git("add", "-A");
    git("commit", "-qm", "next");
    return dir;
  }
  const releasePr = (dir: string) => {
    const files = { "package.json": JSON.stringify({ version: "1.1.0", dependencies: { a: "1" } }), "herdr-plugin.toml": 'version = "1.1.0"\n' };
    for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
    writeFileSync(join(dir, "CHANGELOG.md"), "## [Unreleased]\n\n## [1.1.0]\n\n- New.\n\n## [1.0.0]\n\n- Fixed.\n");
    const summaries = JSON.parse(readFileSync(join(dir, "release-summaries.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(dir, "release-summaries.json"), JSON.stringify({ ...summaries, "1.1.0": summaries["1.0.0"] }));
    run(dir, "commit", "-qam", "release");
  };

  it("leaves any tree whose version is already released alone, whatever it changed", () => {
    expect(check(released({ "apps/host/index.ts": "b", "apps/telemetry/worker.ts": "new" }), false)).toEqual({ version: null, problems: [] });
  });

  it("fails a release whose tree holds a gate's first half without the rest", () => {
    const dir = released({
      [GATES_FILE]: JSON.stringify({ gates: [{ id: "G-1", what: "Host with web.", when: { path: "apps/host/index.ts", contains: "SENDS" }, requires: [{ path: "apps/web/src/App.tsx", contains: "handles" }] }] }),
      "apps/host/index.ts": "SENDS",
    });
    releasePr(dir);
    expect(check(dir, false).problems.join("\n")).toContain("Release gate G-1");
  });

  it("fails a release while a pending gate's rest is missing", () => {
    // a date main's tree check accepts, so only the strict check can refuse the gate
    const until = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const dir = released({
      [GATES_FILE]: JSON.stringify({ gates: [{ id: "G-1", what: "Host with web.", when: { path: "apps/host/index.ts", contains: "SENDS" }, requires: [{ path: "apps/web/src/App.tsx", contains: "handles" }], pending: { issue: 1, until } }] }),
      "apps/host/index.ts": "SENDS",
    });
    releasePr(dir);
    const missing = 'Release gate G-1: Host with web. apps/host/index.ts holds "SENDS", but apps/web/src/App.tsx lacks "handles".';
    for (const publishing of [true, false]) expect([publishing, check(dir, publishing).problems.join("\n")]).toEqual([publishing, expect.stringContaining(missing)]);
  });

  it("fails a release for a gate whatever kinds it applies to: a release ships every kind", () => {
    for (const applies of [["relay"], ["site"], ["mobile", "bridge"]]) {
      const dir = released({
        [GATES_FILE]: JSON.stringify({ gates: [{ id: "G-1", what: "Host with web.", when: { path: "apps/host/index.ts", contains: "SENDS" }, requires: [{ path: "apps/web/src/App.tsx", contains: "handles" }], applies }] }),
        "apps/host/index.ts": "SENDS",
      });
      releasePr(dir);
      for (const publishing of [true, false]) expect([applies, publishing, check(dir, publishing).problems.join("\n")]).toEqual([applies, publishing, expect.stringContaining('apps/web/src/App.tsx lacks "handles"')]);
    }
  });

  it("fails a release candidate without the gate file, and checks a release's gates", async () => {
    const dir = released({ "apps/web/src/App.tsx": "b" });
    releasePr(dir);
    rmSync(join(dir, GATES_FILE));
    expect(() => check(dir, true)).toThrow(`${GATES_FILE} is missing`);
    expect(check(dir, false).problems.join("\n")).not.toContain("Release gate");
    writeFileSync(join(dir, GATES_FILE), JSON.stringify({ gates: [{ id: "G-2", what: "Host with web.", when: { path: "apps/web/src/App.tsx", contains: "b" }, requires: [{ path: "apps/host/index.ts", contains: "handles" }] }] }));
    run(dir, "add", "-A");
    run(dir, "commit", "-qm", "gates");
    expect(check(dir, true).problems.join("\n")).toContain("Release gate G-2");
  });

  it("passes a release PR that changed only the client", () => {
    const dir = released({ "apps/web/src/App.tsx": "b" });
    releasePr(dir);
    expect(check(dir, false)).toEqual({ version: "1.1.0", problems: [] });
  });

  it("fails a release PR that changed the server or the dependencies but kept the bundle number", () => {
    for (const edit of [{ "apps/host/index.ts": "b" }, { "bun.lock": "new" }]) {
      const dir = released(edit);
      releasePr(dir);
      const { problems } = check(dir, false);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(Object.keys(edit)[0]!);
    }
    const dir = released({ "apps/host/index.ts": "b", "package.json": JSON.stringify({ version: "1.0.0", dependencies: { a: "2" } }) });
    releasePr(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.1.0", dependencies: { a: "2" } }));
    run(dir, "commit", "-qam", "deps");
    expect(check(dir, false).problems[0]).toContain("package.json dependencies");
  });

  it("passes the raised bundle in the PR and fails the Release run until it is published", () => {
    const dir = released({ "apps/host/index.ts": "b", "packages/protocol/machines.ts": 'export const REMOTE_BUNDLE_VERSION = "2";\n' });
    releasePr(dir);
    expect(check(dir, false).problems).toEqual([]);
    expect(check(dir, true).problems[0]).toContain("remote-v2 is not published");
    run(dir, "tag", "remote-v2");
    expect(check(dir, true).problems).toEqual([]);
  });

  it("fails the Release run while the tagged bundle is not downloadable, and asks only about a tagged one", async () => {
    const dir = released({ "apps/host/index.ts": "b", "packages/protocol/machines.ts": 'export const REMOTE_BUNDLE_VERSION = "2";\n' });
    releasePr(dir);
    const asked: string[] = [];
    const unpublished: Get = async (url) => { asked.push(url); return new Response("Not Found", { status: 404 }); };
    const untagged = await releaseCheck(dir, unpublished);
    expect(untagged.problems).toHaveLength(1);
    expect(untagged.problems[0]).toContain("Push the tag remote-v2");
    expect(asked).toEqual([]);
    run(dir, "tag", "remote-v2");
    const tagged = await releaseCheck(dir, unpublished);
    expect(tagged.version).toBe("1.1.0");
    expect(tagged.problems).toEqual([expect.stringContaining("remote-v2 is tagged but not published")]);
    expect(asked).toEqual([manifestUrl(2)]);
    const archive = (platform: string) => `https://github.com/ovis-sh/ovis/releases/download/remote-v2/herdr-web-ui-${platform}.tgz`;
    const published: Get = async (url) => url === manifestUrl(2)
      ? Response.json({ version: "2", assets: Object.fromEntries(BUNDLE_PLATFORMS.map((platform) => [platform, { url: archive(platform), sha256: "b".repeat(64) }])) })
      : BUNDLE_PLATFORMS.some((platform) => url === archive(platform)) ? new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/1000" } }) : new Response("Not Found", { status: 404 });
    expect(await releaseCheck(dir, published)).toEqual({ version: "1.1.0", problems: [] });
  });

  it("passes a change merged after the release PR, which the Release run checks instead", () => {
    const dir = released({ "apps/host/index.ts": "b", "packages/protocol/machines.ts": 'export const REMOTE_BUNDLE_VERSION = "2";\n' });
    releasePr(dir);
    expect(check(dir, false, "HEAD^1").version).toBe("1.1.0");
    run(dir, "tag", "remote-v2");
    writeFileSync(join(dir, "apps/host/other.ts"), "c");
    run(dir, "add", "-A");
    run(dir, "commit", "-qm", "feature");
    expect(check(dir, false, "HEAD^1")).toEqual({ version: null, problems: [] });
    expect(check(dir, false, "0000000000000000000000000000000000000000").problems[0]).toContain("apps/host/other.ts");
    expect(check(dir, true).problems[0]).toContain("from 2 to 3");
  });

  it("reads a bun pin for every step that installs the bundles' Bun, so the guard sees a change of it", () => {
    const workflow = readFileSync(join(import.meta.dir, "..", BUNDLE_WORKFLOW), "utf8");
    const steps = Object.values(Bun.YAML.parse(workflow).jobs as Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>)
      .flatMap((job) => job.steps ?? []).filter((step) => /^(oven-sh\/setup-bun@|\.\/\.github\/actions\/setup-ci$)/.test(step.uses ?? ""));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((step) => step.with?.["bun-version"] === undefined).map((step) => step.uses)).toEqual([]);
    expect(bunPins(workflow).split(" ")).toHaveLength(steps.length);
  });

  it("fails a release that moved the bun pin the Linux bundles carry", () => {
    const pin = (version: string) => `steps:\n  - uses: oven-sh/setup-bun@v2\n    with:\n      bun-version: ${version}\n`;
    const dir = released({ [BUNDLE_WORKFLOW]: pin("1.4.2") });
    run(dir, "tag", "-f", "remote-v1");
    writeFileSync(join(dir, BUNDLE_WORKFLOW), pin("1.5.0"));
    run(dir, "commit", "-qam", "bun");
    releasePr(dir);
    expect(check(dir, false).problems[0]).toContain(`${BUNDLE_WORKFLOW} bun-version`);
  });

  it("fails a release whose Worker changed without a recorded deploy, and one without patch notes", () => {
    const dir = released({ "apps/telemetry/worker.ts": "worker with a new field" });
    releasePr(dir);
    const { problems } = check(dir, false);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("apps/telemetry/worker.ts or packages/protocol/telemetry.ts changed");
    writeFileSync(join(dir, "release-summaries.json"), "{}");
    expect(check(dir, false).problems[0]).toContain("release-summaries.json must tell this version in: en, ko, ja, zh.");
  });
});
