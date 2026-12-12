#!/bin/sh
# Builds the registries of the UN/EDIFACT directories (D.96A, D.01B) into the configuration folder
# of an installation, where the worker reads them (config/registries), on the machine itself:
# `libredi registry build` runs in the Node.js image the services are built from, so the machine
# needs neither Node.js nor pnpm, nor a clone of Libredi. See docs/install.md (step 6) and
# docs/registry-generator.md.
#
#   scripts/build-registries.sh [--offline <folder>] [--directory <id>]... [--force]
#
# --offline <folder>  read the archives (d96a.zip, d01b.zip) from this folder, never the network:
#                     for a machine that UN/ECE refuses (docs/registry-generator.md#offline-mode)
# --directory <id>    build only this directory (D96A or D01B); repeat for several
# --force             build again a registry that is up to date
#
# What reaches the container: the packages and contracts of the installation, copied, the
# registries folder, the cache of the archives (~/.cache/libredi/registry) and the offline folder.
# Never .env, config/secrets, data or backups. It needs the npm registry (registry.npmjs.org) for
# the packages of the command line, and UN/ECE (unece.org) unless --offline. Then restart the
# worker, which reads the registries when it starts: docker compose restart worker.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
# The image of the services' build stage, and the pnpm of package.json (pinned by version, as the
# Dockerfiles install it; the packages it installs are pinned by pnpm-lock.yaml).
image=node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
pnpm=pnpm@12.15.0

usage() {
  echo "Usage: scripts/build-registries.sh [--offline <folder>] [--directory <id>]... [--force]" >&2
  exit 2
}
offline=""
set_args=""
while [ $# -gt 0 ]; do
  case "$1" in
    --offline) [ $# -ge 2 ] || usage; offline=$2; shift 2 ;;
    --directory)
      [ $# -ge 2 ] || usage
      case "$2" in *[!A-Za-z0-9]* | "") echo "build-registries: no directory $2" >&2; exit 2 ;; esac
      set_args="$set_args --directory $2"
      shift 2
      ;;
    --force) set_args="$set_args --force"; shift ;;
    -h | --help) usage ;;
    *) echo "build-registries: unknown argument $1" >&2; usage ;;
  esac
done
command -v docker >/dev/null 2>&1 || { echo "build-registries: docker is needed" >&2; exit 2; }
if [ -n "$offline" ]; then
  [ -d "$offline" ] || { echo "build-registries: no folder $offline" >&2; exit 2; }
  offline=$(cd "$offline" && pwd)
fi

cd "$repo"
config=$(sed -n 's/^LIBREDI_CONFIG_PATH=//p' .env 2>/dev/null | tail -n 1 | tr -d "\"'\r")
config=${config:-./config}
case "$config" in /*) ;; *) config="$repo/${config#./}" ;; esac
out="$config/registries"
mkdir -p "$out"
cache=${XDG_CACHE_HOME:-${HOME:?HOME is not set}/.cache}/libredi/registry
mkdir -p "$cache"

# The workspace that the command line needs, as the services' Dockerfiles copy it.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for path in package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json packages contracts; do
  [ -e "$path" ] || { echo "build-registries: $repo has no $path: not an installation of Libredi" >&2; exit 2; }
done
tar -cf - --exclude=node_modules package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json \
  packages contracts | tar -C "$work" -xf -

echo "Building the registries into $out (the packages of the command line first: about a minute)"
# shellcheck disable=SC2086 # set_args holds checked words only
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_update_notifier=false \
  -v "$work:/src" -v "$out:/out" -v "$cache:/cache" ${offline:+-v "$offline:/offline:ro"} \
  "$image" sh -c '
    set -e
    npm install --prefix /tmp/pnpm --no-fund --no-audit --loglevel=error "$0" >/dev/null
    export PATH="/tmp/pnpm/node_modules/.bin:$PATH"
    cd /src
    pnpm install --frozen-lockfile --filter @libredi/cli... --reporter=silent
    exec pnpm --filter @libredi/cli --silent libredi registry build --out /out --cache /cache "$@"
  ' "$pnpm" ${offline:+--offline /offline} $set_args

echo
echo "The registries in $out:"
for file in "$out"/*.json; do
  [ -e "$file" ] && echo "  $(basename "$file")"
done
echo "Restart the worker, which reads them when it starts: docker compose restart worker"
