#!/usr/bin/env bash
# Checks the rules every workflow follows (docs/ci-cd.md, "Conventions enforced by the workflows"),
# with no way to switch one off from inside a workflow:
#
# - no `pull_request_target` or `workflow_run`: those triggers run with write access and secrets
#   on events that a pull request from a fork can cause;
# - `permissions: {}` at the top of the file, so that each job asks only for what it needs, and
#   never `read-all` or `write-all`;
# - `persist-credentials: false` on every `actions/checkout`, so that no later step of the job can
#   read the token from the git configuration.
#
# zizmor checks the same things and more, but a comment can silence it. A pull request can also
# change this script and the workflow that runs it: these checks catch mistakes, the review of
# `.github/` stops malicious changes (CONTRIBUTING.md, "Pull requests from outside").
#
# Usage: check-workflows.sh [directory]   (default: .github/workflows of the repository)
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
dir=${1:-"$here/../workflows"}

shopt -s nullglob
files=("$dir"/*.yml "$dir"/*.yaml)
if [ "${#files[@]}" -eq 0 ]; then
  echo "check-workflows: no workflow in $dir" >&2
  exit 1
fi

status=0
fail() {
  echo "FAIL $1" >&2
  status=1
}

for file in "${files[@]}"; do
  name=${file#"$dir"/}

  # Comments are removed first, so that a comment may name a trigger it explains.
  hits=$(sed -e 's/^[[:space:]]*#.*$//' -e 's/[[:space:]]#.*$//' "$file" |
    grep -n -w -E 'pull_request_target|workflow_run' || true)
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    fail "$name:${hit%%:*}: pull_request_target and workflow_run are not allowed"
  done <<<"$hits"

  if ! grep -q -E '^permissions:[[:space:]]*\{\}[[:space:]]*$' "$file"; then
    fail "$name: the workflow must start with 'permissions: {}' at the top level"
  fi
  hits=$(sed -e 's/[[:space:]]#.*$//' "$file" |
    grep -n -E '^[[:space:]]*permissions:[[:space:]]*["'"'"']?(read|write)-all' || true)
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    fail "$name:${hit%%:*}: list the permissions a job needs, never read-all or write-all"
  done <<<"$hits"

  # A step ends at the next item of the same list, or at a line indented less than its keys.
  # A checkout whose `with:` comes before its `uses:` is reported too: write `uses:` first.
  # Only the files of the directory are read: there is no composite action or local reusable
  # workflow today; check them here when one is added.
  awk -v name="$name" -v q="'" '
    function indent(s) { match(s, /^ */); return RLENGTH }
    function close_step() {
      if (open && !persisted) {
        printf "FAIL %s:%d: actions/checkout without persist-credentials: false\n", name, line > "/dev/stderr"
        bad = 1
      }
      open = 0
    }
    {
      sub(/[ \t]+#.*$/, "")
      if ($0 ~ /^[ \t]*(#.*)?$/) next
      i = indent($0)
      if (open && (i < keys || (i == keys - 2 && $0 ~ /^ *- /))) close_step()
      if (open && $0 ~ /^ *persist-credentials: *false *$/) persisted = 1
      # Quoted or not, in any case: GitHub reads owner and repository names without case.
      if (tolower($0) ~ ("^ *(- +)?uses: *[\"" q "]?actions/checkout@")) {
        close_step()
        open = 1; persisted = 0; line = NR
        keys = ($0 ~ /^ *- /) ? indent($0) + 2 : i
      }
    }
    END { close_step(); exit bad }
  ' "$file" || status=1
done

if [ "$status" -eq 0 ]; then
  echo "check-workflows: ${#files[@]} workflows follow the rules"
fi
exit "$status"
