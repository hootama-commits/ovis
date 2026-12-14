import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseAsset } from "./release-asset.ts";

export const BUNDLE_HERDR_VERSION = "0.9.3";
const pins: Record<string, readonly [string, string]> = {
  "linux-x64": ["herdr-linux-x86_64", "18a8dc65f1c2fa485884344356dea1cfd911c6f06cf46fa78e193f4087f4dba7"],
  "linux-arm64": ["herdr-linux-aarch64", "4de7aa3e25678812e92960de64f7c2aaa1bca1f0f80a3c5e559837e231e1f5c0"],
  "darwin-x64": ["herdr-macos-x86_64", "db62d548ff3e832b087a96b1894a08d26be3905f1830309cd556783f215d4054"],
  "darwin-arm64": ["herdr-macos-aarch64", "5173a3e0ae42d5d1ab7ebfa5d5e6329f7c3d23f8e1a3677c7ce3231da2884157"],
};

export async function bundleHerdr(platform: string, mode: "prefetch" | "build"): Promise<Uint8Array> {
  const pin = pins[platform];
  if (!pin) throw new Error(`Unsupported herdr bundle platform ${platform}`);
  const [name, sha256] = pin;
  const url = `https://github.com/herdrdev/herdr/releases/download/v${BUNDLE_HERDR_VERSION}/${name}`;
  const path = join(import.meta.dir, "..", "node_modules", ".cache", `bundle-herdr-${BUNDLE_HERDR_VERSION}`, name);
  const verify = (bytes: Uint8Array): Uint8Array => {
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`Runtime checksum mismatch: ${url}`);
    return bytes;
  };
  if (existsSync(path)) return verify(readFileSync(path));
  if (mode === "build" && process.env["GITHUB_ACTIONS"] === "true") {
    throw new Error(`Missing pinned bundle asset ${path}; run the download step before building`);
  }
  const response = await releaseAsset(url, { signal: AbortSignal.timeout(120_000), ...(mode === "prefetch" ? {} : { token: "" }) });
  const bytes = verify(new Uint8Array(await response.arrayBuffer()));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

if (import.meta.main) {
  const [platform = `${process.platform}-${process.arch}`, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error("Usage: bun scripts/remote-bundle-assets.ts [platform]");
  await bundleHerdr(platform, "prefetch");
}
