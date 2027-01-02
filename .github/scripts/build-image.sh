#!/bin/sh
# Builds the image of one service with Buildx, natively, and tests it, or pushes it, as images.yml
# does:
#
#   .github/scripts/build-image.sh <image> test <arch>
#       checks that Docker runs on <arch> (amd64 or arm64: no emulation), builds libredi/<image>:smoke
#       into Docker, runs the smoke test of the image (scripts/smoke-*.sh), checks that the image is
#       for <arch>, and reports its size. No attestation: Docker's classic image store cannot hold
#       one.
#   .github/scripts/build-image.sh <image> push <repository>
#       builds it again, from the cache of the tested build, with an SBOM and a provenance
#       attestation, pushes it to <repository> by digest only (no tag), and prints the digest. The
#       SBOM is written by the scanner that .github/build-tools/Dockerfile pins. Every file of the
#       image has the time of the commit at most, so that two builds of it can be compared.
#
# <image> is api, worker, translator, mcp, web, connectors, postgres or proxy. The builder must use
# the docker-container driver (docker/setup-buildx-action): it keeps the cache between the two
# calls, so the layers that are pushed are the ones the smoke test ran. Run from anywhere.
set -eu

usage() {
  echo "usage: build-image.sh <image> test amd64|arm64 | build-image.sh <image> push <repository>" >&2
  exit 2
}

image=${1:-}
mode=${2:-}
root=$(cd "$(dirname "$0")/../.." && pwd)

case "$image" in
  api | worker | translator | mcp | web)
    context=$root file=$root/services/$image/Dockerfile smoke="smoke-image.sh $image"
    ;;
  connectors) context=$root/services/connectors file=$context/Dockerfile smoke="smoke-image.sh connectors" ;;
  postgres) context=$root/infra/postgres file=$context/Dockerfile smoke=smoke-postgres-image.sh ;;
  proxy) context=$root/infra/caddy file=$context/Dockerfile smoke=smoke-proxy-image.sh ;;
  *) usage ;;
esac
[ $# -eq 3 ] || usage

case "$mode" in
  test)
    arch=$3
    case "$arch" in amd64 | arm64) ;; *) usage ;; esac
    server=$(docker version --format '{{.Server.Arch}}')
    if [ "$server" != "$arch" ]; then
      echo "Docker runs on $server, not on $arch: the image would be built under emulation." >&2
      exit 1
    fi
    tag="libredi/$image:smoke"
    docker buildx build --load --provenance=false --sbom=false --tag "$tag" --file "$file" "$context"
    # shellcheck disable=SC2086 # $smoke is the script and its argument
    LIBREDI_SMOKE_PREBUILT=1 "$root"/scripts/$smoke
    built=$(docker image inspect --format '{{.Architecture}}' "$tag")
    if [ "$built" != "$arch" ]; then
      echo "$tag is for $built, expected $arch." >&2
      exit 1
    fi
    size=$(docker image inspect --format '{{.Size}}' "$tag")
    echo "libredi/$image for linux/$built: $((size / 1024 / 1024)) MiB" |
      tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
    ;;
  push)
    repository=$3
    case "$repository" in
      *[!a-z0-9./_:-]* | "") echo "build-image: invalid repository '$repository'" >&2; exit 2 ;;
    esac
    scanner=$(sed -n 's/^FROM \(.*@sha256:[0-9a-f]\{64\}\) AS sbom$/\1/p' "$root/.github/build-tools/Dockerfile")
    [ -n "$scanner" ] || { echo "build-image: no SBOM scanner in .github/build-tools/Dockerfile" >&2; exit 1; }
    metadata=$(mktemp)
    trap 'rm -f "$metadata"' EXIT
    # The time of the commit, for the files the build wrote and the date of the image.
    SOURCE_DATE_EPOCH=$(git -C "$root" log -1 --format=%ct)
    export SOURCE_DATE_EPOCH
    # mode=max records the build arguments and every step; there is no secret in either.
    docker buildx build --provenance=mode=max --attest "type=sbom,generator=$scanner" \
      --output "type=image,name=$repository,push-by-digest=true,name-canonical=true,push=true,rewrite-timestamp=true" \
      --metadata-file "$metadata" --file "$file" "$context" >&2
    digest=$(jq -r '."containerimage.digest" // empty' "$metadata")
    case "$digest" in
      sha256:????????????????????????????????????????????????????????????????) echo "$digest" ;;
      *) echo "build-image: no digest in the metadata of the build" >&2; exit 1 ;;
    esac
    ;;
  *) usage ;;
esac
