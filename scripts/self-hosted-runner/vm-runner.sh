#!/usr/bin/env bash
# vm-runner.sh setup | register <name> <labels> | supervise | ensure | refresh [force] | stop   (on a cloud VM, as a user
# with passwordless sudo)
#   setup      docker.io, dockerd (no systemd: started here), image herdr-ci-runner:local built from public main's
#              scripts/self-hosted-runner (the same Dockerfile, pins and job-started.sh guard as this PC's runners)
#   register   reads a registration token on stdin (never in argv or env), runs config.sh once in a throwaway container
#              and keeps the runner's credential files in the root-owned docker volume ovis-vm-cred (mode 700, uid 1001)
#   supervise  forever: one fresh container per job (run.sh --once with the credential copied in), alone on its own
#              docker network, tmpfs /w and /tmp, all 4 CPUs, the per-host check caps of a 4-vCPU machine
#   ensure     starts the supervisor in the background unless it runs (these VMs have no systemd: the maintainer PC
#              calls it every few minutes, README "Cloud VM runners")
#   refresh    the check the supervisor makes between listeners and every minute while one waits, now: when main's
#              scripts/self-hosted-runner is not the tree of the last complete update, or main's vm-runner.sh is not
#              this one, both are updated from main for the next listener (refresh_runner); a listener already waiting
#              keeps its image; `refresh force` rebuilds even an image of main's tree. Only a main commit whose CI verdict
#              passed is applied (ci_verdict); ~/.ovis-runner-pin naming a commit applies that one instead, main ignored,
#              and one that names none pauses every refresh. Each applied generation is a line of ~/.ovis-ci/applied.tsv
#   stop       stops the supervisor and the running job container
# Sharing the VM with `dori heavy` (ovis-remote-run, one run at a time under the flock ~/ovis-remote/locks/slot.1): no
# runner is offered while that run holds the slot, and while a job runs ~/.ovis-ci/busy exists, which the heavy pool
# reads as "busy" (its probe fails and its run waits), so a job and a heavy run do not share the 4 vCPUs.
set -euo pipefail
# this copy, and the checksum of the code running: the file bash opened (fd 255), whatever a refresh has renamed over
# its path since; a supervisor whose file differs from it runs the new copy before its next listener. Empty when that
# file cannot be read: the path is no evidence of the code running, so the supervisor does not start then.
SELF=$(readlink -f "$0")
SELF_SUM=$({ cksum < "/proc/$$/fd/255"; } 2>/dev/null) || SELF_SUM=
# a listener starts from the images of one generation, herdr-ci-runner:gen-<id> (and ovis-hook-test:gen-<id>), by
# image id; a generation's id is its tree and the time it was built (<tree>-<unix time in ns>), new for every build;
# herdr-ci-runner:local names the latest one too, for register, setup and the README's checks
IMAGE=herdr-ci-runner:local RUNNER_REPO=herdr-ci-runner HOOK_REPO=ovis-hook-test
VOL=ovis-vm-cred NET=bridge LOG=$HOME/.ovis-ci/runner.log
BUSY=$HOME/.ovis-ci/busy HEAVY_SLOT=$HOME/ovis-remote/locks/slot.1 JOB_OUT=$HOME/.ovis-ci/job.out
# the public repository whose main the image and this script come from, read without credentials
SOURCE=https://github.com/ovis-sh/ovis.git
# held while a refresh or setup builds, and by the supervisor from its last checks until its listener started;
# main-seen caches "commit tree blob" of the last main read; refresh-failed names a tree whose update failed (retried
# after 30 minutes); generation names the tree whose every part is built, renamed into place last: the one source of
# what a listener starts from
REFRESH_LOCK=$HOME/.ovis-ci/refresh.lock MAIN_SEEN=$HOME/.ovis-ci/main-seen REFRESH_FAILED=$HOME/.ovis-ci/refresh-failed
GENERATION=$HOME/.ovis-ci/generation
# main-verdict caches "commit verdict" of the last CI verdict read (ci_verdict); applied.tsv gets "time commit tree
# generation" for every generation built; refresh-held is the last reason a refresh applied nothing, logged once
MAIN_VERDICT=$HOME/.ovis-ci/main-verdict APPLIED=$HOME/.ovis-ci/applied.tsv REFRESH_HELD=$HOME/.ovis-ci/refresh-held
# the public API of SOURCE's repository, read without credentials
GH_API=https://api.github.com/repos/ovis-sh/ovis
# the owner's pin: a commit sha, which every refresh applies instead of main; a file naming none pauses them all.
# pin-script-kept names a pinned commit whose own vm-runner.sh does not follow the pin, so this copy stays.
PIN=$HOME/.ovis-runner-pin PIN_KEPT=$HOME/.ovis-ci/pin-script-kept
# The next line tells a refresh that a commit's copy of this script follows the pin: a pinned commit's copy without it
# is never swapped in, so a pin cannot hand the VM to a script that would go back to main.
# ovis-runner-pin-aware
# held by the supervisor for its whole life: one supervisor per VM, and how `ensure` knows one runs
SUPERVISOR_LOCK=$HOME/.ovis-ci/supervise.lock
mkdir -p "$HOME/.ovis-ci"
# these runners cannot read the merge queue (no token): their merge queue jobs rely on pr-merge refusing a fork's pull
# request (job-started.sh, ovis-sh/ovis#5998)
# (written only when it says something else, and whole: a job reads it once, at its start)
[ "$(cat "$HOME/.ovis-ci/merge-queue-guard" 2>/dev/null)" = pr-merge ] \
  || { printf 'pr-merge\n' > "$HOME/.ovis-ci/merge-queue-guard.new" && mv -f "$HOME/.ovis-ci/merge-queue-guard.new" "$HOME/.ovis-ci/merge-queue-guard"; }
# A CI-only VM (~/ovis-remote/ci-only: no `dori heavy` run comes here) gives ci.yml's Hook kill tests job a Docker API of
# its own: hook-docker-proxy.ts, run by root, passes only the hook test's build and container (no network, no
# capability, two binds in HOOK_DIR) and answers every other call 403, so the job never reaches the daemon itself.
# HOOK_DIR is root's; its src and out are the job user's, emptied before every job and mounted at the same path, which
# is what the binds the proxy allows name.
# Each generation's proxy and bun are root's, in HOOK_OPT/gen-<tree>. The job asks the proxy for HOOK_IMAGE by that
# name; the proxy runs the generation's hook image, by the id it was started with.
# OVIS_VM_HOOK_ROOT puts these root-owned paths under a test's own directory (unset on a VM).
HOOK_ROOT=${OVIS_VM_HOOK_ROOT:-}
CI_ONLY=$HOME/ovis-remote/ci-only HOOK_DIR=$HOOK_ROOT/var/lib/ovis-hookjob HOOK_SOCKET_DIR=$HOOK_ROOT/run/ovis-hook-docker HOOK_OPT=$HOOK_ROOT/opt/ovis-hook-proxy
HOOK_IMAGE=ovis-hook-test:vm HOOK_IMG=$HOOK_ROOT/var/lib/ovis-hookjob.img HOOK_SIZE=4G HOOK_INODES=400000
# a daemon call that answers within a minute or fails (status 124 when it ran out of time)
dk() { timeout 60 sudo -n docker "$@"; }
# the proxy's process, by the pid it wrote when it started: running while that pid runs the proxy (of any generation,
# or the unversioned one of an earlier version of this script)
hook_proxy_pid() {
  local pid; pid=$(sudo -n cat "$HOOK_SOCKET_DIR/proxy.pid" 2>/dev/null) || return 1
  [[ $pid =~ ^[0-9]+$ ]] && sudo -n tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null \
    | grep -Eq "^$HOOK_OPT/(gen-[0-9a-f]{40}-[0-9]+/)?bun $HOOK_OPT/(gen-[0-9a-f]{40}-[0-9]+/)?hook-docker-proxy.ts " && echo "$pid"
}
# after a job: its proxy (by pid, waited for), its hook container (by its fixed name) and its filesystem go; fails, and
# then no job is taken, while any of them is still there
hook_down() {
  local pid; pid=$(hook_proxy_pid || true)
  if [ -n "$pid" ]; then
    sudo -n kill "$pid"
    for _ in $(seq 50); do sudo -n test -e "/proc/$pid" || break; sleep 0.1; done
    sudo -n test -e "/proc/$pid" && { sudo -n kill -9 "$pid"; sleep 0.5; }
    # the process this proxy was, by its pid: gone, or no job is taken
    ! sudo -n test -e "/proc/$pid" || return 1
  fi
  dk rm -f ovis-hook-kill-tests >/dev/null 2>&1
  # gone by the daemon's own answer: a list it gave without error, with no such container in it
  local left; left=$(dk ps -aq --filter 'name=^/ovis-hook-kill-tests$') || return 1
  [ -z "$left" ] || return 1
  if mountpoint -q "$HOOK_DIR"; then sudo -n umount "$HOOK_DIR" || return 1; fi
  sudo -n rm -rf "$HOOK_DIR" "$HOOK_SOCKET_DIR" "$HOOK_IMG"
  [ ! -e "$HOOK_DIR" ] && [ ! -e "$HOOK_IMG" ]
}
# before a job: a filesystem of its own (HOOK_SIZE, HOOK_INODES: what the job's checkout and the container's output
# may take of the VM's disk) with an empty src and out the job user owns, and a proxy of its own, of the generation
# select_generation chose (GEN, RUN_HOOK_IMAGE)
hook_up() {
  hook_down || return 1
  sudo -n fallocate -l "$HOOK_SIZE" "$HOOK_IMG" && sudo -n mkfs.ext4 -q -F -N "$HOOK_INODES" -m 0 "$HOOK_IMG" >/dev/null \
    && sudo -n mkdir -m 0755 "$HOOK_DIR" "$HOOK_SOCKET_DIR" && sudo -n mount -o loop,nosuid,nodev,noexec "$HOOK_IMG" "$HOOK_DIR" \
    && sudo -n chmod 0755 "$HOOK_DIR" && sudo -n rm -rf "$HOOK_DIR/lost+found" \
    && sudo -n mkdir -m 0755 "$HOOK_DIR/src" "$HOOK_DIR/out" && sudo -n chown 1001:1001 "$HOOK_DIR/src" "$HOOK_DIR/out" || return 1
  # one job's log (it stops at 1000 lines: hook-docker-proxy.ts)
  (sudo -n setsid sh -c 'echo $$ > "$0/proxy.pid"; exec "$4" "$1" --listen "$0/docker.sock" --upstream /var/run/docker.sock --hook-dir "$2" --image "$3"' \
    "$HOOK_SOCKET_DIR" "$HOOK_OPT/gen-$GEN/hook-docker-proxy.ts" "$HOOK_DIR" "$RUN_HOOK_IMAGE" "$HOOK_OPT/gen-$GEN/bun" \
    </dev/null >"$HOME/.ovis-ci/hook-proxy.log" 2>&1 8>&- 9>&- &)
  for _ in $(seq 50); do [ -S "$HOOK_SOCKET_DIR/docker.sock" ] && break; sleep 0.2; done
  [ -S "$HOOK_SOCKET_DIR/docker.sock" ] && hook_proxy_pid >/dev/null && sudo -n chmod 0666 "$HOOK_SOCKET_DIR/docker.sock"
}
note() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG" >&2; }
# No job holds the VM: no busy mark and no job named in the listener's output
job_idle() { [ ! -e "$BUSY" ] && ! grep -qs 'Running job:' "$JOB_OUT"; }
# Fetches exactly commit $2 into a new bare repository $1 (depth 1; $3 may add --filter=blob:none) and fails unless that
# commit is what arrived: whatever main is by then, every part of a refresh comes from the commit ls-remote named
fetch_commit() {
  git init -q --bare "$1" && timeout 600 git -C "$1" fetch -q --depth 1 ${3:+"$3"} "$SOURCE" "$2" \
    && [ "$(git -C "$1" rev-parse --verify -q 'FETCH_HEAD^{commit}')" = "$2" ]
}
# Sets M_HEAD to main's commit (ls-remote), then M_TREE and M_BLOB from it (read_commit)
read_main() {
  M_HEAD=$(timeout 120 git ls-remote "$SOURCE" refs/heads/main | cut -f1)
  [[ $M_HEAD =~ ^[0-9a-f]{40}$ ]] || { note "refresh: could not read main from $SOURCE; no rebuild"; return 1; }
  read_commit "$M_HEAD"
}
# Sets M_TREE and M_BLOB to commit $1's scripts/self-hosted-runner tree and vm-runner.sh blob, read from a tree-only
# fetch of exactly that commit, once per commit (cached in main-seen). git's HTTP protocol, not the API and its rate limit.
read_commit() {
  local seen="" g
  read -r seen M_TREE M_BLOB 2>/dev/null < "$MAIN_SEEN" || true
  [ "$seen" = "$1" ] && [ -n "${M_BLOB:-}" ] && return 0
  g=$(mktemp -d)
  if ! { fetch_commit "$g" "$1" --filter=blob:none && M_TREE=$(git -C "$g" rev-parse "$1:scripts/self-hosted-runner") \
      && M_BLOB=$(git -C "$g" rev-parse "$1:scripts/self-hosted-runner/vm-runner.sh"); }; then
    rm -rf "$g"; note "refresh: could not fetch ${1:0:9}'s scripts/self-hosted-runner; no rebuild"; return 1
  fi
  rm -rf "$g"; printf '%s %s %s\n' "$1" "$M_TREE" "$M_BLOB" > "$MAIN_SEEN"
}
# Sets VERDICT to what ci.yml's own verdict job concluded for commit $1, read without credentials from the public API in
# two calls: the commit's ci.yml push runs on main, whose newest run, as its latest attempt stands, must itself have
# completed with success; then the latest `CI verdict` check runs of that run's current check suite, each of which
# must come from GitHub Actions (app github-actions, id 15368), that suite and that commit. success only when the run
# and every verdict (at least one) have status "completed" and conclusion "success" exactly; pending while there is no
# run yet or the run (a re-run included) or a verdict is queued, waiting or in progress; failed when the run or a
# verdict concluded anything else (cancelled and superseded included), or the run passed without one; unreadable when
# a call failed (a rate limit's 403 among them), an answer is not JSON, lacks a field read here, holds a status this
# does not know (an empty one included), names another workflow, event, branch, commit, app or suite, or holds more
# than its one page of 100. Cached in main-verdict, a success for
# good and any other answer for 10 minutes: two calls per main commit, and at most 12 an hour while one waits, of the
# 60 an address gets unauthenticated.
ci_verdict() {
  local seen="" runs checks suite
  read -r seen VERDICT 2>/dev/null < "$MAIN_VERDICT" || true
  if [ "$seen" = "$1" ] && { [ "$VERDICT" = success ] || [ -n "$(find "$MAIN_VERDICT" -mmin -10)" ]; }; then return 0; fi
  VERDICT=unreadable
  # The state of a run or check run as reported: "completed" with a non-empty conclusion, one of the waiting states with
  # a null conclusion, anything else unreadable; then the newest push run's verdict, or its suite when it passed
  local state='def state: if .status == "completed" and (.conclusion | type) == "string" and .conclusion != "" then (if .conclusion == "success" then "success" else "failed" end)
    elif (.status | IN("queued", "in_progress", "waiting", "requested", "pending")) and has("conclusion") and .conclusion == null then "pending"
    else "unreadable" end;'
  if runs=$(gh_api "actions/workflows/ci.yml/runs?head_sha=$1&event=push&branch=main&per_page=100") \
      && suite=$(jq -er --arg sha "$1" "$state"'
        if (.total_count | type) != "number" or (.workflow_runs | type) != "array" or (.workflow_runs | length) != .total_count then "unreadable"
        elif any(.workflow_runs[]; .path != ".github/workflows/ci.yml" or .event != "push" or .head_branch != "main" or .head_sha != $sha
          or (.id | type) != "number" or (.run_attempt | type) != "number" or (.check_suite_id | type) != "number" or state == "unreadable") then "unreadable"
        elif .total_count == 0 then "pending"
        else .workflow_runs | max_by(.id) | if state == "success" then .check_suite_id else state end end' <<<"$runs" 2>/dev/null); then
    if [[ ! $suite =~ ^[0-9]+$ ]]; then
      VERDICT=$suite
    elif checks=$(gh_api "check-suites/$suite/check-runs?check_name=CI%20verdict&filter=latest&per_page=100"); then
      VERDICT=$(jq -er --arg sha "$1" --argjson suite "$suite" "$state"'
        if (.total_count | type) != "number" or (.check_runs | type) != "array" or (.check_runs | length) != .total_count then "unreadable"
        elif any(.check_runs[]; .name != "CI verdict" or .head_sha != $sha or .app.slug != "github-actions" or .app.id != 15368
          or .check_suite.id != $suite or state == "unreadable") then "unreadable"
        elif .total_count == 0 then "failed"
        elif any(.check_runs[]; state == "pending") then "pending"
        elif all(.check_runs[]; state == "success") then "success"
        else "failed" end' <<<"$checks" 2>/dev/null) || VERDICT=unreadable
    fi
  fi
  printf '%s %s\n' "$1" "$VERDICT" > "$MAIN_VERDICT"
}
# GETs $1 of GH_API without credentials, the body on stdout; fails on an error answer or after a minute
gh_api() { timeout 60 curl -fsS -H 'Accept: application/vnd.github+json' "$GH_API/$1" 2>/dev/null; }
# Sets pin to the sha the pin file holds: exactly 40 lowercase hex digits and at most one newline after them, nothing
# else (no other line, space or carriage return); fails otherwise, an unreadable file included
read_pin() {
  local size content=""
  size=$(wc -c < "$PIN" 2>/dev/null) || return 1
  IFS= read -r -d '' content < "$PIN" 2>/dev/null || true
  # every byte read (a NUL ends the read early), and the one form allowed
  [ "${#content}" = "$size" ] && [[ $content =~ ^[0-9a-f]{40}$'\n'?$ ]] || return 1
  pin=${content%$'\n'}
}
# Logs why a refresh applies nothing, once while that reason stays the same (a refresh runs every minute)
hold() {
  [ "$(cat "$REFRESH_HELD" 2>/dev/null)" = "$1" ] || { note "refresh: $1"; printf '%s\n' "$1" > "$REFRESH_HELD"; }
}
# Puts commit $1 (main's, or the pin's), whose scripts/self-hosted-runner is tree $2, in place, all from that one commit. First this
# script: when main's differs it is swapped in whole (by rename) and 2 returned, for the caller to run the new copy,
# which builds. Then the parts of a new generation, id <tree>-<now> (a rebuild of the same tree, forced or by setup,
# gets its own, so it never writes into names a listener may use), each under its own name: the runner image
# herdr-ci-runner:gen-<id> labelled org.ovis.runner-tree=$2 (as run.sh's), and on a CI-only VM the hook test's image
# ovis-hook-test:gen-<id> and the proxy and bun in HOOK_OPT/gen-<id>. Nothing a listener uses changes until the
# generation file, renamed into place once every part is built, names the new id; until then the previous complete
# generation keeps serving. A generation gets its line in applied.tsv before it is put in place, and none is put in
# place without one. With $3 = pinned, a copy of this script that does not follow the pin (no ovis-runner-pin-aware
# line) is not swapped in: this copy stays, the commit is named in pin-script-kept, and the rest is built.
build_from_main() {
  local head=$1 tree=$2 pinned=${3:-} g ctx t rc=0 id opt
  id=$tree-$(date +%s%N) opt=$HOOK_OPT/gen-$id
  g=$(mktemp -d) ctx=$g/ctx
  if ! fetch_commit "$g/git" "$head"; then note "refresh: could not fetch commit ${head:0:9}; nothing built"; rm -rf "$g"; return 1; fi
  if [ "$(git -C "$g/git" rev-parse "$head:scripts/self-hosted-runner")" != "$tree" ] \
      || ! { mkdir "$ctx" && git -C "$g/git" archive "$head:scripts/self-hosted-runner" | tar -x -C "$ctx"; }; then
    note "refresh: commit ${head:0:9} did not give tree $tree; nothing built"; rm -rf "$g"; return 1
  fi
  if ! cmp -s "$ctx/vm-runner.sh" "$SELF" && [ -n "$pinned" ] && ! grep -qx '# ovis-runner-pin-aware' "$ctx/vm-runner.sh"; then
    if ! printf '%s\n' "$head" > "$PIN_KEPT"; then note "refresh: could not record $PIN_KEPT; nothing built"; rm -rf "$g"; return 1; fi
    note "refresh: pinned commit ${head:0:9}'s vm-runner.sh does not know the pin; keeping $SELF and building the rest of that commit"
  elif ! cmp -s "$ctx/vm-runner.sh" "$SELF"; then
    if install -m 0755 "$ctx/vm-runner.sh" "$SELF.new" && mv -f "$SELF.new" "$SELF"; then
      note "replaced $SELF with the vm-runner.sh of commit ${head:0:9}"; rc=2
    else
      note "refresh: could not replace $SELF with commit ${head:0:9}'s vm-runner.sh"; rm -f "$SELF.new"; rc=1
    fi
    rm -rf "$g"; return "$rc"
  fi
  t=$SECONDS
  if ! timeout 3600 sudo -n docker build -q --label "org.ovis.runner-tree=$tree" -t "$RUNNER_REPO:gen-$id" "$ctx" >/dev/null; then
    note "refresh: building $RUNNER_REPO:gen-$id failed; the previous generation stays"; rm -rf "$g"; return 1
  fi
  # the hook test's Docker API (CI-only VMs only start it): the hook test's image, built here from main's Dockerfile
  # (a job builds nothing), and root's copies of the proxy and of the bun that image pins, which jobs cannot change
  if [ -f "$CI_ONLY" ] && ! { timeout 3600 sudo -n docker build -q -t "$HOOK_REPO:gen-$id" -f "$ctx/hook-test.Dockerfile" "$ctx" >/dev/null \
      && sudo -n mkdir -p "$opt" \
      && sudo -n install -m 0644 -o 0 -g 0 "$ctx/hook-docker-proxy.ts" "$opt/hook-docker-proxy.ts" \
      && dk run --rm --network none --user 0:0 -v "$opt:/out" --entrypoint sh "$HOOK_REPO:gen-$id" \
        -c 'install -m 0755 -o 0 -g 0 "$(command -v bun)" /out/bun'; }; then
    note "refresh: the hook test's image, proxy or bun of tree $tree could not be built; the previous generation stays"; rm -rf "$g"; return 1
  fi
  if ! printf '%s\t%s\t%s\t%s\n' "$(date -u +%FT%TZ)" "$head" "$tree" "$id" >> "$APPLIED"; then
    note "refresh: generation $id could not be logged in $APPLIED; the previous one stays"; rm -rf "$g"; return 1
  fi
  if ! { printf '%s\n' "$id" > "$GENERATION.new" && mv -f "$GENERATION.new" "$GENERATION"; }; then
    note "refresh: generation $id could not be recorded; the previous one stays"; rm -rf "$g"; return 1
  fi
  # listeners use the generation already; register and setup use this name, which a later refresh gives again
  if ! dk tag "$RUNNER_REPO:gen-$id" "$IMAGE"; then
    note "refresh: generation $id is in place but could not be named $IMAGE; a later refresh names it"; rm -rf "$g"; return 1
  fi
  note "built generation $id in $((SECONDS - t)) s from commit ${head:0:9}"
  rm -rf "$g"
}
# The one generation the next listener starts from (the caller holds the refresh lock, so none is published meanwhile):
# GEN, read once, and its parts pinned by image id, RUN_IMAGE and on a CI-only VM RUN_HOOK_IMAGE; then older
# generations go (prune_generations). A generation being built waits for the lock.
select_generation() {
  GEN=$(cat "$GENERATION" 2>/dev/null) && [[ $GEN =~ ^[0-9a-f]{40}-[0-9]+$ ]] && generation_complete "$GEN" \
    && RUN_IMAGE=$(dk image inspect -f '{{.Id}}' "$RUNNER_REPO:gen-$GEN") \
    && { [ ! -f "$CI_ONLY" ] || RUN_HOOK_IMAGE=$(dk image inspect -f '{{.Id}}' "$HOOK_REPO:gen-$GEN"); } || return 1
  prune_generations
  return 0
}
# Whether every part of generation $1 is there: its runner image, labelled with its tree, and on a CI-only VM its hook
# image, proxy and bun. The same answer decides whether a refresh has anything to do and whether a listener may start.
generation_complete() {
  [ "$(dk image inspect -f '{{index .Config.Labels "org.ovis.runner-tree"}}' "$RUNNER_REPO:gen-$1" 2>/dev/null)" = "${1%-*}" ] \
    && { [ ! -f "$CI_ONLY" ] || { dk image inspect "$HOOK_REPO:gen-$1" >/dev/null 2>&1 \
      && sudo -n test -s "$HOOK_OPT/gen-$1/hook-docker-proxy.ts" && sudo -n test -x "$HOOK_OPT/gen-$1/bun"; }; }
}
# Removes each generation other than GEN that nothing uses, as the daemon and the process table say now: no container
# (running, created or stopped) of its runner or hook image, by image id, and no process run from its proxy directory.
# Whatever cannot be confirmed (a list that fails) is kept.
# A VM that never held a hook proxy has no HOOK_OPT, which lists no generation; one that exists but cannot be listed
# stops the pruning. A tag the daemon lists but cannot inspect keeps its generation.
prune_generations() {
  local names old tag id in_use users listed
  names=$({ dk images --format '{{.Tag}}' "$RUNNER_REPO" && dk images --format '{{.Tag}}' "$HOOK_REPO" \
    && { [ ! -d "$HOOK_OPT" ] || sudo -n find "$HOOK_OPT" -mindepth 1 -maxdepth 1 -name 'gen-*' -printf '%f\n'; }; } 2>/dev/null) || return 0
  for old in $(printf '%s\n' "$names" | grep -E '^gen-[0-9a-f]{40}-[0-9]+$' | grep -vx "gen-$GEN" | sort -u); do
    in_use=0
    for tag in "$RUNNER_REPO:$old" "$HOOK_REPO:$old"; do
      if id=$(dk image inspect -f '{{.Id}}' "$tag" 2>/dev/null); then
        users=$(dk ps -aq --filter "ancestor=$id") || { in_use=1; break; }
        [ -z "$users" ] || { in_use=1; break; }
      else
        listed=$(dk images -q "$tag") || { in_use=1; break; }
        [ -z "$listed" ] || { in_use=1; break; }
      fi
    done
    pgrep -f "$HOOK_OPT/$old/" >/dev/null; [ $? = 1 ] || in_use=1
    (( in_use )) && continue
    dk rmi "$RUNNER_REPO:$old" "$HOOK_REPO:$old" >/dev/null 2>&1
    sudo -n rm -rf "${HOOK_OPT:?}/$old"
  done
}
# Keeps this VM's runner on public main's scripts/self-hosted-runner, between jobs only: never while a job holds the VM
# (job_idle) or a heavy run its slot, which the build holds meanwhile, and never by stopping a listener: one already
# waiting keeps its image, the next one starts on the new generation. Up to date when the generation and its runner
# image's label name main's tree and this script is main's. Main's commit is applied only once its CI verdict passed
# (ci_verdict); until then, or while the pin file pauses refreshes, the generation stays and the reason is logged once.
# With a pin, its commit takes main's place and no verdict is asked. Returns 1, logged, when main could not be read or
# the update failed (that tree is tried again after 30 minutes), 2 when it replaced this script (the caller runs the
# new copy).
refresh_runner() {
  local rc=0
  { exec 8>"$REFRESH_LOCK" && flock 8; } || { note "refresh: could not take $REFRESH_LOCK; no rebuild"; return 1; }
  refresh_locked "${1:-}" || rc=$?
  exec 8>&-
  return "$rc"
}
refresh_locked() {
  local force=$1 have rc=0 pin="" src=main
  job_idle || return 0
  # the pin is read first, before anything that could replace or re-run this script
  if [ -e "$PIN" ] || [ -L "$PIN" ]; then
    if ! read_pin; then
      hold "$PIN holds no commit sha (empty, unreadable, or anything but 40 hex digits and one newline): every refresh is paused until it names one or is removed"
      return 0
    fi
    M_HEAD=$pin src="pinned commit"
    read_commit "$pin" || return 1
  else
    read_main || return 1
  fi
  have=$(cat "$GENERATION" 2>/dev/null)
  # this script is current when it is the commit's copy, or the pinned commit's copy was kept out (pin-script-kept)
  if [ "$force" != force ] && [ "${have%-*}" = "$M_TREE" ] \
      && { [ "$(git hash-object "$SELF")" = "$M_BLOB" ] || { [ -n "$pin" ] && [ "$(cat "$PIN_KEPT" 2>/dev/null)" = "$pin" ]; }; } \
      && generation_complete "$have"; then
    # the usual name follows the generation (a refresh that could not give it gives it now): left alone only when both
    # ids were read and are the same; a generation id that cannot be read is reported and tried again later
    local gen_id alias_id
    if ! gen_id=$(dk image inspect -f '{{.Id}}' "$RUNNER_REPO:gen-$have" 2>/dev/null) || [ -z "$gen_id" ]; then
      note "refresh: could not read the image id of generation $have; $IMAGE not checked"; return 1
    fi
    alias_id=$(dk image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null) || alias_id=
    if [ "$alias_id" != "$gen_id" ]; then
      if ! dk tag "$RUNNER_REPO:gen-$have" "$IMAGE"; then note "refresh: could not name generation $have $IMAGE"; return 1; fi
      note "refresh: named generation $have $IMAGE"
    fi
    rm -f "$REFRESH_HELD"; return 0
  fi
  if [ "$force" != force ] && [ "$(cat "$REFRESH_FAILED" 2>/dev/null)" = "$M_TREE" ] && [ -n "$(find "$REFRESH_FAILED" -mmin -30)" ]; then
    return 1
  fi
  if [ -z "$pin" ]; then
    ci_verdict "$M_HEAD"
    if [ "$VERDICT" != success ]; then
      hold "main ${M_HEAD:0:9}'s CI verdict is $VERDICT; generation ${have:-none} stays, asked again on a later check"
      return 0
    fi
  fi
  rm -f "$REFRESH_HELD"
  if [ -e "$HEAVY_SLOT" ]; then
    { exec 7<"$HEAVY_SLOT" && flock -n 7; } || { exec 7<&-; return 0; }
  fi
  if job_idle; then
    note "refresh: $src ${M_HEAD:0:9}'s scripts/self-hosted-runner is $M_TREE, the generation ${have:-none}; updating for the next listener"
    build_from_main "$M_HEAD" "$M_TREE" ${pin:+pinned} || rc=$?
    case $rc in 0) rm -f "$REFRESH_FAILED" ;; 1) echo "$M_TREE" > "$REFRESH_FAILED" ;; esac
  fi
  [ ! -e "$HEAVY_SLOT" ] || exec 7<&-
  return "$rc"
}
# The job container is stopped or absent, by the daemon's answer within a minute; anything else (running, no answer)
# is not confirmed
job_stopped() {
  local state
  state=$(timeout 60 sudo -n docker container inspect -f '{{.State.Running}}' ovis-vm-job 2>&1)
  case $state in false | *"No such container"* | *"No such object"*) return 0 ;; *) return 1 ;; esac
}
dockerd_up() {
  sudo -n docker info >/dev/null 2>&1 && return 0
  (sudo -n nohup dockerd >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 60); do sudo -n docker info >/dev/null 2>&1 && return 0; sleep 1; done
  echo "dockerd did not start" >&2; return 1
}
# A job container reaches the internet and nothing of this VM: not the VM's own ports (the vendor's unauthenticated Docker
# API on 2375, sshd, the agent's services, the mesh host), not private ranges or cloud metadata; only DNS to the
# resolver docker gives it. (A user-defined docker network gets no internet in these VMs; the default bridge does.)
firewall() {
  ipt() { sudo -n iptables "$@"; }
  ipt -C INPUT -i docker0 -j DROP 2>/dev/null || ipt -I INPUT -i docker0 -j DROP || return 1
  for d in 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
    ipt -C DOCKER-USER -i docker0 -d "$d" -j DROP 2>/dev/null || ipt -I DOCKER-USER -i docker0 -d "$d" -j DROP || return 1
  done
  # an any-address port 53 rule from an earlier version of this script goes
  for pr in udp tcp; do
    while ipt -C DOCKER-USER -i docker0 -p "$pr" --dport 53 -j ACCEPT 2>/dev/null; do ipt -D DOCKER-USER -i docker0 -p "$pr" --dport 53 -j ACCEPT || return 1; done
  done
  # DNS to the resolvers a job container is actually given (read from one), IPv4 ones, port 53 only, above the drops
  local servers
  servers=$(dk run --rm --network "$NET" --entrypoint awk "${RUN_IMAGE:-$IMAGE}" '/^nameserver/ {print $2}' /etc/resolv.conf | grep -E '^[0-9]+(\.[0-9]+){3}$') || return 1
  [ -n "$servers" ] || return 1
  for ns in $servers; do
    for pr in udp tcp; do
      ipt -C DOCKER-USER -i docker0 -d "$ns" -p "$pr" --dport 53 -j ACCEPT 2>/dev/null || ipt -I DOCKER-USER -i docker0 -d "$ns" -p "$pr" --dport 53 -j ACCEPT || return 1
    done
  done
}
case "${1:?setup|register|supervise|ensure|refresh|stop}" in
  setup)
    command -v docker >/dev/null || sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io >/dev/null
    dockerd_up
    exec 8>"$REFRESH_LOCK"; flock 8
    read_main
    rc=0; build_from_main "$M_HEAD" "$M_TREE" || rc=$?
    exec 8>&-
    # main's copy of this script replaced this one: it does the setup
    [ "$rc" != 2 ] || exec "$SELF" setup
    [ "$rc" = 0 ]
    firewall
    sudo -n docker volume create "$VOL" >/dev/null
    sudo -n docker run --rm --network none --user 0:0 -v "$VOL:/cred" --entrypoint sh "$IMAGE" -c 'chown 1001:1001 /cred && chmod 700 /cred' ;;
  register)
    name=${2:?name} labels=${3:?labels}; dockerd_up
    # the token is the first line of stdin; it reaches config.sh and nothing else
    sudo -n docker run --rm -i --network "$NET" -v "$VOL:/cred" -e NAME="$name" -e LABELS="$labels" --entrypoint bash "$IMAGE" -c '
      IFS= read -r T; ./config.sh --unattended --disableupdate --url https://github.com/ovis-sh/ovis --token "$T" \
        --name "$NAME" --labels "$LABELS" --work /w --replace >/tmp/config.log 2>&1 || { tail -3 /tmp/config.log; exit 1; }
      unset T; cp .runner .credentials .credentials_rsaparams /cred/ && chmod 600 /cred/.runner /cred/.credentials /cred/.credentials_rsaparams && echo "registered $NAME ($LABELS)"' ;;
  supervise)
    # a job container that ends non-zero (a failed or cancelled job) must not end the loop: no set -e from here on
    set +e
    exec 9>"$SUPERVISOR_LOCK"
    flock -n 9 || { echo "a supervisor already runs"; exit 0; }
    [ -n "$SELF_SUM" ] || { note "supervisor: cannot read the script bash runs (/proc/$$/fd/255); not supervising"; exit 1; }
    dockerd_up
    echo "$$" > "$HOME/.ovis-ci/runner.pid"
    # a job container a killed supervisor left keeps its busy mark until it ends
    sudo -n docker wait ovis-vm-job >/dev/null 2>&1
    rm -f "$BUSY"; : > "$JOB_OUT"
    while :; do
      dockerd_up || { sleep 30; continue; }
      # a heavy run holds the VM: offer no runner until it ends
      if [ -e "$HEAVY_SLOT" ] && ! flock -n "$HEAVY_SLOT" true; then sleep 15; continue; fi
      # every listener starts on main's generation when it could be built (waiting for a refresh or setup that builds it;
      # otherwise on the previous complete one), and under main's copy of this script, whoever replaced this file
      refresh_runner; checked=$SECONDS
      # From here until its listener has started the supervisor holds the refresh lock, so no refresh replaces this file
      # or publishes a generation in between: the copy checked is the one that starts the listener, on the generation read
      if ! { exec 8>"$REFRESH_LOCK" && flock 8; }; then note "supervisor: could not take $REFRESH_LOCK; no job taken"; sleep 30; continue; fi
      # the new copy starts without the lock: it is let go before the handoff
      if [ "$(cksum < "$SELF")" != "$SELF_SUM" ]; then note "supervisor: $SELF changed; running the new copy"; exec 8>&-; exec "$SELF" supervise; fi
      # the last job container ended, by the daemon's own answer (stopped or gone), before anything of its generation
      # (its proxy, its images) may go; each daemon call under the lock is bounded, and the lock is let go on expiry
      timeout 60 sudo -n docker wait ovis-vm-job >/dev/null 2>&1
      if ! job_stopped; then exec 8>&-; note "supervisor: the last job container is not confirmed ended; no job taken"; sleep 30; continue; fi
      if ! select_generation; then exec 8>&-; note "supervisor: no complete generation of the runner; no job taken"; sleep 30; continue; fi
      # never a job without the firewall
      firewall || { exec 8>&-; echo "$(date -u +%FT%TZ) firewall could not be applied; no job taken" >> "$LOG"; sleep 30; continue; }
      hook=()
      if [ -f "$CI_ONLY" ]; then
        # a CI-only VM takes a job only with the hook test's proxy and directory ready for it
        hook_up || { exec 8>&-; echo "$(date -u +%FT%TZ) the hook test's proxy could not start; no job taken" >> "$LOG"; hook_down; sleep 30; continue; }
        hook=(-v "$HOOK_DIR:$HOOK_DIR" -v "$HOOK_SOCKET_DIR:$HOOK_SOCKET_DIR:ro" -v /usr/bin/docker:/usr/local/bin/docker:ro
          -e "HOOK_DOCKER_HOST=unix://$HOOK_SOCKET_DIR/docker.sock" -e "HOOK_JOB_DIR=$HOOK_DIR" -e "HOOK_IMAGE=$HOOK_IMAGE")
      fi
      started=$SECONDS
      out=$JOB_OUT
      # emptied here, not by the job's redirection: the busy check below must never read the last job's output
      : > "$out"
      echo "$(date -u +%FT%TZ) job container start" >> "$LOG"
      # created here, under the lock, so the listener exists on this generation before any refresh can go on; then
      # started and attached in the background (a stopped container of the last job, or one a create that ran out of
      # time left behind, goes first; a running one never)
      dk rm ovis-vm-job >/dev/null 2>&1
      if [ $? = 124 ]; then
        exec 8>&-; note "supervisor: removing the last job container ran out of time; no job taken"; [ ! -f "$CI_ONLY" ] || hook_down; sleep 30; continue
      fi
      if ! timeout 120 sudo -n docker create --rm --name ovis-vm-job --network "$NET" --cpuset-cpus "0-$(( $(nproc) - 1 ))" --shm-size 2g \
        --pids-limit 8192 --ulimit core=0 --security-opt no-new-privileges --cap-drop ALL \
        --tmpfs /w:rw,exec,nosuid,size=4g,uid=1001,gid=1001,mode=0755 --tmpfs /tmp:rw,exec,nosuid,size=4g,mode=1777 \
        -e CHECK_HOST_MAX_RUNS=2 -e CHECK_HOST_TEST_SHARDS=3 -e CHECK_HOST_BROWSER_WORKERS=3 -e CHECK_HOST_UNIT_WORKERS=4 \
        -v "$HOME/.ovis-ci/merge-queue-guard:/etc/ovis-runner/merge-queue-guard:ro" \
        -v "$VOL:/cred:ro" "${hook[@]}" --entrypoint bash "$RUN_IMAGE" \
        -c 'cp /cred/.runner /cred/.credentials /cred/.credentials_rsaparams . && exec ./run.sh --once </dev/null' >/dev/null 2>"$out" 8>&- 9>&-; then
        exec 8>&-; note "supervisor: the job container could not be created in time; no job taken"; [ ! -f "$CI_ONLY" ] || hook_down; sleep 30; continue
      fi
      exec 8>&-
      sudo -n docker start -a ovis-vm-job > "$out" 2>&1 9>&- &
      job=$!
      # the runner prints this line when GitHub hands it a job; from then until the container ends the VM is busy
      while kill -0 "$job" 2>/dev/null; do
        [ -e "$BUSY" ] || ! grep -qs 'Running job:' "$out" || touch "$BUSY"
        # once a minute, in the background so the busy mark above keeps up: the next listener's image, built while this
        # one waits (it is never stopped); a refresh that replaced this script hands on to the new copy
        if (( SECONDS - checked >= 60 )) && { [ -z "${bg:-}" ] || ! kill -0 "$bg" 2>/dev/null; }; then
          ( refresh_runner; [ $? != 2 ] || exec "$SELF" refresh ) </dev/null 9>&- & bg=$!
          checked=$SECONDS
        fi
        sleep 2
      done
      wait "$job"; rc=$?
      if [ -f "$CI_ONLY" ] && ! hook_down; then echo "$(date -u +%FT%TZ) the hook test's last job could not be cleaned up; no job taken until it is" >> "$LOG"; fi
      rm -f "$BUSY"
      cat "$out" >> "$LOG"
      echo "$(date -u +%FT%TZ) job container exit $rc" >> "$LOG"
      # run.sh exits 0 even when its listener gives up, so the output decides: a short run that took no job, or
      # whose listener ended on an error (a removed registration, a session conflict), waits longer each time
      if (( SECONDS - started < 30 )) && { (( rc != 0 )) || ! grep -q 'Running job:' "$out" \
           || grep -qE 'terminated error|Session Conflict|unknown error code' "$out"; }; then wait_s=$(( ${wait_s:-3} * 2 > 300 ? 300 : ${wait_s:-3} * 2 )); else wait_s=3; fi
      # an ended job's output (kept in the log) no longer marks the VM busy for the next refresh
      : > "$out"
      sleep "$wait_s"
    done ;;
  ensure)
    if ! flock -n "$SUPERVISOR_LOCK" true; then echo running; exit 0; fi
    (setsid nohup "$SELF" supervise </dev/null >>"$HOME/.ovis-ci/supervise.log" 2>&1 &)
    echo started ;;
  refresh)
    dockerd_up
    rc=0; refresh_runner "${2:-}" || rc=$?
    # main's copy of this script replaced this one: it does the refresh (a running supervisor changes over between jobs)
    [ "$rc" != 2 ] || exec "$SELF" refresh "${2:-}"
    exit "$rc" ;;
  stop)
    [ -f "$HOME/.ovis-ci/runner.pid" ] && kill "$(cat "$HOME/.ovis-ci/runner.pid")" 2>/dev/null || true
    sudo -n docker rm -f ovis-vm-job >/dev/null 2>&1 || true; rm -f "$HOME/.ovis-ci/runner.pid" "$BUSY"
    hook_down
    echo stopped ;;
esac
