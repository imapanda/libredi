#!/bin/sh
# Checks the Helm chart of infra/helm/libredi without a cluster (docs/kubernetes.md):
#
# - `helm lint`, and `helm template` with each set of values of infra/helm/tests;
# - every object against the schema of Kubernetes, for the oldest and the newest release the chart is
#   for, and against those of KEDA's objects, with kubeconform;
# - the policy tests of packages/contracts/src/helm-chart.test.ts: the services, limits, variables,
#   hardening and network rules of compose.yaml.
#
# Used by CI when the chart or what it follows changes (.github/workflows/ci.yml), and by
# developers, after `pnpm install`:
#
#   scripts/check-helm.sh
#
# Helm and kubeconform are downloaded at the versions and with the checksums of infra/helm/tools.sh;
# the schemas are read from GitHub at the commits pinned below, and kept.
set -eu

# The schemas: github.com/yannh/kubernetes-json-schema, github.com/datreeio/CRDs-catalog (KEDA).
KUBERNETES_SCHEMAS=d1c4696e4196b30341bd6831f1eaead0585ce936
CRD_SCHEMAS=30883252474b5f2f5eba6a187d7bdc40da0678da
# The oldest is the one of `kubeVersion` in Chart.yaml.
KUBERNETES_VERSIONS="1.35.0 1.38.0"

root=$(cd "$(dirname "$0")/.." && pwd)
chart=$root/infra/helm/libredi
sets=$root/infra/helm/tests
fail() { echo "check-helm: $*" >&2; exit 1; }

# shellcheck source=infra/helm/tools.sh
. "$root/infra/helm/tools.sh"
helm=$(helm_bin)
kubeconform=$(kubeconform_bin)

grep -q "^kubeVersion: \">=${KUBERNETES_VERSIONS%% *}-0\"$" "$chart/Chart.yaml" ||
  fail "kubeVersion of Chart.yaml is not the oldest release checked here, ${KUBERNETES_VERSIONS%% *}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Helm says, for each file of infra/caddy, that it followed the link: shown only on a failure.
run() { "$helm" "$@" 2>"$work/errors" || { cat "$work/errors" >&2; exit 1; }; }

rendered=0
for set in "$sets"/*.yaml; do
  name=$(basename "$set" .yaml)
  run lint --strict --quiet "$chart" --values "$sets/minimal.yaml" --values "$set"
  run template libredi "$chart" --namespace edi --kube-version "${KUBERNETES_VERSIONS##* }" \
    --values "$sets/minimal.yaml" --values "$set" >"$work/$name.yaml"
  rendered=$((rendered + 1))
done
echo "helm lint and helm template: $rendered sets of values"

schemas=$tools_cache/schemas-$KUBERNETES_SCHEMAS-$CRD_SCHEMAS
mkdir -p "$schemas"
raw=https://raw.githubusercontent.com
for version in $KUBERNETES_VERSIONS; do
  echo "Kubernetes $version:"
  # A kind whose schema is not found is an error, and so is a field that it does not have.
  "$kubeconform" -strict -summary -cache "$schemas" -kubernetes-version "$version" \
    -schema-location "$raw/yannh/kubernetes-json-schema/$KUBERNETES_SCHEMAS/{{.NormalizedKubernetesVersion}}-standalone{{.StrictSuffix}}/{{.ResourceKind}}{{.KindSuffix}}.json" \
    -schema-location "$raw/datreeio/CRDs-catalog/$CRD_SCHEMAS/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json" \
    "$work"/*.yaml
done

cd "$root/packages/contracts"
LIBREDI_HELM_BIN=$helm ./node_modules/.bin/vitest run src/helm-chart.test.ts
