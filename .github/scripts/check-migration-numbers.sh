#!/usr/bin/env bash
# Refuses a migration number that another open pull request already uses (#809):
#
#   PR_NUMBER=<n> GH_TOKEN=<token> .github/scripts/check-migration-numbers.sh
#
# The runner of packages/db refuses two files with one number, but sees the files of one branch only:
# two pull requests that take the same number both pass, and the second breaks once the first is
# merged. Run by the job `changes` of ci.yml, as it needs the network and the token of the run. A pull
# request that adds no migration asks for its own files only. Drafts count: migrations wait as drafts
# for their turn. Of two that collide, both fail: renumber the one that merges last. The same file in
# both is not a collision: one of the two is stacked on the other. Only the pull requests from branches
# of this repository are compared with: one from a fork is refused when it takes a number of theirs, and
# cannot hold up the others by taking all of them.
set -euo pipefail

repository=${GITHUB_REPOSITORY:?}
number=${PR_NUMBER:?}
# Only names of this shape are read, so nothing else of another pull request reaches the log.
migration='^packages/db/migrations/[0-9]{4}_[a-z0-9_]+\\.sql$'

# files <pull request>: its migration files that are not removed, one per line.
files() {
  gh api --paginate "repos/$repository/pulls/$1/files?per_page=100" \
    --jq ".[] | select(.status != \"removed\") | .filename | select(test(\"$migration\"))"
}

mine=$(gh api --paginate "repos/$repository/pulls/$number/files?per_page=100" \
  --jq ".[] | select(.status == \"added\" or .status == \"renamed\") | .filename | select(test(\"$migration\"))")
if [ -z "$mine" ]; then
  echo "This pull request adds no migration."
  exit 0
fi

# One call for every open pull request. It gives 100 files of each: those with more are asked for.
others=$(gh pr list --repo "$repository" --state open --limit 500 --json number,changedFiles,files,isCrossRepository \
  --jq '[.[] | select(.isCrossRepository | not)]')
# Read first: a failure inside the loop's input would go unseen, and the check would pass.
list=$(jq -r '.[] | "\(.number) \(.changedFiles)"' <<<"$others")
status=0
while read -r other changed; do
  [ -n "$other" ] && [ "$other" != "$number" ] || continue
  if [ "$changed" -gt 100 ]; then
    theirs=$(files "$other")
  else
    theirs=$(jq -r --argjson other "$other" --arg migration "${migration//\\\\/\\}" \
      '.[] | select(.number == $other) | .files[].path | select(test($migration))' <<<"$others")
  fi
  while read -r file; do
    for own in $mine; do
      [ "$file" != "$own" ] && [ "${file%%_*}" = "${own%%_*}" ] || continue
      echo "::error::${own##*/} has the number of ${file##*/} in #$other: one of the two takes the next free number"
      status=1
    done
  done <<<"$theirs"
done <<<"$list"

[ "$status" -ne 0 ] || echo "No other open pull request uses the number of a migration added here."
exit "$status"
