#!/bin/sh
# Publishes the multi-architecture image of one service from the images of the two architectures
# that build-image.sh pushed by digest, under the tags of this Git ref (image-tags.sh), in two steps
# around the signature and the attestations of images.yml:
#
#   .github/scripts/publish-image.sh index <repository> <digests folder>
#       joins the two architectures into one index under the first tag only (sha-<commit>, or the
#       version), with the OCI labels of the image (title, description, source, licences), the
#       version and the commit as annotations of the index, which GitHub Container Registry shows.
#       The folder holds one file per architecture, named after it (amd64, arm64), with the digest
#       that build-image.sh printed. Writes to GITHUB_OUTPUT: digest=<the index>,
#       digest-<arch>=<the image of that architecture> and sbom-<arch>=<file>, the SPDX document
#       that BuildKit attached to it.
#   .github/scripts/publish-image.sh tags <repository> <digest of the index>
#       points the other tags (edge; X.Y, X and latest) to that index, once it is signed and
#       attested, and checks that each of them is that very index. A tag X.Y, X or latest that
#       already has a newer version keeps it: a run of an earlier release, started again, or a fix of
#       an older line, does not take users back.
#
# Needs docker (with Buildx) and jq. GitHub Container Registry does not always serve a manifest
# right after it was pushed (#463): every call to the registry is tried again, PUBLISH_TRIES times
# (6) with a growing wait (PUBLISH_RETRY_DELAY seconds, 3, then twice, three times...: 45 s in all),
# before the job fails. `imagetools create` with the same sources is idempotent. Tested by
# test-publish-image.sh.
set -eu

usage() {
  echo "usage: publish-image.sh index <repository> <digests folder>" >&2
  echo "       publish-image.sh tags <repository> <digest>" >&2
  exit 2
}

[ $# -eq 3 ] || usage
mode=$1
repository=$2
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
output=${GITHUB_OUTPUT:-/dev/null}
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
sboms=${RUNNER_TEMP:-$work}

case "$repository" in
  *[!a-z0-9./_:-]* | "") echo "publish-image: invalid repository '$repository'" >&2; exit 2 ;;
esac

is_digest() {
  case "$1" in
    sha256:*[!0-9a-f]*) return 1 ;;
    sha256:????????????????????????????????????????????????????????????????) return 0 ;;
    *) return 1 ;;
  esac
}

# Runs a command again until it passes, with a growing wait, or fails after the last try.
retry() {
  try=1
  until "$@"; do
    if [ "$try" -ge "${PUBLISH_TRIES:-6}" ]; then
      echo "publish-image: $* failed $try times" >&2
      return 1
    fi
    pause=$((try * ${PUBLISH_RETRY_DELAY:-3}))
    echo "publish-image: $* failed (try $try), again in $pause s" >&2
    sleep "$pause"
    try=$((try + 1))
  done
}

# A call to the registry, which may not hang longer than 2 minutes, retries and all within the job.
registry() { timeout 120 docker buildx imagetools "$@"; }
# Each read writes its whole output again, so that a failed try leaves nothing behind.
read_raw() { registry inspect "$1" --raw >"${2:-$work/manifest}"; }
read_image() { registry inspect "$1" --format '{{ json .Image }}' >"$work/image.json"; }
read_sbom() {
  registry inspect "$1" --format "{{ json (index .SBOM \"linux/$2\").SPDX }}" >"$3"
}
# The digest of the single linux/<arch> image of an index file.
platform_of() {
  jq -r --arg a "$2" '[.manifests[] | select(.platform.os == "linux"
    and .platform.architecture == $a)] | if length == 1 then .[0].digest else empty end' "$1"
}

# The digest of the manifest read last, as the registry serves it.
read_digest() {
  sum=$( (sha256sum "$work/manifest" 2>/dev/null || shasum -a 256 "$work/manifest") | cut -d ' ' -f 1)
  echo "sha256:$sum"
}
# The digest of what a reference points to.
digest_of() {
  retry read_raw "$1"
  read_digest
}
# Whether a reference points to a digest: false while the registry still serves the one before.
points_to() { read_raw "$1" && [ "$(read_digest)" = "$2" ]; }

tags=$("$here/image-tags.sh")
first=$(printf '%s\n' "$tags" | head -n 1)

# Whether a tag already points to a later release than the one published now (X.Y.Z), as the
# annotation of its index says. A tag that is still not found after every try does not exist yet, and
# holds nothing (the registry can answer so once for a tag that is there, #463); any other failure to
# read it stops the run, rather than move it blindly.
holds_newer() {
  case "$first" in *[!0-9.]*) return 1 ;; esac
  if ! retry read_raw "$repository:$1" 2>"$work/error"; then
    cat "$work/error" >&2
    # The last answer: the line of `retry` that counts the tries comes after it.
    if tail -n 2 "$work/error" | grep -qi 'not found'; then return 1; fi
    exit 1
  fi
  held=$(jq -r '.annotations["org.opencontainers.image.version"] // ""' "$work/manifest") || exit 1
  case "$held" in "" | *[!0-9.]*) return 1 ;; esac
  [ "$held" != "$first" ] && [ "$(printf '%s\n%s\n' "$held" "$first" | sort -V | tail -n 1)" = "$held" ]
}

case "$mode" in
  index)
    digests=$3
    # Both architectures, or nothing: a tag must not point at an image some machines cannot run.
    pushed() {
      digest=$(cat "$digests/$1" 2>/dev/null || true)
      is_digest "$digest" || { echo "publish-image: no digest for $1 in $digests" >&2; exit 1; }
      echo "$repository@$digest"
    }
    amd64=$(pushed amd64)
    arm64=$(pushed arm64)
    # The image of each architecture, in the index that build-image.sh pushed for it: the index
    # read back below must hold these very images before it is signed.
    retry read_raw "$amd64" "$work/pushed-amd64.json"
    retry read_raw "$arm64" "$work/pushed-arm64.json"

    # The labels of the image (one Dockerfile, the same on both architectures), as annotations.
    retry read_image "$amd64"
    jq -e 'if has("config") then . else ([.[]] | first) end | .config.Labels // {}' \
      "$work/image.json" > "$work/labels.json"
    set --
    for key in title description source licenses; do
      value=$(jq -r --arg k "org.opencontainers.image.$key" '.[$k] // empty' "$work/labels.json")
      [ -z "$value" ] || set -- "$@" --annotation "index:org.opencontainers.image.$key=$value"
    done
    set -- "$@" --annotation "index:org.opencontainers.image.version=$first"
    if [ -n "${GITHUB_SHA:-}" ]; then
      set -- "$@" --annotation "index:org.opencontainers.image.revision=$GITHUB_SHA"
    fi
    retry registry create "$@" --tag "$repository:$first" "$amd64" "$arm64"

    digest=$(digest_of "$repository:$first")
    echo "digest=$digest" >> "$output"
    for arch in amd64 arm64; do
      platform=$(platform_of "$work/manifest" "$arch")
      is_digest "$platform" || {
        echo "publish-image: no single linux/$arch image in $repository@$digest" >&2
        exit 1
      }
      if [ "$platform" != "$(platform_of "$work/pushed-$arch.json" "$arch")" ]; then
        echo "publish-image: $repository:$first does not hold the linux/$arch image just built" >&2
        exit 1
      fi
      echo "digest-$arch=$platform" >> "$output"
      # The SBOM that BuildKit attached to that architecture, for its SBOM attestation.
      sbom="$sboms/sbom-$arch.spdx.json"
      retry read_sbom "$repository@$digest" "$arch" "$sbom"
      jq -e '.spdxVersion' "$sbom" > /dev/null || {
        echo "publish-image: no SPDX document for linux/$arch in $repository@$digest" >&2
        exit 1
      }
      echo "sbom-$arch=$sbom" >> "$output"
    done
    echo "$repository:$first is $digest"
    ;;
  tags)
    digest=$3
    is_digest "$digest" || usage
    if ! retry points_to "$repository:$first" "$digest"; then
      echo "publish-image: $repository:$first is no longer $digest" >&2
      exit 1
    fi
    moved=""
    for tag in $tags; do
      if [ "$tag" != "$first" ] && holds_newer "$tag"; then
        echo "$repository:$tag stays on $held, which is newer than $first" | tee -a "$summary"
        continue
      fi
      moved="$moved $tag"
      [ "$tag" != "$first" ] || continue
      retry registry create --tag "$repository:$tag" "$repository@$digest"
      if ! retry points_to "$repository:$tag" "$digest"; then
        echo "publish-image: $repository:$tag does not point to $digest" >&2
        exit 1
      fi
    done
    {
      echo "### $repository"
      echo
      echo "Digest \`$digest\`, signed and attested, tags:"
      echo
      for tag in $moved; do echo "- \`$repository:$tag\`"; done
      echo
    } >> "$summary"
    echo "$repository@$digest:$moved"
    ;;
  *) usage ;;
esac
