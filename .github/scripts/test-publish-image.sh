#!/bin/sh
# Tests publish-image.sh with a stand-in for docker: that a registry which does not serve a manifest
# right after it was pushed, or still serves the one before, is waited for (#463), and that the
# script fails once the tries are spent.
#
#   .github/scripts/test-publish-image.sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
script="$here/publish-image.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

# The index the stand-in serves, and the one it served before (a stale tag).
hex() { printf '%064d' "$1"; }
cat >"$work/index.json" <<EOF
{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[
{"digest":"sha256:$(hex 1)","platform":{"os":"linux","architecture":"amd64"}},
{"digest":"sha256:$(hex 2)","platform":{"os":"linux","architecture":"arm64"}},
{"digest":"sha256:$(hex 3)","platform":{"os":"unknown","architecture":"unknown"}}]}
EOF
printf '{"schemaVersion":2,"manifests":[]}\n' >"$work/stale.json"
# What build-image.sh would have pushed for amd64, if it were another image than the index holds.
sed "s/$(hex 1)/$(hex 9)/" "$work/index.json" >"$work/other.json"
index_digest="sha256:$(sha256sum "$work/index.json" | cut -d ' ' -f 1)"

# STUB_FAIL_READS: how many reads of a manifest fail first; STUB_STALE_READS: how many serve the
# stale one next; STUB_FAIL_CREATES: how many `imagetools create` fail first; STUB_OTHER_BUILT: the
# index pushed for amd64 holds another image; STUB_LATEST: the version that the tags 1.2, 1 and latest
# hold, "missing" for none, "broken" and "garbage" for answers that cannot be used; STUB_LATEST_LATE: how
# many reads of them say first that they are not found. The counters reach the stand-in as variables of the
# command, then live in files of $STUB.
mkdir "$work/bin"
cat >"$work/bin/docker" <<'EOF'
#!/bin/sh
echo "$*" >>"$STUB/calls"
take() { # take <counter>: true while the counter, read from its file or its variable, is above 0
  n=$(cat "$STUB/$1" 2>/dev/null || eval "echo \${$1:-0}")
  [ "$n" -gt 0 ] || return 1
  echo $((n - 1)) >"$STUB/$1"
}
case "$*" in
  "buildx imagetools create"*)
    if take STUB_FAIL_CREATES; then echo "ERROR: failed to push" >&2; exit 1; fi ;;
  *" --raw")
    case "$*" in
      *:1.2" --raw" | *:1" --raw" | *:latest" --raw")
        # Once moved, a tag serves the index it was moved to.
        if ! grep -q "create --tag ${4% --raw}" "$STUB/calls" && [ -n "${STUB_LATEST:-}" ]; then
          if take STUB_LATEST_LATE; then echo "ERROR: $4: not found" >&2; exit 1; fi
          if [ "$STUB_LATEST" = garbage ]; then echo "<html>"; exit 0; fi
          if [ "$STUB_LATEST" = missing ]; then echo "ERROR: $4: not found" >&2; exit 1; fi
          if [ "$STUB_LATEST" = broken ]; then echo "ERROR: 503" >&2; exit 1; fi
          printf '{"annotations":{"org.opencontainers.image.version":"%s"}}' "$STUB_LATEST"; exit 0
        fi ;;
    esac
    if take STUB_FAIL_READS; then echo "ERROR: httpReadSeeker: failed open: not found" >&2; exit 1; fi
    if take STUB_STALE_READS; then cat "$STUB/stale.json"; exit 0; fi
    case "$*" in
      *0000000000000000000000000000000000000000000000000000000000000004*)
        if [ -n "${STUB_OTHER_BUILT:-}" ]; then cat "$STUB/other.json"; exit 0; fi ;;
    esac
    cat "$STUB/index.json" ;;
  *"json .Image"*) echo '{"config":{"Labels":{"org.opencontainers.image.title":"libredi-api"}}}' ;;
  *".SBOM"*) echo '{"spdxVersion":"SPDX-2.3"}' ;;
esac
EOF
chmod +x "$work/bin/docker"
printf '%s\n' "sha256:$(hex 4)" >"$work/amd64"
printf '%s\n' "sha256:$(hex 5)" >"$work/arm64"

run() { # run <expected status> <description> <publish-image.sh arguments...>
  want=$1 what=$2
  shift 2
  rm -f "$work/calls" "$work/STUB_"* "$work/out"
  status=0
  PATH="$work/bin:$PATH" STUB="$work" GITHUB_OUTPUT="$work/out" GITHUB_STEP_SUMMARY=/dev/null \
    RUNNER_TEMP="$work" GITHUB_REF="${REF:-refs/heads/main}" \
    GITHUB_SHA=0123456789abcdef0123456789abcdef01234567 PUBLISH_RETRY_DELAY=0 \
    sh "$script" "$@" >"$work/stdout" 2>"$work/stderr" || status=$?
  if [ "$status" = "$want" ]; then
    echo "ok    $what"
  else
    echo "FAIL  $what: exit $status, expected $want" >&2
    sed 's/^/      /' "$work/stderr" >&2
    failures=$((failures + 1))
  fi
}
expect_in() { # expect_in <file> <text> <description>
  if grep -qF -e "$2" "$1"; then
    echo "ok    $3"
  else
    echo "FAIL  $3: '$2' not in $(basename "$1")" >&2
    failures=$((failures + 1))
  fi
}

repo=ghcr.io/imapanda/libredi-api

STUB_FAIL_READS=2 run 0 "index: two reads that fail are tried again" index "$repo" "$work"
expect_in "$work/out" "digest=$index_digest" "index: the digest of the index is read back"
expect_in "$work/out" "digest-arm64=sha256:$(hex 2)" "index: the image of each architecture"
expect_in "$work/stderr" "failed (try 2), again in" "index: each try is said"

STUB_FAIL_CREATES=1 run 0 "index: a create that fails is tried again" index "$repo" "$work"

STUB_FAIL_READS=9 PUBLISH_TRIES=3 run 1 "index: fails once the tries are spent" index "$repo" "$work"
expect_in "$work/stderr" "failed 3 times" "index: says how many tries failed"

STUB_OTHER_BUILT=1 run 1 "index: refuses an index without the image just built" index "$repo" "$work"
expect_in "$work/stderr" "does not hold the linux/amd64 image just built" \
  "index: says which architecture differs"

STUB_STALE_READS=2 run 0 "tags: a tag still served as before is waited for" tags "$repo" "$index_digest"
expect_in "$work/calls" "buildx imagetools create --tag $repo:edge $repo@$index_digest" \
  "tags: edge points to the index"

STUB_FAIL_CREATES=1 run 0 "tags: a create that fails is tried again" tags "$repo" "$index_digest"

STUB_STALE_READS=9 PUBLISH_TRIES=2 run 1 "tags: fails when the tag never points to the index" \
  tags "$repo" "$index_digest"
expect_in "$work/stderr" "is no longer $index_digest" "tags: says which tag is wrong"

not_in() { # not_in <file> <text> <description>
  if grep -qF -e "$2" "$1"; then
    echo "FAIL  $3: '$2' is in $(basename "$1")" >&2
    failures=$((failures + 1))
  else
    echo "ok    $3"
  fi
}
release() { # release <what the moving tags hold> <expected status> <description>: publishes v1.2.10
  STUB_LATEST=$1 REF=refs/tags/v1.2.10 PUBLISH_TRIES=2 run "$2" "$3" tags "$repo" "$index_digest"
}
release 1.2.9 0 "tags: a release moves the tags of the one before"
for tag in 1.2 1 latest; do expect_in "$work/calls" "create --tag $repo:$tag $repo@" "tags: $tag moves"; done
release missing 0 "tags: the first release makes them"
expect_in "$work/calls" "create --tag $repo:latest $repo@" "tags: latest is made"
release 1.2.10 0 "tags: the same release again"
expect_in "$work/calls" "create --tag $repo:latest $repo@" "tags: latest is written again"
release 1.2.11 0 "tags: an earlier release started again"
not_in "$work/calls" "imagetools create" "tags: no tag goes back"
expect_in "$work/stdout" "$repo:latest stays on 1.2.11, which is newer than 1.2.10" "tags: says why"
STUB_LATEST_LATE=1 release 1.2.11 0 "tags: a tag that the registry does not find at first"
not_in "$work/calls" "imagetools create" "tags: it is asked again, and does not go back"
release garbage 1 "tags: fails on an answer that is not a manifest"
not_in "$work/calls" "imagetools create" "tags: nothing is moved then"
release broken 1 "tags: fails when the version of a tag cannot be read"
not_in "$work/calls" "imagetools create" "tags: nothing is moved blindly"

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed" >&2
  exit 1
fi
echo "publish-image.sh: all cases pass"
