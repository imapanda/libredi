#!/bin/sh
# Joins the images of the two architectures of one service, pushed by digest by
# build-image.sh, into one multi-architecture image under the tags of this Git ref
# (image-tags.sh), and gets what the next steps of images.yml sign and attest:
#
#   .github/scripts/publish-image.sh <repository> <digests folder>
#
# The folder holds one file per architecture, named after it (amd64, arm64), with the digest that
# build-image.sh printed. The index carries the OCI labels of the image (title, description, source,
# licences) as annotations, which GitHub Container Registry shows, plus the version and the commit.
# Writes to GITHUB_OUTPUT (when set): digest=<digest of the index>, and sbom-<arch>=<file> for the
# SPDX document that BuildKit made for each architecture. Needs docker (with Buildx) and jq.
set -eu

repository=${1:?usage: publish-image.sh <repository> <digests folder>}
digests=${2:?usage: publish-image.sh <repository> <digests folder>}
here=$(cd "$(dirname "$0")" && pwd)
work=${RUNNER_TEMP:-${TMPDIR:-/tmp}}
output=${GITHUB_OUTPUT:-/dev/null}
summary=${GITHUB_STEP_SUMMARY:-/dev/null}

case "$repository" in
  *[!a-z0-9./_:-]* | "") echo "publish-image: invalid repository '$repository'" >&2; exit 2 ;;
esac

# Both architectures, or nothing: a tag must not point at an image that some machines cannot run.
pushed() {
  digest=$(cat "$digests/$1" 2>/dev/null || true)
  case "$digest" in
    sha256:????????????????????????????????????????????????????????????????) ;;
    *) echo "publish-image: no digest for $1 in $digests" >&2; exit 1 ;;
  esac
  echo "$repository@$digest"
}
amd64=$(pushed amd64)
arm64=$(pushed arm64)

tags=$("$here/image-tags.sh")
version=$(printf '%s\n' "$tags" | head -n 1)

# The labels of the image (the same on both architectures: one Dockerfile), as annotations.
labels=$(docker buildx imagetools inspect "$amd64" --format '{{ json .Image }}' |
  jq -c 'if has("config") then . else ([.[]] | first) end | .config.Labels // {}')
set --
for key in title description source licenses; do
  value=$(printf '%s' "$labels" | jq -r --arg k "org.opencontainers.image.$key" '.[$k] // empty')
  [ -z "$value" ] || set -- "$@" --annotation "index:org.opencontainers.image.$key=$value"
done
set -- "$@" --annotation "index:org.opencontainers.image.version=$version"
[ -z "${GITHUB_SHA:-}" ] || set -- "$@" --annotation "index:org.opencontainers.image.revision=$GITHUB_SHA"
for tag in $tags; do
  set -- "$@" --tag "$repository:$tag"
done

docker buildx imagetools create "$@" "$amd64" "$arm64"

digest=$(docker buildx imagetools inspect "$repository:$version" --format '{{ json .Manifest }}' |
  jq -r '.digest')
case "$digest" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) echo "publish-image: cannot read the digest of $repository:$version" >&2; exit 1 ;;
esac
echo "digest=$digest" >> "$output"

# The SBOM of each architecture, which BuildKit attached to the image, for the SBOM attestations.
for arch in amd64 arm64; do
  sbom="$work/sbom-$arch.spdx.json"
  docker buildx imagetools inspect "$repository@$digest" \
    --format "{{ json (index .SBOM \"linux/$arch\").SPDX }}" > "$sbom"
  if ! jq -e '.spdxVersion' "$sbom" >/dev/null; then
    echo "publish-image: no SPDX document for linux/$arch in $repository@$digest" >&2
    exit 1
  fi
  echo "sbom-$arch=$sbom" >> "$output"
done

{
  echo "### $repository"
  echo
  echo "Digest \`$digest\`, tags:"
  echo
  for tag in $tags; do echo "- \`$repository:$tag\`"; done
  echo
} >> "$summary"
echo "$repository@$digest: $(printf '%s' "$tags" | tr '\n' ' ')"
