#!/bin/sh
# The performance gate: compares the engine of a pull request with the engine of its base and fails
# when it got slower or hungrier by more than the thresholds of packages/edifact/bench/compare.ts.
#
#   scripts/bench-gate.sh <base checkout> <pull request checkout> <output folder> [rounds]
#
# Both versions are measured by the harness of the pull request (bench/gate.ts, with --engine),
# alternately, `rounds` times each (6 by default, so that each side goes first as often as the other), so that a machine that slows down or speeds up
# in the course of the job does not favour one side. The table goes to the job summary of GitHub
# Actions when there is one. Then the harness is run once more with a deliberate slowdown, and the
# comparison must fail: it shows, on every run, that the gate can fail on this machine. See
# docs/performance.md. Run it by hand the same way on two checkouts (for example two git worktrees).
set -eu

if [ "$#" -lt 3 ]; then
  echo "usage: $0 <base checkout> <pull request checkout> <output folder> [rounds]" >&2
  exit 2
fi
base=$(cd "$1" && pwd)
pr=$(cd "$2" && pwd)
out=$3
rounds=${4:-6}
mkdir -p "$out"
out=$(cd "$out" && pwd)
# What an earlier run left must not be taken for this one.
rm -f "$out"/base-*.json "$out"/pr-*.json "$out"/slowed.json

gate="$pr/packages/edifact/bench/gate.ts"
compare="$pr/packages/edifact/bench/compare.ts"
measure() { # <engine src> <result file> [options]
  engine=$1
  result=$2
  shift 2
  node --expose-gc "$gate" "--engine=$engine/packages/edifact/src" "$@" >"$result"
}

round=1
while [ "$round" -le "$rounds" ]; do
  # Who goes first alternates, so that neither side always has the quiet start of the machine.
  if [ $((round % 2)) -eq 1 ]; then first=base second=pr; else first=pr second=base; fi
  for side in "$first" "$second"; do
    if [ "$side" = base ]; then dir=$base; else dir=$pr; fi
    echo "round $round: $side"
    measure "$dir" "$out/$side-$round.json"
  done
  round=$((round + 1))
done

args=""
for file in "$out"/base-*.json; do args="$args --base $file"; done
for file in "$out"/pr-*.json; do args="$args --pr $file"; done
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '### Engine benchmark\n\n' >>"$GITHUB_STEP_SUMMARY"
  # shellcheck disable=SC2086 # the file names are ours and hold no space
  node "$compare" $args --summary "$GITHUB_STEP_SUMMARY" && status=0 || status=$?
else
  # shellcheck disable=SC2086
  node "$compare" $args && status=0 || status=$?
fi

if [ "${BENCH_GATE_CANARY:-1}" = 1 ]; then
  echo "A deliberate slowdown of 2: the gate must fail."
  measure "$pr" "$out/slowed.json" --slowdown=2
  # shellcheck disable=SC2046,SC2086 # the file names are ours and hold no space
  if ! node "$compare" $(for file in "$out"/base-*.json; do printf ' --base %s' "$file"; done) \
    --pr "$out/slowed.json" --quiet --expect-fail; then
    echo "::error::The gate did not fail on a deliberate slowdown: its thresholds or its measures are wrong."
    status=1
  fi
fi
exit "$status"
