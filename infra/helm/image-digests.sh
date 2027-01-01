#!/bin/sh
# Prints the values of the Helm chart that name the images of a version by digest:
#
#   infra/helm/image-digests.sh 1.0.0 > images.yaml
#   helm upgrade ... --values images.yaml
#
# The digests are those of the index of each image (amd64 and arm64) on GitHub Container Registry,
# read without an account. It checks no signature: docs/ci-cd.md, "Verifying an image", does. Needs
# curl and jq. REGISTRY_URL and REPOSITORY name another registry that answers without a login.
set -eu

[ $# -eq 1 ] || { echo "usage: image-digests.sh <version, such as 1.0.0>" >&2; exit 2; }
version=${1#v}
case "$version" in
  "" | *[!A-Za-z0-9._-]*) echo "image-digests: '$1' is no version" >&2; exit 2 ;;
esac
registry=${REGISTRY_URL:-https://ghcr.io}
repository=${REPOSITORY:-imapanda}

get() { curl --fail --silent --show-error --location --retry 3 --max-time 30 "$@"; }

# Printed at the end, so that a failure leaves no half of a file that looks whole.
values="image:
  digests:"
for service in api worker translator mcp web connectors proxy; do
  name=$repository/libredi-$service
  token=$(get "$registry/token?scope=repository:$name:pull" | jq --exit-status --raw-output .token) ||
    { echo "image-digests: $registry gives no token for $name" >&2; exit 1; }
  digest=$(get --head --header "Authorization: Bearer $token" \
    --header "Accept: application/vnd.oci.image.index.v1+json" "$registry/v2/$name/manifests/$version" |
    tr -d '\r' | awk 'tolower($1) == "docker-content-digest:" { print $2 }')
  case "$digest" in
    sha256:????????????????????????????????????????????????????????????????) ;;
    *) echo "image-digests: no image $name:$version on $registry" >&2; exit 1 ;;
  esac
  values="$values
    $service: $digest"
done
echo "# The images of Libredi $version, by digest (infra/helm/image-digests.sh)."
echo "$values"
