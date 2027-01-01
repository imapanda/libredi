#!/usr/bin/env bash
# Takes out of the checkout of a job of ci.yml every file that its path filter does not name:
#
#   .github/scripts/keep-paths.sh <filter>    keeps only the files of that filter
#   .github/scripts/keep-paths.sh --check     checks the filters and the jobs, and changes nothing
#   .github/scripts/keep-paths.sh --filters   lists the names of the filters
#
# A job of ci.yml runs only when a file of its filter changes. Without this, a test that reads another
# file passes here and breaks on main once that file changes, in a pull request whose CI never ran the
# test (#619 did that). With it, such a test fails at once, in the pull request that adds it: the file
# is not there. The fix is to name the file in the filter, in the job `changes` of ci.yml.
#
# It sees what is missing, not what is skipped: a test that passes when its file is absent still passes.
#
# The filters are those of dorny/paths-filter in ci.yml, read with yq, which the runners of GitHub have.
# A pattern is a literal path or a glob from the root of the repository, with no negation: it means the
# same to paths-filter and to `git sparse-checkout`. CI only: run by hand, it empties your checkout.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
workflow=.github/workflows/ci.yml

filters=$(yq --exit-status '.jobs.changes.steps[] | select(.id == "filter") | .with.filters' "$workflow")
names=$(yq 'keys | .[]' <<<"$filters")
# The patterns of a filter, those of the filters it includes (`*name`) among them.
patterns() { FILTER=$1 yq 'explode(.) | .[env(FILTER)] | .. | select(tag == "!!str")' <<<"$filters" | sort -u; }

fail() {
  echo "::error::keep-paths: $*" >&2
  exit 1
}

case "${1:-}" in
  --filters)
    echo "$names"
    exit 0
    ;;
  --check)
    for name in $names; do
      while IFS= read -r pattern; do
        case "$pattern" in
          "" | /* | '!'* | *\\* | *' '*) fail "filter $name: '$pattern' is not a path from the root" ;;
        esac
        [ -n "$(git ls-files -- ":(glob)$pattern" | head -n 1)" ] || fail "filter $name: no file matches '$pattern'"
      done < <(patterns "$name")
    done
    # A job that waits for a filter runs this script with that filter.
    jobs=$(yq '.jobs | to_entries | .[] | select(.value.needs == "changes") | .key' "$workflow")
    [ -n "$jobs" ] || fail "no job of $workflow needs \`changes\`"
    for job in $jobs; do
      condition=$(JOB=$job yq '.jobs[env(JOB)].if' "$workflow")
      filter=$(sed -n 's/.*needs\.changes\.outputs\.\([a-z0-9-]*\).*/\1/p' <<<"$condition")
      # The matrix of the services passes each one's name: the text of the step, not a variable of this
      # script.
      # shellcheck disable=SC2016
      if [ "$filter" = ts-services ]; then filter='"$SERVICE"'; fi
      steps=$(JOB=$job yq '.jobs[env(JOB)].steps[].run // ""' "$workflow")
      grep -q -x -F -e ".github/scripts/keep-paths.sh $filter" -e "pr/.github/scripts/keep-paths.sh $filter" \
        <<<"$steps" || fail "the job $job does not run keep-paths.sh $filter"
    done
    echo "keep-paths: the filters of $workflow match files, and the jobs keep to them"
    exit 0
    ;;
esac

filter=${1:?usage: keep-paths.sh <filter> | --check | --filters}
grep -q -x -F -- "$filter" <<<"$names" || fail "no filter '$filter' in $workflow"
[ "${CI:-}" = true ] || fail "this removes files from the checkout: it is for CI (set CI=true in a copy to try it)"
before=$(git ls-files | wc -l)
patterns "$filter" | sed 's#^#/#' | git sparse-checkout set --no-cone --stdin
echo "keep-paths: $(git ls-files -t | grep -c '^H') of $before files are in the filter '$filter' of $workflow."
echo "A file that this job does not find, though it is in the repository, is missing from that filter."
