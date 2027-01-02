#!/bin/sh
# Checks that the versions pinned in several files agree: Node.js, pnpm, Go, Biome, Playwright, SFTPGo.
# Dependabot bumps some of them (Dockerfiles, npm, Compose files) and not the others: this fails its
# pull request until the others follow.
set -eu

cd "$(dirname "$0")/.."

status=0
expect() {
  # expect <what> <expected> <found>
  if [ "$2" != "$3" ]; then
    echo "MISMATCH $1: expected '$2', found '$3'" >&2
    status=1
  fi
}

node=$(tr -d '[:space:]' <.nvmrc)
node_major=${node%%.*}
pnpm=$(sed -n 's/.*"packageManager": "pnpm@\([0-9.]*\)".*/\1/p' package.json)
go=$(sed -n 's/^go \([0-9.]*\)$/\1/p' services/connectors/go.mod)
biome=$(sed -n 's/^  "@biomejs\/biome": \(.*\)$/\1/p' pnpm-workspace.yaml)

expect "engines.node in package.json" ">=$node <$((node_major + 1))" \
  "$(sed -n 's/.*"node": "\([^"]*\)".*/\1/p' package.json)"
expect "engines.pnpm in package.json" ">=$pnpm <$((${pnpm%%.*} + 1))" \
  "$(sed -n 's/.*"pnpm": "\([^"]*\)".*/\1/p' package.json)"
expect "engines.node in site/package.json" ">=$node <$((node_major + 1))" \
  "$(sed -n 's/.*"node": "\([^"]*\)".*/\1/p' site/package.json)"
expect "@types/node major in pnpm-workspace.yaml" "$node_major" \
  "$(sed -n 's/^  "@types\/node": \([0-9]*\)\..*/\1/p' pnpm-workspace.yaml)"
expect "Biome version in biome.json \$schema" "$biome" \
  "$(sed -n 's#.*biomejs.dev/schemas/\([0-9.]*\)/schema.json.*#\1#p' biome.json)"
expect "Node.js in the devcontainer" "$node" \
  "$(sed -n '/features\/node/,/}/s/.*"version": "\([^"]*\)".*/\1/p' .devcontainer/devcontainer.json)"
expect "Go in tools/codegen/go.mod" "$go" \
  "$(sed -n 's/^go \([0-9.]*\)$/\1/p' tools/codegen/go.mod)"
expect "Go in infra/caddy/go.mod" "$go" \
  "$(sed -n 's/^go \([0-9.]*\)$/\1/p' infra/caddy/go.mod)"
expect "Go in tools/as2-partner/go.mod" "$go" \
  "$(sed -n 's/^go \([0-9.]*\)$/\1/p' tools/as2-partner/go.mod)"
expect "Go in the devcontainer" "$go" \
  "$(sed -n '/features\/go/,/}/s/.*"version": "\([^"]*\)".*/\1/p' .devcontainer/devcontainer.json)"
expect "pnpm in the devcontainer" "$pnpm" \
  "$(sed -n 's/.*install --global pnpm@\([0-9.]*\).*/\1/p' .devcontainer/devcontainer.json)"

for dockerfile in services/api services/worker services/translator services/mcp services/web; do
  file="$dockerfile/Dockerfile"
  expect "Node.js images in $file" "node:$node-alpine" \
    "$(grep -o 'node:[0-9.]*-alpine' "$file" | sort -u | tr '\n' ' ' | sed 's/ $//')"
  expect "pnpm in $file" "pnpm@$pnpm" "$(grep -o 'pnpm@[0-9.]*' "$file" | sort -u | tr '\n' ' ' | sed 's/ $//')"
  expect "esbuild target in $dockerfile/package.json" "--target=node$node_major" \
    "$(grep -o -e '--target=node[0-9]*' "$dockerfile/package.json")"
done
# The build of the registries on an installation runs the same Node.js image as the services.
expect "Node.js image in scripts/build-registries.sh" \
  "$(grep -ho 'node:[0-9.]*-alpine@sha256:[0-9a-f]*' services/worker/Dockerfile | sort -u)" \
  "$(grep -o 'node:[0-9.]*-alpine@sha256:[0-9a-f]*' scripts/build-registries.sh | sort -u)"
# What runs while images.yml builds the images it signs, and what install.sh checks them with: by
# version and digest, in one file that Dependabot updates.
tools=.github/build-tools/Dockerfile
for tool in buildkit sbom cosign; do
  expect "$tool in $tools, pinned by version and digest" 1 \
    "$(grep -cE "^FROM [a-z0-9./-]+:v?[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64} AS $tool\$" "$tools")"
done
expect "cosign image in scripts/install.sh" "$(sed -n 's/^FROM \(.*\) AS cosign$/\1/p' "$tools")" \
  "$(sed -n 's/^cosign_image=//p' scripts/install.sh)"
# A builder without its image is the tag of the day of BuildKit; so are the frontend of a
# `# syntax=` line and the scanner of `--sbom=true`.
workflow_lines() { cat .github/workflows/*.yml | grep -v '^ *#' | grep -cF -e "$1"; }
builders=$(workflow_lines 'uses: docker/setup-buildx-action@')
expect "steps 'buildkit' that read its image, for docker/setup-buildx-action" "$builders" "$(workflow_lines '- id: buildkit')"
# shellcheck disable=SC2016 # the text of the workflows
expect "docker/setup-buildx-action steps given that image" "$builders" \
  "$(workflow_lines 'driver-opts: image=${{ steps.buildkit.outputs.image }}')"
expect "Dockerfiles with a '# syntax=' line" "" \
  "$(git grep -liE '^#[[:space:]]*syntax[[:space:]]*=' -- '*Dockerfile*' | tr '\n' ' ')"
expect "base images without a digest" "" \
  "$(git grep -hE '^FROM ' -- '*Dockerfile*' | grep -vE '@sha256:[0-9a-f]{64}( AS [a-z]+)?$' | tr '\n' ' ')"
expect "builds with the default SBOM scanner" "" \
  "$(git grep -lF -e '--sbom=true' -- .github | tr '\n' ' ')"

for dockerfile in services/connectors infra/caddy infra/postgres; do
  expect "Go image in $dockerfile/Dockerfile" "golang:$go-alpine" \
    "$(grep -o 'golang:[0-9.]*-alpine' "$dockerfile/Dockerfile" | sort -u)"
done

# The browsers of e2e/console.sh are those of the version of the library that drives them.
expect "Playwright image in e2e/console.sh" \
  "v$(sed -n 's/^  "@playwright\/test": \(.*\)$/\1/p' pnpm-workspace.yaml)" \
  "$(sed -n 's/^playwright_image=.*playwright:\(v[0-9.]*\)-.*/\1/p' e2e/console.sh)"

# SFTPGo: its additional terms ask for the source of the version in use, so the console, the README
# and the documentation link the version of compose.yaml, and the documentation quotes its image.
sftpgo_image=$(sed -n 's/^ *image: \(drakkan\/sftpgo:.*\)$/\1/p' compose.yaml)
sftpgo=$(printf '%s\n' "$sftpgo_image" | sed -n 's/^drakkan\/sftpgo:\(v[0-9.]*\)-alpine@sha256:[0-9a-f]\{64\}$/\1/p')
[ -n "$sftpgo" ] || {
  echo "MISMATCH compose.yaml: no image drakkan/sftpgo:vX.Y.Z-alpine pinned by digest, found '$sftpgo_image'" >&2
  status=1
}
expect "SFTPGO_VERSION in services/web/src/licences.ts" "$sftpgo" \
  "$(sed -n 's/^export const SFTPGO_VERSION = "\(.*\)";$/\1/p' services/web/src/licences.ts)"
for file in README.md docs/sftp-gateway.md; do
  expect "SFTPGo links in $file" "$sftpgo" \
    "$(grep -oE 'drakkan/sftpgo/(blob|tree)/v[0-9.]*[0-9]' "$file" | sed 's#.*/##' | sort -u | tr '\n' ' ' | sed 's/ $//')"
done
expect "SFTPGo image in docs/sftp-gateway.md" "$sftpgo_image" \
  "$(grep -oE 'drakkan/sftpgo:[A-Za-z0-9.-]+@sha256:[0-9a-f]{64}' docs/sftp-gateway.md | sort -u)"

# The release that the guides install is the last one, between the marks that release-please updates
# (`extra-files` of release-please-config.json).
release=$(sed -n 's/^ *"\.": "\(.*\)".*$/\1/p' .release-please-manifest.json)
for file in README.md docs/install.md docs/pilot.md; do
  expect "release named in $file" "$release" \
    "$(sed -n '/x-release-please-start-version/,/x-release-please-end/p' "$file" |
      grep -oE '[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]*[0-9A-Za-z])?' | sort -u | tr '\n' ' ' | sed 's/ $//')"
done

for version in "$node" "$pnpm" "$go"; do
  grep -q -F "$version" docs/development.md || {
    echo "MISMATCH docs/development.md does not mention $version" >&2
    status=1
  }
done

if [ "$status" -eq 0 ]; then
  echo "Pinned versions agree: Node.js $node, pnpm $pnpm, Go $go, Biome $biome, SFTPGo $sftpgo."
fi
exit "$status"
