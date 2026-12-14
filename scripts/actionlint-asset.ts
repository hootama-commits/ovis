import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isTransientReleaseAssetError, releaseAsset } from "./release-asset.ts";

const version = "1.7.12";
const sha256 = "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8";
const url = `https://github.com/rhysd/actionlint/releases/download/v${version}/actionlint_${version}_linux_amd64.tar.gz`;

export const actionlintSupported = process.platform === "linux" && process.arch === "x64";
export const actionlintArchive = join("node_modules", ".cache", `actionlint-${version}`, "actionlint.tgz");

function verify(bytes: Uint8Array): void {
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`actionlint ${version} archive did not match its pinned SHA-256`);
  }
}

/** The archive, not an extracted executable, is the cache entry we can verify against the release pin. */
export async function cacheActionlint({ useJobToken = false } = {}): Promise<void> {
  if (existsSync(actionlintArchive)) {
    verify(readFileSync(actionlintArchive));
    return;
  }
  let archive: Uint8Array;
  for (let attempt = 1; ; attempt++) {
    let transient = false;
    try {
      const response = await releaseAsset(url, {
        signal: AbortSignal.timeout(60_000),
        ...(useJobToken ? {} : { token: "" }),
      });
      // Once we have a successful HTTP response, a failure reading its body is a transport failure.
      transient = true;
      archive = new Uint8Array(await response.arrayBuffer());
      break;
    } catch (error) {
      const failure = transient ? "github.com: could not read the actionlint response body"
        : error instanceof Error ? error.message : "download failed";
      if (attempt === 3 || (!transient && !isTransientReleaseAssetError(error))) {
        throw new Error(`could not fetch pinned actionlint ${version}: ${failure}`);
      }
      console.error(`actionlint download attempt ${attempt}: ${failure}`);
    }
  }
  verify(archive);
  mkdirSync(dirname(actionlintArchive), { recursive: true });
  const temporary = `${actionlintArchive}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, archive);
    renameSync(temporary, actionlintArchive);
  } finally {
    rmSync(temporary, { force: true });
  }
}

if (import.meta.main && actionlintSupported) await cacheActionlint({ useJobToken: true });
