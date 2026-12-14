#!/usr/bin/env bash
# The flake ledger's first look at a finished run (.github/workflows/queue-flakes.yml), with gh alone, before anything
# is installed: prints found=false only when it read every job's warnings of a green first attempt and none is a flake
# record; found=true when there may be something to record, a run it could not fully read included.
# Reads REPO, RUN_ID, RUN_ATTEMPT, RUN_EVENT, RUN_CONCLUSION and RUN_NAME from the environment.
set -uo pipefail
if [ "$RUN_EVENT" = merge_group ] || [ "$RUN_CONCLUSION" != success ] || [ "$RUN_ATTEMPT" != 1 ] || [ "$RUN_NAME" = Soak ]; then
  echo found=true
  exit 0
fi
if ! jobs=$(gh api "repos/$REPO/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs?per_page=100" --paginate --jq '.jobs[].id'); then
  echo "found=true"
  exit 0
fi
for job in $jobs; do
  [[ "$job" =~ ^[0-9]+$ ]] || { echo found=true; exit 0; }
  # one page holds them all: GitHub keeps at most 50 annotations a check run
  if ! titles=$(gh api "repos/$REPO/check-runs/$job/annotations?per_page=100" --jq '.[].title'); then
    echo found=true
    exit 0
  fi
  # compared line by line in the shell: a pipe into grep -q could stop its writer early and read as no match
  while IFS= read -r title; do
    case "$title" in
      'Flaky test recorded'|'Flaky test in the merge queue') echo found=true; exit 0 ;;
    esac
  done <<< "$titles"
done
echo found=false
