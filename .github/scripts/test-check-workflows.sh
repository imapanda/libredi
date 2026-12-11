#!/usr/bin/env bash
# Tests for check-workflows.sh: writes workflows of every shape the checker must accept or reject
# into throwaway directories, runs the checker on each, then on the repository's own workflows.
# Run it locally with: bash .github/scripts/test-check-workflows.sh
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
checker="$here/check-workflows.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

passed=0
failed=0

indent() { sed 's/^/       /'; }

# expect <pass|fail> <description> <expected text in the output, or ""> ; workflow on stdin
expect() {
  local want=$1 what=$2 text=$3 case_dir output got
  case_dir=$(mktemp -d "$work/case.XXXXXX")
  cat >"$case_dir/workflow.yml"
  if output=$(bash "$checker" "$case_dir" 2>&1); then got=pass; else got=fail; fi
  if [ "$got" = "$want" ] && { [ -z "$text" ] || grep -q -F -- "$text" <<<"$output"; }; then
    passed=$((passed + 1))
    echo "ok   - $what"
  else
    failed=$((failed + 1))
    echo "FAIL - $what (expected $want, got $got)"
    indent <<<"$output"
  fi
}

expect pass "a workflow that follows the rules" "" <<'EOF'
name: Good
on:
  pull_request:
  push:
    branches: [main]
permissions: {}
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
        with:
          persist-credentials: false
      - name: Second checkout, keys after the name
        uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
        with:
          path: other
          persist-credentials: false # comments are fine
      - run: echo done
EOF

# Any mention outside a comment counts: an expression such as github.event.workflow_run only means
# something with the trigger, and a false alarm costs a rewording.
expect fail "a forbidden trigger named outside a comment" "workflow.yml:6: pull_request_target" <<'EOF'
on: push
permissions: {}
jobs:
  test:
    runs-on: ubuntu-latest
    steps: [{ run: echo pull_request_target }]
EOF

expect pass "a comment may name a forbidden trigger" "" <<'EOF'
# Never pull_request_target or workflow_run here.
on:
  push: # not workflow_run
permissions: {}
jobs: {}
EOF

expect fail "pull_request_target as a key" "pull_request_target and workflow_run are not allowed" <<'EOF'
on:
  pull_request_target:
    types: [opened]
permissions: {}
jobs: {}
EOF

expect fail "workflow_run as a key" "workflow.yml:2: pull_request_target and workflow_run" <<'EOF'
on:
  workflow_run:
    workflows: [CI]
permissions: {}
jobs: {}
EOF

expect fail "pull_request_target in an inline list" "not allowed" <<'EOF'
on: [push, pull_request_target]
permissions: {}
jobs: {}
EOF

expect fail "pull_request_target as the only event" "not allowed" <<'EOF'
on: pull_request_target
permissions: {}
jobs: {}
EOF

expect fail "no top-level permissions" "must start with 'permissions: {}'" <<'EOF'
on: push
jobs: {}
EOF

expect fail "broad top-level permissions" "must start with 'permissions: {}'" <<'EOF'
on: push
permissions: read-all
jobs: {}
EOF

expect fail "permissions: {} only inside a job" "must start with 'permissions: {}'" <<'EOF'
on: push
jobs:
  test:
    permissions: {}
    runs-on: ubuntu-latest
    steps: []
EOF

expect fail "a checkout without persist-credentials" "workflow.yml:8: actions/checkout without" <<'EOF'
on: push
permissions: {}
jobs:
  test:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
      - run: echo persist-credentials: false
EOF

expect fail "a checkout that persists the credentials" "actions/checkout without" <<'EOF'
on: push
permissions: {}
jobs:
  test:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
        with:
          persist-credentials: true
EOF

expect fail "the second of two checkouts persists the credentials" ":12: actions/checkout" <<'EOF'
on: push
permissions: {}
jobs:
  test:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
        with:
          persist-credentials: false
      - name: Other
        uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
  other:
    runs-on: ubuntu-latest
    steps:
      - run: "true"
        with:
          persist-credentials: false
EOF

expect fail "a quoted checkout in another case" "workflow.yml:7: actions/checkout without" <<'EOF'
on: push
permissions: {}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: "Actions/Checkout@0000000000000000000000000000000000000000"
      - uses: 'actions/checkout@0000000000000000000000000000000000000000'
        with:
          persist-credentials: false
EOF

expect fail "write-all on a job" "workflow.yml:5: list the permissions a job needs" <<'EOF'
on: push
permissions: {}
jobs:
  test:
    permissions: write-all
    runs-on: ubuntu-latest
    steps: []
EOF

expect fail "a checkout that is the last step of the file" "actions/checkout without" <<'EOF'
on: push
permissions: {}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # v1.0.0
EOF

empty=$(mktemp -d "$work/empty.XXXXXX")
if bash "$checker" "$empty" >/dev/null 2>&1; then
  failed=$((failed + 1))
  echo "FAIL - a directory without workflows must fail"
else
  passed=$((passed + 1))
  echo "ok   - a directory without workflows fails"
fi

if output=$(bash "$checker" 2>&1); then
  passed=$((passed + 1))
  echo "ok   - the repository's workflows follow the rules"
else
  failed=$((failed + 1))
  echo "FAIL - the repository's workflows break the rules"
  indent <<<"$output"
fi

echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
