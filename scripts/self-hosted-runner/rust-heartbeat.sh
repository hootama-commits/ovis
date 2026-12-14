#!/usr/bin/env bash
# Rust runners' heartbeat (README "The Rust PTY host job"): while any runner carrying the label
# self-hosted-ovis-rust is online, sets the repository variable CI_RUST_RUNNER_SEEN to the current epoch
# seconds, which scripts/ci-runner-route.sh requires to be fresh before it sends the Rust PTY host job to
# those runners. Listing runners needs a token with administration access, which the workflow token lacks,
# so this runs outside Actions (a systemd user timer on the maintainer PC, every minute) with the
# maintainer's `gh`. No such runner online, or a failed call, writes nothing: the value ages and the
# route goes hosted.
set -euo pipefail

repo="${REPO:-ovis-sh/ovis}"
label="${RUST_RUNNER_LABEL:-self-hosted-ovis-rust}"
# the VM runners' heartbeat is the same with RUST_RUNNER_LABEL=ovis-vm HEARTBEAT_VARIABLE=CI_VM_RUNNER_SEEN
variable="${HEARTBEAT_VARIABLE:-CI_RUST_RUNNER_SEEN}"
# COUNT_VARIABLE (the VM runners': CI_VM_RUNNERS) also gets "<epoch> <online> <idle> <idle CI-only>" from the same
# list: how many of them, and of the runners carrying ovis-vm-ci instead (the VMs no lane's remote check uses, which
# scripts/ci-runner-route.sh sends CI_VM_CI_LABELS' batches to), listen, how many of those run no job, and how many of
# those carry ovis-vm-ci
count_variable="${COUNT_VARIABLE:-}"
ci_only=ovis-vm-ci

# taken before the list is read: a job that starts while it is read counts as started since this time in the route
now="${HEARTBEAT_NOW:-$(date +%s)}"
counts=$(gh api --paginate "repos/$repo/actions/runners?per_page=100" |
  jq -sr --arg label "$label" --arg ci "$ci_only" --argjson count_ci "$([[ -n "$count_variable" ]] && echo true || echo false)" '
    [.[].runners[] | select(.status == "online" and any(.labels[]; (.name | ascii_downcase) as $n | $n == $label or ($count_ci and $n == $ci)))]
    | [.[] | select(.busy | not)] as $idle
    | "\(length) \($idle | length) \([$idle[] | select(any(.labels[]; (.name | ascii_downcase) == $ci))] | length)"')
read -r online idle idle_ci_only <<<"$counts"
if [[ "$online" == 0 ]]; then
  echo "no runner labelled $label is online: heartbeat not written" >&2
  exit 0
fi
gh variable set "$variable" --repo "$repo" --body "$now"
if [[ -n "$count_variable" ]]; then gh variable set "$count_variable" --repo "$repo" --body "$now $online $idle $idle_ci_only"; fi
