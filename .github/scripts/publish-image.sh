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
#       attested, and checks that each of them is that very index.
#
# Needs docker (with Buildx) and jq.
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

# The digest of what a reference points to, computed from the manifest the registry serves.
digest_of() {
  docker buildx imagetools inspect "$1" --raw > "$work/manifest"
  sum=$( (sha256sum "$work/manifest" 2>/dev/null || shasum -a 256 "$work/manifest") | cut -d ' ' -f 1)
  echo "sha256:$sum"
}

tags=$("$here/image-tags.sh")
first=$(printf '%s\n' "$tags" | head -n 1)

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

    # The labels of the image (one Dockerfile, the same on both architectures), as annotations.
    docker buildx imagetools inspect "$amd64" --format '{{ json .Image }}' > "$work/image.json"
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
    docker buildx imagetools create "$@" --tag "$repository:$first" "$amd64" "$arm64"

    digest=$(digest_of "$repository:$first")
    echo "digest=$digest" >> "$output"
    for arch in amd64 arm64; do
      platform=$(jq -r --arg a "$arch" '[.manifests[] | select(.platform.os == "linux"
        and .platform.architecture == $a)] | if length == 1 then .[0].digest else empty end' \
        "$work/manifest")
      is_digest "$platform" || {
        echo "publish-image: no single linux/$arch image in $repository@$digest" >&2
        exit 1
      }
      echo "digest-$arch=$platform" >> "$output"
      # The SBOM that BuildKit attached to that architecture, for its SBOM attestation.
      sbom="$sboms/sbom-$arch.spdx.json"
      docker buildx imagetools inspect "$repository@$digest" \
        --format "{{ json (index .SBOM \"linux/$arch\").SPDX }}" > "$sbom"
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
    if [ "$(digest_of "$repository:$first")" != "$digest" ]; then
      echo "publish-image: $repository:$first is no longer $digest" >&2
      exit 1
    fi
    for tag in $tags; do
      [ "$tag" != "$first" ] || continue
      docker buildx imagetools create --tag "$repository:$tag" "$repository@$digest"
      if [ "$(digest_of "$repository:$tag")" != "$digest" ]; then
        echo "publish-image: $repository:$tag does not point to $digest" >&2
        exit 1
      fi
    done
    {
      echo "### $repository"
      echo
      echo "Digest \`$digest\`, signed and attested, tags:"
      echo
      for tag in $tags; do echo "- \`$repository:$tag\`"; done
      echo
    } >> "$summary"
    echo "$repository@$digest: $(printf '%s' "$tags" | tr '\n' ' ')"
    ;;
  *) usage ;;
esac
