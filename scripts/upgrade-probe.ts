/**
 * The upgrade probe: the oldest release whose compiled server updates itself (OLDEST_SUPPORTED), installed as install.sh
 * lays it out and started under its own launcher with automatic installs on, must find, download, check and switch to
 * the candidate built from this checkout through its own updater (apps/host/services/updates/binary-updates.ts), and the
 * candidate must then answer.
 *
 *   bun scripts/upgrade-probe.ts [--from <X.Y.Z>] [--plant bad-signature|dead-server]
 *
 * Nothing here holds a secret. The old release's files come from its GitHub release and are checked against its signed
 * manifests by RELEASE_PUBLIC_KEY first. The probe then makes a throwaway key and swaps it into the old binary in place of
 * the key that binary trusts (the same length, so nothing else in the file moves), re-signs the old release's manifests
 * and signs the candidate's with it, all in a file:// folder only the probe's server is told about (OVIS_RELEASES_URL).
 * The updater lists releases with `git ls-remote` of RELEASES_REPOSITORY (or, before v0.5.16, of its former address): git's
 * url.<base>.insteadOf, set in that server's environment alone, points both at a local repository whose one tag names
 * this checkout's commit.
 *
 * It covers the forward server upgrade: the candidate's server and client, started by the old launcher. The candidate's
 * Rust PTY host and launcher are not built, so it says nothing of terminals or of the new launcher's next cold start.
 *
 * Exit 0: the candidate answers and the install's link names its release. Exit 1: the old updater refused or rolled back
 * the candidate, and the old release answers again with the link back on it. Exit 2: anything else. Linux only: a macOS
 * binary's code signature would not survive the key swap. `--plant` breaks the candidate on purpose (signed by another
 * key, or a server that exits at once): the probe must then exit 1.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { packageVersion, stampedRevision } from "../apps/host/platform/build-version.ts";
import { RELEASES_REPOSITORY } from "../apps/host/services/updates/binary-updates.ts";
import { compareVersions } from "../apps/host/services/updates/release-notes.ts";
import { LAUNCHER_MANIFEST, sha256 } from "./release-assets.ts";
import { buildBinary } from "./server-artifact.ts";
import { DEFAULT_RELEASES, download, hostPlatform, installServer } from "./server-install.ts";
import { checkLauncherManifest, checkManifest, generateKeyPair, MANIFEST, PTY_ASSETS, ptyAssetFor, ptyFile, RELEASE_PUBLIC_KEY, releaseFile, SERVER_PLATFORMS, type ServerManifest, type ServerPlatform, signManifest, sourceTrees, writeManifest } from "./server-manifest.ts";
import { checked } from "./server-release-files.ts";

/**
 * The first release whose compiled server updates itself: v0.5.15 brought server/binary-updates.ts and the launcher's
 * PROTOCOL 2, which points an install's link at the release its server downloaded. An older install updates only by
 * running install.sh again, so there is no in-app upgrade from it to probe.
 */
export const OLDEST_SUPPORTED = "0.5.15";
/** Where v0.5.15 lists release tags (server/binary-updates.ts before #5377 moved it to RELEASES_REPOSITORY). */
const FORMER_RELEASES_REPOSITORY = "https://github.com/devswha/ovis.git";
export const PLANTS = ["bad-signature", "dead-server"] as const;
export type Plant = typeof PLANTS[number];

const root = resolve(import.meta.dir, "..");
const say = (line: string) => console.log(`upgrade-probe: ${line}`);

/** The release the probe starts from: the oldest supported one, or a newer release named with `--from`. */
export function probeFrom(value: string | undefined): string {
  if (value === undefined) return OLDEST_SUPPORTED;
  const version = /^v?(\d+\.\d+\.\d+)$/.exec(value)?.[1];
  if (version === undefined) throw new Error(`${value} is not a release version (X.Y.Z)`);
  if ((compareVersions(version, OLDEST_SUPPORTED) ?? -1) < 0) throw new Error(`v${version} has no compiled updater: the oldest release with one is v${OLDEST_SUPPORTED}`);
  return version;
}

/** The checkout's version, which the candidate is offered as: the old updater offers only a newer one. */
export function candidateVersion(checkout: string, from: string): string {
  if (!((compareVersions(checkout, from) ?? 0) > 0)) throw new Error(`The checkout's version ${checkout} is not newer than v${from}, so the old updater would offer nothing`);
  return checkout;
}

/** `binary` with every copy of the key `from` (one-byte or two-byte text) replaced by `to`, and how many there were. */
export function swapKey(binary: Uint8Array, from: string, to: string): { bytes: Buffer; count: number } {
  if (from.length !== to.length) throw new Error("The keys must be the same length, so nothing else in the binary moves");
  const bytes = Buffer.from(binary);
  let count = 0;
  for (const encoding of ["latin1", "utf16le"] as const) {
    const needle = Buffer.from(from, encoding), replacement = Buffer.from(to, encoding);
    for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + needle.length)) {
      replacement.copy(bytes, at);
      count += 1;
    }
  }
  if (count === 0) throw new Error(`The binary does not hold the key ${from}`);
  return { bytes, count };
}

const canonical = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

/**
 * A release's ovis-server.json naming `binary` for `platform` in place of the file it shipped, and its launcher manifest
 * bound to that new server manifest; everything else as it was. Both still need signing.
 */
export function mirrorDocuments(original: { server: Uint8Array; launcher: Uint8Array | null }, platform: ServerPlatform, binary: Uint8Array): { server: Buffer; launcher: Buffer | null } {
  const manifest = JSON.parse(Buffer.from(original.server).toString("utf8")) as ServerManifest;
  if (!canonical(manifest).equals(Buffer.from(original.server))) throw new Error(`${MANIFEST} is not in its canonical form`);
  manifest.assets[platform] = { file: releaseFile(platform), sha256: sha256(binary), size: binary.length };
  const server = canonical(manifest);
  if (original.launcher === null) return { server, launcher: null };
  const launcher = JSON.parse(Buffer.from(original.launcher).toString("utf8")) as { serverSha256: string };
  launcher.serverSha256 = sha256(server);
  return { server, launcher: canonical(launcher) };
}

/** Whether the build.json a server serves is `release`'s: its version and its commit. */
export function upgraded(build: unknown, release: { version: string; revision: string }): boolean {
  const answer = build as { version?: unknown; revision?: unknown } | null;
  return answer?.version === release.version && answer.revision === release.revision;
}

/**
 * Whether `release` is what the install runs: it answers, and the install's link names a release folder stamped with its
 * commit. The launcher points the link only after the new server answered, so the two are waited for together.
 */
export const installedAs = (build: unknown, linked: string | null, release: { version: string; revision: string }): boolean =>
  upgraded(build, release) && linked === release.revision;

const TRIES = 3;

/**
 * `transfer` (a download and the checks of what it brought), run again when the transfer itself failed: the request, a
 * 5xx answer, or a body cut off part way. A 4xx, a size limit, or a digest or signature that does not match is never
 * tried again. TRIES runs at most.
 */
export async function patiently<T>(transfer: (fetchFile: typeof fetch) => Promise<T>, fetchFile: typeof fetch = fetch, pauseMs = 1000): Promise<T> {
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    let failed = false;
    const watched = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      let response: Response;
      try { response = await fetchFile(input, init); } catch (error) { failed = true; throw error; }
      if (response.status >= 500) failed = true;
      if (!response.body) return response;
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          } catch (error) { failed = true; controller.error(error); }
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }) as typeof fetch;
    try { return await transfer(watched); } catch (error) { if (!failed || attempt === TRIES) throw error; }
    await Bun.sleep(pauseMs * attempt);
  }
  throw new Error("unreachable");
}

async function signedDocument(at: string, name: string): Promise<{ bytes: Buffer; signature: string } | null> {
  const bytes = await patiently((fetchFile) => download(`${at}/${name}`, 65_536, name, fetchFile));
  const signature = bytes && await patiently((fetchFile) => download(`${at}/${name}.sig`, 1024, `${name}.sig`, fetchFile));
  return bytes && signature ? { bytes: Buffer.from(bytes), signature: Buffer.from(signature).toString("utf8") } : null;
}

/** `version`'s release for `platform`, checked by the release key, then put in `into` trusting `key` in place of it. */
async function mirrorOld(version: string, platform: ServerPlatform, key: { privateKeyPem: string; publicKey: string }, into: string): Promise<void> {
  const at = `${DEFAULT_RELEASES}/v${version}`;
  const server = await signedDocument(at, MANIFEST);
  if (server === null) throw new Error(`v${version} ships no signed ${MANIFEST}`);
  const manifest = checkManifest(server.bytes, server.signature, RELEASE_PUBLIC_KEY, { version });
  if (typeof manifest === "string") throw new Error(`v${version}: ${manifest}`);
  const launcher = await signedDocument(at, LAUNCHER_MANIFEST);
  if (launcher === null) throw new Error(`v${version} ships no signed ${LAUNCHER_MANIFEST}, so its install has no launcher to switch releases`);
  const launchers = checkLauncherManifest(launcher.bytes, launcher.signature, { publicKey: RELEASE_PUBLIC_KEY, version, serverBytes: server.bytes });
  if (typeof launchers === "string") throw new Error(`v${version}: ${launchers}`);
  const native = ptyAssetFor(platform)!;
  mkdirSync(into, { recursive: true });
  const swapped = swapKey(await patiently((fetchFile) => checked(at, manifest.assets[platform], fetchFile)), RELEASE_PUBLIC_KEY, key.publicKey);
  writeFileSync(join(into, releaseFile(platform)), swapped.bytes);
  for (const asset of [manifest.dist, manifest.pty[native], launchers[native]]) writeFileSync(join(into, asset.file), await patiently((fetchFile) => checked(at, asset, fetchFile)));
  const documents = mirrorDocuments({ server: server.bytes, launcher: launcher.bytes }, platform, swapped.bytes);
  writeFileSync(join(into, MANIFEST), documents.server);
  writeFileSync(join(into, LAUNCHER_MANIFEST), documents.launcher!);
  signManifest(into, key.privateKeyPem);
  say(`v${version}: ${MANIFEST} and ${LAUNCHER_MANIFEST} verified by the release key; ${releaseFile(platform)} trusts the probe's key in its place (${swapped.count} copies)`);
}

async function run(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`${argv.join(" ")} exited with ${code}`);
  return out.trim();
}

/** The candidate built from this checkout, put in `mirror` as its release and signed (`plant` breaks it on purpose). */
async function mirrorCandidate(from: string, platform: ServerPlatform, key: { privateKeyPem: string }, mirror: string, plant: Plant | null): Promise<{ version: string; revision: string }> {
  const version = candidateVersion(packageVersion(root) ?? "", from);
  const revision = await run(["git", "rev-parse", "HEAD"]);
  const child = Bun.spawn([process.execPath, "run", "build"], { cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if (await child.exited !== 0) throw new Error("bun run build failed");
  if (stampedRevision(root) !== revision) throw new Error(`dist/build.json names ${stampedRevision(root)}, not HEAD ${revision}`);
  const into = join(mirror, `v${version}`);
  mkdirSync(into, { recursive: true });
  const binary = join(into, releaseFile(platform));
  if (plant === "dead-server") writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  else await buildBinary(platform, binary);
  await run(["tar", "-czf", join(into, "ovis-dist.tar.gz"), "-C", join(root, "dist"), "."]);
  // the other platforms' servers and the Rust PTY hosts, which the manifest must name: the old updater fetches this
  // platform's PTY host too, finds it does not run and goes on without it (terminals are mirrored)
  for (const file of [...SERVER_PLATFORMS.filter((other) => other !== platform).map(releaseFile), ...PTY_ASSETS.map(ptyFile)]) writeFileSync(join(into, file), "not built by the upgrade probe\n");
  const sources = sourceTrees(root);
  if ("error" in sources) throw new Error(sources.error);
  writeManifest(into, { version, sources });
  signManifest(into, plant === "bad-signature" ? generateKeyPair().privateKeyPem : key.privateKeyPem);
  say(`candidate v${version} (${revision.slice(0, 12)}) signed by the probe's key${plant ? `, planted: ${plant}` : ""}`);
  return { version, revision };
}

/** A bare repository with one tag, `v<version>` at `revision`, reading its objects from this checkout's. */
async function tagRepository(dir: string, version: string, revision: string): Promise<void> {
  await run(["git", "init", "-q", "--bare", dir]);
  const objects = resolve(root, await run(["git", "rev-parse", "--git-common-dir"]), "objects");
  writeFileSync(join(dir, "objects", "info", "alternates"), `${objects}\n`);
  await run(["git", "--git-dir", dir, "update-ref", `refs/tags/v${version}`, revision]);
}

function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

async function get(port: number, path: string): Promise<{ status: number; body: string } | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) });
    return { status: response.status, body: await response.text() };
  } catch { return null; }
}

/**
 * What the server on `port` serves, once it answers: the health check its launcher counts as ready (the whole one needs
 * herdr, which the probe does not run), then the build.json of the client in its own release folder.
 */
async function served(port: number): Promise<{ version?: unknown; revision?: unknown } | null> {
  if ((await get(port, "/api/health?scope=bridge"))?.status !== 200) return null;
  const build = await get(port, "/build.json");
  if (build?.status !== 200) return null;
  try { return JSON.parse(build.body) as { version?: unknown; revision?: unknown }; } catch { return null; }
}

/** Polls `check` until it answers, `failed` names why it never will, or `seconds` pass. */
export async function waitFor<T>(what: string, seconds: number, check: () => Promise<T | null>, failed: () => string | null, seen: () => unknown, pauseMs = 500): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  let found: T | null = null, why: string | null = null;
  while ((found = await check()) === null && (why = failed()) === null && Date.now() < deadline) await Bun.sleep(pauseMs);
  if (found !== null) return found;
  const build = seen() as { version?: unknown; revision?: unknown } | null;
  throw new Error(`${why ?? `${what} within ${seconds} s`} (last build.json served: version ${String(build?.version)}, revision ${String(build?.revision)})`);
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<boolean>((done) => child.once("exit", () => done(true)));
  child.kill("SIGTERM");
  if (!await Promise.race([exited, Bun.sleep(15_000).then(() => false)])) process.kill(-child.pid!, "SIGKILL");
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { from: { type: "string" }, plant: { type: "string" } }, strict: true, allowPositionals: false });
  const from = probeFrom(values.from);
  const plant = values.plant === undefined ? null : PLANTS.find((name) => name === values.plant);
  if (plant === undefined) throw new Error(`--plant takes ${PLANTS.join(" or ")}`);
  const platform = hostPlatform();
  if (process.platform !== "linux" || platform === null) throw new Error("The upgrade probe runs on Linux: a macOS binary's code signature would not survive the key swap");
  const work = mkdtempSync(join(process.env["RUNNER_TEMP"] || tmpdir(), "ovis-upgrade-probe-"));
  const log = join(work, "server.log");
  let launcher: ChildProcess | undefined;
  try {
    const key = generateKeyPair();
    const mirror = join(work, "releases");
    await mirrorOld(from, platform, key, join(mirror, `v${from}`));
    const userHome = join(work, "home");
    const home = join(userHome, ".local", "share", "ovis");
    const releases = pathToFileURL(mirror).href;
    say((await installServer({ home, version: from, platform, releases, publicKey: key.publicKey })).message);
    const old = realpathSync(join(home, "bin"));
    const launcherBinary = join(old, "bin", "ovis-launcher");
    if (!existsSync(launcherBinary)) throw new Error(`v${from}'s install has no ${launcherBinary}`);
    const candidate = await mirrorCandidate(from, platform, key, mirror, plant);
    const tags = join(work, "tags.git");
    await tagRepository(tags, candidate.version, candidate.revision);

    const port = freePort();
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: userHome, LANG: "C.UTF-8",
      XDG_CONFIG_HOME: join(userHome, ".config"), XDG_STATE_HOME: join(userHome, ".local", "state"), XDG_DATA_HOME: join(userHome, ".local", "share"), XDG_CACHE_HOME: join(userHome, ".cache"),
      HOST: "127.0.0.1", PORT: String(port), HERDR_SOCKET: join(work, "no-herdr.sock"),
      OVIS_AUTO_UPDATE: "1", OVIS_RELEASES_URL: releases,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.${tags}.insteadOf`, GIT_CONFIG_VALUE_0: RELEASES_REPOSITORY,
      GIT_CONFIG_KEY_1: `url.${tags}.insteadOf`, GIT_CONFIG_VALUE_1: FORMER_RELEASES_REPOSITORY,
    };
    const output = openSync(log, "a");
    // what `ovis start` leaves running for an install: the release's launcher, planning from the release's own binary
    launcher = spawn(launcherBinary, [join(old, "ovis-server"), "launch-plan"], { cwd: work, env, detached: true, stdio: ["ignore", output, output] });
    const running = launcher;
    const failed = (): string | null => {
      if (running.exitCode !== null || running.signalCode !== null) return `the launcher exited (${running.exitCode ?? running.signalCode})`;
      return readFileSync(log, "utf8").split("\n").find((line) => line.includes("Update failed:")) ?? null;
    };
    let last: unknown = null;
    const linked = (): string | null => { try { return stampedRevision(realpathSync(join(home, "bin"))); } catch { return null; } };
    const runs = (release: { version: string; revision: string }) => async () => (installedAs(last = await served(port), linked(), release) ? true : null);
    const before = { version: from, revision: stampedRevision(old) ?? "" };
    await waitFor(`v${from} did not answer`, 60, runs(before), failed, () => last);
    say(`v${from} answers on port ${port}: /api/health?scope=bridge 200, build.json version ${from}, revision ${before.revision.slice(0, 12)}, bin -> ${basename(old)}`);
    try {
      await waitFor(`v${from}'s updater did not switch to v${candidate.version}`, 300, runs(candidate), failed, () => last);
    } catch (error) {
      console.error(`upgrade-probe: FAIL: ${error instanceof Error ? error.message : String(error)}`);
      // a refused or rolled-back candidate leaves the old release running: its answer and the link back on it prove it
      await waitFor(`v${from} did not answer again`, 120, runs(before), () => (running.exitCode !== null || running.signalCode !== null ? "the launcher exited" : null), () => last);
      say(`ROLLED BACK: v${from} answers again (build.json version ${from}, revision ${before.revision.slice(0, 12)}) and bin -> ${basename(realpathSync(join(home, "bin")))}`);
      return 1;
    }
    const page = await get(port, "/");
    if (page?.status !== 200 || !/<html/i.test(page.body)) throw new Error(`v${candidate.version} answers its health check but / gives ${page?.status ?? "no answer"}`);
    say(`PASS: v${from} -> v${candidate.version} (${candidate.revision.slice(0, 12)}) through v${from}'s own updater and launcher; /api/health?scope=bridge, /build.json and / answer 200, bin -> ${basename(realpathSync(join(home, "bin")))}`);
    return 0;
  } catch (error) {
    console.error(`upgrade-probe: FAIL: ${error instanceof Error ? error.message : String(error)}`);
    if (existsSync(log)) console.error(readFileSync(log, "utf8").split("\n").slice(-60).join("\n"));
    return 2;
  } finally {
    if (launcher) await stop(launcher);
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
