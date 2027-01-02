#!/usr/bin/env bash
# Tests for bundle.sh, which writes the files of a release: what they hold, that they are the same for
# the same commit, and the versions and folders it refuses. Signs and publishes nothing.
# Run it locally with: bash .github/scripts/test-bundle.sh
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failed=0
check() { # <description> <command...>
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then echo "ok   - $what"; else failed=$((failed + 1)) && echo "FAIL - $what"; fi
}
refuses() { ! GITHUB_OUTPUT=/dev/null "$here/bundle.sh" "$@"; }

GITHUB_OUTPUT="$work/output" "$here/bundle.sh" v9.9.9-rc.1 "$work/one" >/dev/null
GITHUB_OUTPUT=/dev/null "$here/bundle.sh" v9.9.9-rc.1 "$work/two" >/dev/null
check "the three files, and no other" test "$(cd "$work/one" && echo *)" = "SHA256SUMS install.sh libredi-9.9.9-rc.1.tar.gz"
check "the same files for the same commit" diff -r "$work/one" "$work/two"
check "the version, for the name of the artifact" grep -qx version=9.9.9-rc.1 "$work/output"
check "checksums that hold" sh -c "cd '$work/one' && sha256sum --check --strict SHA256SUMS"
check "the install script of the commit" sh -c "git -C '$root' show HEAD:scripts/install.sh | cmp - '$work/one/install.sh'"
# install.sh unpacks it with --strip-components=1, then runs these.
mkdir "$work/files"
tar -xzf "$work/one/libredi-9.9.9-rc.1.tar.gz" -C "$work/files" --strip-components=1
for file in compose.yaml compose.images.yaml .env.example LICENSE scripts/init-env.sh scripts/check-upgrade.sh \
  scripts/backup.sh scripts/restore.sh scripts/verify-backup.sh infra/caddy/Caddyfile; do
  check "the archive has $file" test -s "$work/files/$file"
done
check "the archive is the commit, and nothing of the checkout" \
  test "$(cd "$work/files" && find . -type f -o -type l | wc -l)" -eq "$(git -C "$root" ls-tree -r --name-only HEAD | wc -l)"
check "a version that no tag could have is refused" refuses 9.9.9 "$work/three"
check "a version with something else in it is refused" refuses 'v9.9.9;id' "$work/three"
check "a folder that is not empty is refused" refuses v9.9.9 "$work/one"

[ "$failed" -eq 0 ] && echo "all passed"
exit "$failed"
