#!/bin/sh
# Tests image-tags.sh: the tags of each kind of ref, and the refs it refuses.
#
#   .github/scripts/test-image-tags.sh
set -eu

script="$(cd "$(dirname "$0")" && pwd)/image-tags.sh"
sha=0123456789abcdef0123456789abcdef01234567
failures=0

expect() {
  ref=$1
  want=$2
  if out=$(GITHUB_REF=$ref GITHUB_SHA=$sha sh "$script" 2>/dev/null); then
    got=$(printf '%s' "$out" | tr '\n' ' ')
  else
    got="<fails>"
  fi
  if [ "$got" = "$want" ]; then
    echo "ok    $ref -> $want"
  else
    echo "FAIL  $ref -> '$got', expected '$want'" >&2
    failures=$((failures + 1))
  fi
}

expect refs/heads/main "sha-0123456 edge"
expect refs/tags/v1.0.0 "1.0.0 1.0 1 latest"
expect refs/tags/v2.13.4 "2.13.4 2.13 2 latest"
expect refs/tags/v0.4.1 "0.4.1 0.4 latest"
expect refs/tags/v1.0.0-rc.1 "1.0.0-rc.1"
expect refs/tags/v1.0.0-alpha "1.0.0-alpha"
expect refs/tags/v1.0.0-0.3.7 "1.0.0-0.3.7"
expect refs/tags/v1.0.0-x-y.1 "1.0.0-x-y.1"
expect refs/tags/v0.1.0-rc.1 "0.1.0-rc.1"

expect refs/heads/feature "<fails>"
expect refs/pull/12/merge "<fails>"
expect refs/tags/1.0.0 "<fails>"
expect refs/tags/v1.0 "<fails>"
expect refs/tags/v01.0.0 "<fails>"
expect refs/tags/v1.0.0+build.5 "<fails>"
expect refs/tags/v1.0.0-rc.01 "<fails>"
expect refs/tags/v1.0.0- "<fails>"
expect "refs/tags/v1.0.0-rc 1" "<fails>"
# shellcheck disable=SC2016 # the command substitution must reach the script unexpanded
expect 'refs/tags/v1.0.0-$(id)' "<fails>"
expect "refs/tags/v1.0.0
latest" "<fails>"

for bad in not-a-commit "$sha
$sha" 0123456; do
  if GITHUB_REF=refs/heads/main GITHUB_SHA=$bad sh "$script" >/dev/null 2>&1; then
    echo "FAIL  the GITHUB_SHA '$bad' is accepted" >&2
    failures=$((failures + 1))
  else
    echo "ok    a GITHUB_SHA that is not a commit is refused"
  fi
done

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed" >&2
  exit 1
fi
echo "image-tags.sh: all cases pass"
