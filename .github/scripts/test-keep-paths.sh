#!/usr/bin/env bash
# Tests for keep-paths.sh, in a throwaway repository with a small ci.yml.
# Run it locally with: bash .github/scripts/test-keep-paths.sh   (needs yq)
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

passed=0
failed=0
indent() { sed 's/^/       /'; }

# expect <pass|fail> <description> <expected text in the output, or ""> <command...>
expect() {
  local want=$1 what=$2 text=$3 output got
  shift 3
  if output=$("$@" 2>&1); then got=pass; else got=fail; fi
  if [ "$got" = "$want" ] && { [ -z "$text" ] || grep -q -F -- "$text" <<<"$output"; }; then
    passed=$((passed + 1))
    echo "ok   - $what"
  else
    failed=$((failed + 1))
    echo "FAIL - $what (expected $want, got $got)"
    indent <<<"$output"
  fi
}

# new_repo: a repository of its own in $repo, whose ci.yml has two filters and one job for each.
new_repo() {
  repo=$(mktemp -d "$work/repo.XXXXXX")
  mkdir -p "$repo/.github/scripts" "$repo/.github/workflows" "$repo/docs/deep" "$repo/src/api" "$repo/src/web"
  cp "$here/keep-paths.sh" "$repo/.github/scripts/"
  touch "$repo/README.md" "$repo/docs/README.md" "$repo/docs/deep/page.md" "$repo/src/api/.hidden" \
    "$repo/src/api/main.ts" "$repo/src/web/main.ts"
  cat >"$repo/.github/workflows/ci.yml" <<'YAML'
jobs:
  changes:
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
      - id: filter
        with:
          filters: |
            shared: &shared
              - '.github/**'
              - 'README.md'
            api:
              - *shared
              - 'src/api/**'
            web:
              - *shared
              - 'src/web/**'
  api:
    needs: changes
    if: needs.changes.outputs.api == 'true'
    steps:
      - run: .github/scripts/keep-paths.sh api
  services:
    needs: changes
    if: needs.changes.outputs.ts-services != '[]'
    steps:
      - run: .github/scripts/keep-paths.sh "$SERVICE"
YAML
  git -C "$repo" init --quiet
  git -C "$repo" add .
  git -C "$repo" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m test
}
keep() { env CI=true "$repo/.github/scripts/keep-paths.sh" "$@"; }
files() { (cd "$repo" && find . -type f -not -path './.git/*' | sort | tr '\n' ' '); }

new_repo
expect pass "the filters and the jobs agree" "the jobs keep to them" keep --check
expect pass "the names of the filters" "web" keep --filters
expect fail "an unknown filter" "no filter 'apis'" keep apis
expect fail "no filter" "usage" keep
expect fail "on a developer's checkout" "it is for CI" env CI= "$repo/.github/scripts/keep-paths.sh" api
expect pass "nothing was removed until then" "docs/deep/page.md" files
expect pass "a filter keeps its files" "in the filter 'api'" keep api
# The README.md of docs/ is not the one of the root, and hidden files count.
expect pass "its files, those of the filter it includes, and no other" \
  "./.github/scripts/keep-paths.sh ./.github/workflows/ci.yml ./README.md ./src/api/.hidden ./src/api/main.ts " files
[ "$(files | wc -w)" -eq 5 ] || { echo "FAIL - more files are left: $(files)"; failed=$((failed + 1)); }

new_repo
git -C "$repo" mv README.md HELLO.md
expect fail "a pattern that matches no file" "no file matches 'README.md'" keep --check

new_repo
sed -i -e "/- 'src\/web\/\*\*'/d" -e '/web:/,/shared$/s/- \*shared/[]/' "$repo/.github/workflows/ci.yml"
expect fail "an empty filter" "the filter web is empty" keep --check

new_repo
sed -i "s#'src/web/\*\*'#'!src/web/**'#" "$repo/.github/workflows/ci.yml"
expect fail "a negation" "is not a path from the root" keep --check

new_repo
sed -i 's#keep-paths.sh api$#keep-paths.sh web#' "$repo/.github/workflows/ci.yml"
expect fail "a job that keeps the files of another filter" "the job api does not run keep-paths.sh api" keep --check

new_repo
# shellcheck disable=SC2016 # the text of the step
sed -i 's#keep-paths.sh "$SERVICE"#other.sh#' "$repo/.github/workflows/ci.yml"
expect fail "a job that waits for a filter and keeps every file" "the job services does not run" keep --check

new_repo
sed -i -e 's#needs: changes#needs: [changes]#' -e 's#keep-paths.sh api$#other.sh#' "$repo/.github/workflows/ci.yml"
expect fail "the same, with a list of needs" "the job api does not run" keep --check

new_repo
sed -i "s#outputs.api == 'true'#outputs.api == 'true' || needs.changes.outputs.web == 'true'#" \
  "$repo/.github/workflows/ci.yml"
expect fail "a job that waits for two filters" "must name one filter" keep --check

echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
