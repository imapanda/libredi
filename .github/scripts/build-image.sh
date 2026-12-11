#!/bin/sh
# Builds the image of one service with Buildx, for the platform of this machine, as images.yml does:
#
#   .github/scripts/build-image.sh <image> load
#       builds libredi/<image>:smoke into Docker, for the smoke tests. No attestation: Docker's
#       classic image store cannot hold one.
#   .github/scripts/build-image.sh <image> push <repository>
#       builds it again, from the cache of the first build, with an SBOM and a provenance
#       attestation, pushes it to <repository> by digest only (no tag), and prints the digest.
#
# <image> is api, worker, translator, mcp, web, connectors, postgres or proxy. The builder must use
# the docker-container driver (docker/setup-buildx-action): it keeps the cache between the two
# calls, so the layers that are pushed are the ones the smoke test ran. Run from anywhere.
set -eu

usage() {
  echo "usage: build-image.sh <image> load | build-image.sh <image> push <repository>" >&2
  exit 2
}

image=${1:-}
mode=${2:-}
root=$(cd "$(dirname "$0")/../.." && pwd)

case "$image" in
  api | worker | translator | mcp | web)
    context=$root file=$root/services/$image/Dockerfile
    ;;
  connectors) context=$root/services/connectors file=$context/Dockerfile ;;
  postgres) context=$root/infra/postgres file=$context/Dockerfile ;;
  proxy) context=$root/infra/caddy file=$context/Dockerfile ;;
  *) usage ;;
esac

case "$mode" in
  load)
    [ $# -eq 2 ] || usage
    docker buildx build --load --provenance=false --sbom=false \
      --tag "libredi/$image:smoke" --file "$file" "$context"
    ;;
  push)
    [ $# -eq 3 ] || usage
    repository=$3
    case "$repository" in
      *[!a-z0-9./_:-]* | "") echo "build-image: invalid repository '$repository'" >&2; exit 2 ;;
    esac
    metadata=$(mktemp)
    trap 'rm -f "$metadata"' EXIT
    # mode=max records the build arguments and every step; there is no secret in either.
    docker buildx build --provenance=mode=max --sbom=true \
      --output "type=image,name=$repository,push-by-digest=true,name-canonical=true,push=true" \
      --metadata-file "$metadata" --file "$file" "$context" >&2
    digest=$(jq -r '."containerimage.digest" // empty' "$metadata")
    case "$digest" in
      sha256:????????????????????????????????????????????????????????????????) echo "$digest" ;;
      *) echo "build-image: no digest in the metadata of the build" >&2; exit 1 ;;
    esac
    ;;
  *) usage ;;
esac
