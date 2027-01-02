#!/usr/bin/env bash
# Tests for check-migration-numbers.sh, with a stand-in for gh that gives recorded answers.
# Run it locally with: bash .github/scripts/test-check-migration-numbers.sh
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/answers"
# `gh api --paginate repos/<r>/pulls/<n>/files... --jq <filter>` filters files-<n>.json, as gh does;
# `gh pr list` gives prs.json. Anything else, or an answer that is not recorded, fails.
cat >"$work/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$ANSWERS/calls"
case "$1 $2" in
  "api --paginate") n=${3#*/pulls/}; jq -r "$5" "$ANSWERS/files-${n%%/*}.json" ;;
  "pr list") while [ "$1" != --jq ]; do shift; done; jq "$2" "$ANSWERS/prs.json" ;;
  *) exit 9 ;;
esac
GH
chmod +x "$work/bin/gh"

files() { # <pull request> <status>:<path>...
  local n=$1
  shift
  printf '%s\n' "$@" | jq -Rn '[inputs | split(":") | {status: .[0], filename: .[1]}]' >"$work/answers/files-$n.json"
}
open() { # <pull request> <number of files> <path>...: adds it to the open pull requests; from a fork with FORK=true
  local n=$1 changed=$2
  shift 2
  jq --argjson n "$n" --argjson changed "$changed" --argjson fork "${FORK:-false}" \
    '. + [{number: $n, changedFiles: $changed, isCrossRepository: $fork, files: [$ARGS.positional[] | {path: .}]}]' \
    "$work/answers/prs.json" --args "$@" >"$work/prs.new"
  mv "$work/prs.new" "$work/answers/prs.json"
}
start() { echo '[]' >"$work/answers/prs.json"; : >"$work/answers/calls"; }

failed=0
expect() { # <pass|fail> <description> <text in the output>
  local output got
  if output=$(PATH="$work/bin:$PATH" ANSWERS="$work/answers" GITHUB_REPOSITORY=o/r PR_NUMBER=7 \
    "$here/check-migration-numbers.sh" 2>&1); then got=pass; else got=fail; fi
  if [ "$got" = "$1" ] && grep -q -F -- "$3" <<<"$output"; then
    echo "ok   - $2"
  else
    failed=$((failed + 1))
    printf 'FAIL - %s (expected %s, got %s)\n%s\n' "$2" "$1" "$got" "$output"
  fi
}

m=packages/db/migrations
start
files 7 "added:$m/0035_mine.sql" "modified:README.md"
open 7 2 "$m/0035_mine.sql" README.md
open 8 1 "$m/0036_other.sql"
open 9 1 services/api/0035_not_a_migration.sql
expect pass "a number of its own" "No other open pull request uses the number"

FORK=true open 13 1 "$m/0035_fork.sql"
expect pass "the same number in a pull request from a fork" "No other open pull request uses the number"

open 10 2 README.md "$m/0035_theirs.sql"
expect fail "the number of another pull request" "0035_mine.sql has the number of 0035_theirs.sql in #10"

start
open 7 1 "$m/0035_mine.sql"
open 12 2 "$m/0035_mine.sql" "$m/0036_next.sql"
expect pass "the same file in a pull request stacked on this one" "No other open pull request uses the number"
open 11 101 README.md
files 11 "added:docs/a.md" "added:$m/0035_far.sql"
expect fail "one past the 100 files that the list gives" "0035_mine.sql has the number of 0035_far.sql in #11"
files 11 "added:docs/a.md" "removed:$m/0035_far.sql"
expect pass "a file that the other one removes" "No other open pull request"

files 7 "modified:$m/0034_old.sql" "removed:$m/0033_gone.sql" "added:$m/README.md"
start
expect pass "no migration added" "adds no migration"
if grep -q "pr list" "$work/answers/calls"; then
  echo "FAIL - the other pull requests were asked for without need"
  failed=$((failed + 1))
fi

files 7 "added:$m/0035_mine.sql"
echo 'not json' >"$work/answers/prs.json"
expect fail "an answer that cannot be read" ""

[ "$failed" -eq 0 ] && echo "all passed"
exit "$failed"
