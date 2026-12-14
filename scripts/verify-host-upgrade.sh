#!/usr/bin/env bash
# Run with `bun run check run bash scripts/verify-host-upgrade.sh` in a checkout containing v0.5.16.
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
cd "$repo"
: "${HERDR_TEST_DISPOSABLE_CONFIG:?run through bun run check run}"
[[ $XDG_CONFIG_HOME == "$HERDR_TEST_DISPOSABLE_CONFIG" && -f $XDG_CONFIG_HOME/.ovis-check-run ]]
socket=$(bun -e 'await import("./scripts/test-herdr.ts"); console.log(process.env.HERDR_SOCKET)')
[[ -S $socket && $socket == "$XDG_CONFIG_HOME"/herdr/sessions/*/herdr.sock ]]
work=$(mktemp -d)
manager=
cleanup() {
  if [[ -n $manager ]]; then kill "$manager" 2>/dev/null || :; wait "$manager" || :; fi
  rm -rf -- "$work"
}
trap cleanup EXIT

# Use the previous release's actual verifier and asset rules, not the new verifier with old-shaped data.
for name in server-manifest release-assets; do
  git show "v0.5.16:scripts/$name.ts" > "$work/$name.ts"
done
mkdir "$work/assets"
bun -e '
  import { generateKeyPair, MANIFEST, DIST_ARCHIVE, releaseFile, ptyFile, SERVER_PLATFORMS, PTY_ASSETS, signManifest, sourceTrees, writeManifest } from "./scripts/server-manifest.ts";
  import { writeFileSync } from "node:fs";
  const dir = process.argv[1], reader = process.argv[2];
  const sources = sourceTrees();
  if ("error" in sources) throw Error(sources.error);
  for (const file of [...SERVER_PLATFORMS.map(releaseFile), ...PTY_ASSETS.map(ptyFile), DIST_ARCHIVE]) writeFileSync(`${dir}/${file}`, file);
  const version = "0.5.17", { privateKeyPem, publicKey } = generateKeyPair();
  writeManifest(dir, { version, sources });
  signManifest(dir, privateKeyPem);
  const old = await import(reader);
  const verified = old.verifyRelease(dir, publicKey, { version });
  if (!verified.ok) throw Error(verified.problems.join("\n"));
  writeFileSync(`${dir}/${DIST_ARCHIVE}`, "changed after signing");
  if (old.verifyRelease(dir, publicKey, { version }).ok) throw Error("old verifier accepted altered client");
  console.log(`v0.5.16 verified ${MANIFEST} and rejected changed asset`);
' "$work/assets" "$work/server-manifest.ts"

# A real saved source update. The parent stays on the old release; the moved release is a different,
# clean checkout in the location the old parent accepts. Its health revision distinguishes it from fallback.
old="$work/old"
git clone -q --shared --no-checkout "$repo" "$old"
git -C "$old" checkout -q --detach "$(git rev-parse 'v0.5.16^{commit}')"
head=$(git rev-parse HEAD)
port=$(bun -e 'const s = Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(){}}}); console.log(s.port); s.stop(true)')
export OLD_CHECKOUT="$old" PORT="$port" OVIS_STATE_DIR="$work/state"
updates=$(bun -e 'import { updateStateDir } from "./apps/host/platform/update-state.ts"; console.log(updateStateDir(process.env.OLD_CHECKOUT, Number(process.env.PORT)))')
release="$updates/release-rehearsal"
mkdir -p "$updates" "$work/home"
git clone -q --shared --no-checkout "$repo" "$release"
git -C "$release" checkout -q --detach "$head"
# Resolve installed packages from a common parent. A symlink inside the old checkout would
# be an untracked file (its ignore rule names a directory) and rightly prevent activation.
ln -s "$repo/node_modules" "$work/node_modules"
[[ -z $(git -C "$old" status --porcelain --untracked-files=all) ]]
bun -e 'await Bun.write(process.argv[1], JSON.stringify({directory:process.argv[2],revision:process.argv[3],source_revision:process.argv[4]}))' \
  "$updates/current.json" "$release" "$head" "$(git -C "$old" rev-parse HEAD)"
HOME="$work/home" HOST=127.0.0.1 HERDR_SOCKET="$socket" OVIS_AUTO_UPDATE=0 \
  bun "$old/server/managed.ts" > "$work/managed.log" 2>&1 &
manager=$!
deadline=$((SECONDS + 30))
while (( SECONDS < deadline )) && kill -0 "$manager" 2>/dev/null; do
  if curl -fsS --retry 1 --retry-connrefused --max-time 1 "http://127.0.0.1:$port/api/health" 2>/dev/null | jq -e --arg rev "$head" '.web_ui.revision == $rev' > /dev/null; then
    printf 'v0.5.16 managed -> release/server/supervisor.ts -> release/server/index.ts: HTTP 200, revision %s\n' "$head"
    exit 0
  fi
done
curl -sS --max-time 2 "http://127.0.0.1:$port/api/health" >&2 || :
tail -60 "$work/managed.log" >&2
exit 1
