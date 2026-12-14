import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCHER, LAUNCHER_MANIFEST as LAUNCHER_MANIFEST_NAME, sha256 } from "./release-assets.ts";
import { release } from "./server-release.test-helpers.ts";
import { checkLauncherManifest, checkManifest, generateKeyPair, MANIFEST, signManifest, SIGNATURE } from "./server-manifest.ts";
import { checked, download } from "./server-release-files.ts";
import { candidateVersion, installedAs, mirrorDocuments, OLDEST_SUPPORTED, patiently, probeFrom, swapKey, upgraded, waitFor } from "./upgrade-probe.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("the release the probe starts from", () => {
  it("is the oldest supported one unless another is named", () => {
    expect(probeFrom(undefined)).toBe(OLDEST_SUPPORTED);
    expect(probeFrom("0.5.16")).toBe("0.5.16");
    expect(probeFrom("v0.6.0")).toBe("0.6.0");
  });

  it("refuses a release older than the oldest supported one, a beta and what is no version", () => {
    expect(() => probeFrom("0.5.14")).toThrow("has no compiled updater");
    expect(() => probeFrom("0.5.16-beta.1")).toThrow("is not a release version");
    expect(() => probeFrom("latest")).toThrow("is not a release version");
  });
});

describe("the candidate's version", () => {
  it("is the checkout's, when it is newer than the release the probe starts from", () => {
    expect(candidateVersion("0.5.16", "0.5.15")).toBe("0.5.16");
  });

  it("refuses one that is not newer: the old updater would offer nothing", () => {
    expect(() => candidateVersion("0.5.15", "0.5.15")).toThrow("not newer than v0.5.15");
    expect(() => candidateVersion("0.5.9", "0.5.15")).toThrow("not newer than v0.5.15");
  });
});

describe("the key a downloaded binary trusts", () => {
  const real = generateKeyPair().publicKey, test = generateKeyPair().publicKey;

  it("is swapped wherever the binary holds it, as one-byte and as two-byte text", () => {
    const binary = Buffer.concat([Buffer.from(`a${real}b${real}`, "latin1"), Buffer.from(real, "utf16le")]);
    const swapped = swapKey(binary, real, test);
    expect(swapped.count).toBe(3);
    expect(swapped.bytes.length).toBe(binary.length);
    expect(swapped.bytes.toString("latin1")).not.toContain(real);
    expect(swapped.bytes.subarray(0, 2 + 2 * real.length).toString("latin1")).toBe(`a${test}b${test}`);
    expect(swapped.bytes.subarray(2 + 2 * real.length).toString("utf16le")).toBe(test);
  });

  it("refuses a binary that holds no key to swap, and a key of another length", () => {
    expect(() => swapKey(Buffer.from("nothing here"), real, test)).toThrow("does not hold the key");
    expect(() => swapKey(Buffer.from(real), real, `${test}=`)).toThrow("same length");
  });
});

describe("the release documents the probe re-signs", () => {
  function signedRelease(withLauncher: boolean) {
    const base = mkdtempSync(join(tmpdir(), "ovis-upgrade-probe-"));
    dirs.push(base);
    const dir = join(base, "v1.2.3");
    mkdirSync(dir);
    if (withLauncher) for (const build of LAUNCHER.builds) writeFileSync(join(dir, LAUNCHER.file(build)), `launcher ${build}\n`);
    const key = generateKeyPair();
    release(base, "1.2.3", key.privateKeyPem);
    const read = (name: string) => readFileSync(join(dir, name));
    return { dir, key, server: read(MANIFEST), launcher: withLauncher ? read(LAUNCHER_MANIFEST_NAME) : null };
  }
  const binary = Buffer.from("the swapped binary");

  it("name the swapped binary for its platform, and verify by the probe's key once signed", () => {
    const { dir, server, launcher } = signedRelease(true);
    const documents = mirrorDocuments({ server, launcher }, "linux-x64", binary);
    writeFileSync(join(dir, MANIFEST), documents.server);
    writeFileSync(join(dir, LAUNCHER_MANIFEST_NAME), documents.launcher!);
    const probe = generateKeyPair();
    signManifest(dir, probe.privateKeyPem);
    const manifest = checkManifest(documents.server, readFileSync(join(dir, SIGNATURE), "utf8"), probe.publicKey, { version: "1.2.3" });
    if (typeof manifest === "string") throw new Error(manifest);
    expect(manifest.assets["linux-x64"]).toEqual({ file: "ovis-server-linux-x64", sha256: sha256(binary), size: binary.length });
    const before = JSON.parse(server.toString()) as typeof manifest;
    expect({ ...manifest, assets: { ...manifest.assets, "linux-x64": before.assets["linux-x64"] } }).toEqual(before);
    const launchers = checkLauncherManifest(documents.launcher!, readFileSync(join(dir, `${LAUNCHER_MANIFEST_NAME}.sig`), "utf8"), { publicKey: probe.publicKey, version: "1.2.3", serverBytes: documents.server });
    expect(typeof launchers).toBe("object");
    expect(launchers).toEqual(JSON.parse(launcher!.toString()).assets);
  });

  it("keep a release without a launcher without one", () => {
    const { server } = signedRelease(false);
    expect(mirrorDocuments({ server, launcher: null }, "linux-x64", binary).launcher).toBeNull();
  });

  it("refuse a manifest that is not in its canonical form", () => {
    const { server } = signedRelease(false);
    expect(() => mirrorDocuments({ server: Buffer.from(JSON.stringify(JSON.parse(server.toString()))), launcher: null }, "linux-x64", binary)).toThrow("canonical form");
  });
});

describe("the build the server serves", () => {
  const revision = "a".repeat(40);

  it("counts as the upgrade only with the candidate's version and commit", () => {
    expect(upgraded({ revision, dirty: false, version: "0.5.16" }, { version: "0.5.16", revision })).toBe(true);
    expect(upgraded({ revision, version: "0.5.15" }, { version: "0.5.16", revision })).toBe(false);
    expect(upgraded({ revision: "b".repeat(40), version: "0.5.16" }, { version: "0.5.16", revision })).toBe(false);
    expect(upgraded({ version: "0.5.16" }, { version: "0.5.16", revision })).toBe(false);
    expect(upgraded(null, { version: "0.5.16", revision })).toBe(false);
  });
});

describe("the release the install runs", () => {
  const candidate = { version: "0.5.16", revision: "a".repeat(40) };
  const old = { version: "0.5.15", revision: "c".repeat(40) };
  const build = { revision: candidate.revision, version: candidate.version };

  it("is the one that answers once the link names its release too", () => {
    expect(installedAs(build, candidate.revision, candidate)).toBe(true);
    expect(installedAs(build, old.revision, candidate)).toBe(false);
    expect(installedAs(build, null, candidate)).toBe(false);
    expect(installedAs({ revision: old.revision, version: old.version }, old.revision, old)).toBe(true);
  });

  // the launcher points the link only after the new server answered: HTTP comes first
  const switching = (pollsBeforeLink: number) => {
    let polls = 0;
    return async () => (installedAs(build, ++polls > pollsBeforeLink ? candidate.revision : old.revision, candidate) ? true : null);
  };

  it("waits through a candidate that answers before the link moves, and passes once it does", async () => {
    expect(await waitFor("switch", 5, switching(3), () => null, () => null, 1)).toBe(true);
  });

  it("fails at the deadline when the link never moves", async () => {
    await expect(waitFor("the updater did not switch", 0.05, switching(Number.POSITIVE_INFINITY), () => null, () => build, 1)).rejects.toThrow("the updater did not switch within 0.05 s");
  });
});

describe("a download", () => {
  const file = Buffer.from("the release file");
  const asset = { file: "ovis-dist.tar.gz", sha256: sha256(file), size: file.length };
  const at = "https://releases.example/v1.2.3";
  /** "ok": a 200 with the file; "cut": a 200 whose body breaks after its first bytes; "wrong": a 200 with other bytes */
  type Step = "ok" | "cut" | "wrong" | number | Error;
  const answering = (...steps: Step[]) => {
    let calls = 0;
    const fetchFile = (async () => {
      const step = steps[Math.min(calls++, steps.length - 1)]!;
      if (step instanceof Error) throw step;
      if (typeof step === "number") return new Response("", { status: step });
      if (step === "wrong") return new Response(Buffer.from("other bytes, same len").subarray(0, file.length));
      if (step === "ok") return new Response(file);
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(file.subarray(0, 4)); },
        pull(controller) { controller.error(new Error("connection reset")); },
      }));
    }) as unknown as typeof fetch;
    return { calls: () => calls, fetchFile };
  };
  const fetchAsset = (fetchFile: typeof fetch) => patiently((watched) => checked(at, asset, watched), fetchFile, 0);

  it("is run again whole when a 200's body breaks part way, and passes once it arrives", async () => {
    const flaky = answering("cut", "ok");
    expect(Buffer.from(await fetchAsset(flaky.fetchFile))).toEqual(file);
    expect(flaky.calls()).toBe(2);
  });

  it("fails after three tries when the body keeps breaking", async () => {
    const broken = answering("cut");
    await expect(fetchAsset(broken.fetchFile)).rejects.toThrow("connection reset");
    expect(broken.calls()).toBe(3);
  });

  it("is run again after a failed request or a 5xx", async () => {
    const flaky = answering(new Error("refused"), 503, "ok");
    expect(Buffer.from(await fetchAsset(flaky.fetchFile))).toEqual(file);
    expect(flaky.calls()).toBe(3);
  });

  it("is not run again for a 404, another 4xx, or bytes that do not match the signed digest", async () => {
    const missing = answering(404);
    expect(await patiently((watched) => download(`${at}/${asset.file}`, 1024, asset.file, watched), missing.fetchFile, 0)).toBeNull();
    expect(missing.calls()).toBe(1);
    const refused = answering(403);
    await expect(fetchAsset(refused.fetchFile)).rejects.toThrow("HTTP 403");
    expect(refused.calls()).toBe(1);
    const tampered = answering("wrong");
    await expect(fetchAsset(tampered.fetchFile)).rejects.toThrow("does not match its SHA-256");
    expect(tampered.calls()).toBe(1);
  });
});
