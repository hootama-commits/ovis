#!/usr/bin/env bash
# Stage a released, checksum-verified PTY host, or ask the next (token-free) step to build it.
set -euo pipefail

release_token=${GITHUB_TOKEN-}
export -n release_token
unset GITHUB_TOKEN

if [ -z "${PTY_TREE-}" ]; then
  printf 'build=true\n' >> "$GITHUB_OUTPUT"
  exit 0
fi

status=0
GITHUB_TOKEN="$release_token" bun -e 'const { stagePtyRelease } = await import("./scripts/pty-sidecar.ts"); const result = await stagePtyRelease(process.env.PTY_TREE, process.env.LAUNCHER_TREE ?? ""); console.log(result.message); process.exit(result.ok ? 0 : result.downloadFailed ? 1 : 3)' || status=$?
case "$status" in
  0) exit 0 ;;
  3) ;;
  *) exit "$status" ;;
esac

case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64) platform=linux-x64 ;;
  Linux-ARM64) platform=linux-arm64 ;;
  macOS-X64) platform=darwin-x64 ;;
  macOS-ARM64) platform=darwin-arm64 ;;
  *) echo "::error::no Rust PTY host is built for $RUNNER_OS $RUNNER_ARCH" >&2; exit 1 ;;
esac
tag=$(curl -fsSI --retry 3 "https://github.com/$REPOSITORY/releases/latest" | tr -d '\r' | sed -n 's|^[Ll]ocation: .*/releases/tag/||p')
release="https://github.com/$REPOSITORY/releases/download/$tag"
manifest=
if [ -n "$tag" ]; then
  status=0
  manifest=$(GITHUB_TOKEN="$release_token" bun ./scripts/release-asset.ts "$release/ovis-pty-sidecar.json") || status=$?
  if [ "$status" -ne 0 ] && [ "$status" -ne 3 ]; then exit "$status"; fi
fi

if [ -n "$manifest" ] && [ "$(jq -r .crate <<<"$manifest")" = "$PTY_TREE" ]; then
  out=crates/pty-sidecar/target/release
  file=$(jq -r --arg p "$platform" '.assets[$p].file' <<<"$manifest")
  sha=$(jq -r --arg p "$platform" '.assets[$p].sha256' <<<"$manifest")
  [[ "$file" =~ ^ovis-pty-sidecar-(linux-x64|linux-arm64|darwin-universal)$ && "$sha" =~ ^[0-9a-f]{64}$ ]] || {
    echo "::error::invalid released Rust PTY host asset for $platform" >&2
    exit 1
  }
  mkdir -p "$out"
  GITHUB_TOKEN="$release_token" bun ./scripts/release-asset.ts "$release/$file" "$out/ovis-pty-sidecar"
  printf '%s  %s\n' "$sha" "$out/ovis-pty-sidecar" | sha256sum -c -
  chmod +x "$out/ovis-pty-sidecar"
else
  printf 'build=true\n' >> "$GITHUB_OUTPUT"
fi
