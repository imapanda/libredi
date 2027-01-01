#!/bin/sh
# A partner put in place by an AI assistant through the tools of the MCP server alone, from its
# specification to a flow that runs: the calls of services/mcp/src/onboarding.ts, in order, without
# any model, against the stack of compose.yaml (postgres, api, worker, translator, connectors, mcp).
# The first drafts are wrong on purpose: the assistant reads why the messages failed, corrects the
# partner then the mapping, replays, and the orders reach the ERP's folder. What ADR 8 leaves to a
# person (production, promotion, secrets) is refused to the assistant, then done by a person.
#
#   e2e/assistant.sh              # runs, checks, and removes the stack, its volumes and its images
#   E2E_KEEP=1 e2e/assistant.sh   # leaves the stack running to look at it
#
# Needs docker compose, node and the packages installed (pnpm install). Fictitious data only.
set -eu

cd "$(dirname "$0")/.."
repo=$(pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/libredi-assistant.XXXXXX")
# One name, so that a run replaces what one killed before its cleanup left.
project="${E2E_PROJECT:-libredi-assistant}"
# It removes the volumes of that project: never those of an installation.
case "$project" in
  *assistant*) ;;
  *) echo "E2E_PROJECT must have \"assistant\" in it: the run removes the project of that name" >&2; exit 2 ;;
esac
# Nothing of an .env of this folder: the run has settings of its own.
compose() {
  docker compose --env-file /dev/null -p "$project" -f compose.yaml -f e2e/compose.assistant.yaml --project-directory "$repo" "$@"
}
# The services write as the caller; what is left is removed as root, whoever wrote it.
node_image=node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
as_root() { docker run --rm --user 0:0 --volume "$work:/w" "$node_image" "$@"; }
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- logs (the run failed)" >&2
    compose logs --no-color --tail 40 migrate api worker translator connectors mcp >&2 2>&1 || true
  fi
  if [ "${E2E_KEEP:-}" = "" ]; then
    compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
    as_root sh -c 'rm -rf /w/* /w/.[!.]*' >/dev/null 2>&1 || true
    rm -rf "$work" || echo "Files of the run are left in $work" >&2
  else
    echo "Left running as project $project; files in $work"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The secrets of this run only.
random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
free_port() { node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"; }
POSTGRES_PASSWORD=$(random)
LIBREDI_API_DB_PASSWORD=$(random)
LIBREDI_WORKER_DB_PASSWORD=$(random)
LIBREDI_CONNECTORS_DB_PASSWORD=$(random)
LIBREDI_ADMIN_TOKEN="libredi_$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')_$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)"
LIBREDI_UID=$(id -u)
LIBREDI_GID=$(id -g)
LIBREDI_ARCHIVE_PATH="$work/archive"
LIBREDI_CONFIG_PATH="$work/config"
E2E_DIR=$work
E2E_API_PORT=$(free_port)
E2E_MCP_PORT=$(free_port)
export POSTGRES_PASSWORD LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD \
  LIBREDI_CONNECTORS_DB_PASSWORD LIBREDI_ADMIN_TOKEN LIBREDI_UID LIBREDI_GID \
  LIBREDI_ARCHIVE_PATH LIBREDI_CONFIG_PATH E2E_DIR E2E_API_PORT E2E_MCP_PORT
# No profile: neither the SFTP gateway nor the proxy takes part.
export COMPOSE_PROFILES=

# The configuration folder, as scripts/init-env.sh makes it: the registries of the corpus, and one
# endpoint of the connectors, the folder of the ERP the flow delivers to.
config=$LIBREDI_CONFIG_PATH
mkdir -p "$config/connectors" "$config/secrets" "$config/registries" "$config/alerts" \
  "$config/retention" "$work/erp" "$work/archive"
node --input-type=module -e "
  import { readFileSync, writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  import { registryDocument } from '$repo/packages/cli/src/testing.ts';
  // Whole, as contracts/registry has them: the api checks the ones it loads.
  corpusRegistries.forEach((registry, i) =>
    writeFileSync('$config/registries/' + i + '.json', JSON.stringify(registryDocument(registry))));
  const connectors = JSON.parse(readFileSync('services/connectors/connectors.compose.json', 'utf8'));
  connectors.endpoints = [{ name: 'erp-orders', kind: 'folder', environment: 'test',
    folder: { dir: '/srv/erp' } }];
  writeFileSync('$config/connectors/connectors.json', JSON.stringify(connectors));
"

compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
echo "Building and starting the stack..."
compose build --quiet migrate api worker translator connectors mcp
compose up --detach --wait postgres api worker translator connectors mcp

echo "An assistant puts a fictitious partner in place, through the MCP server alone:"
API_URL="http://127.0.0.1:$E2E_API_PORT" MCP_URL="http://127.0.0.1:$E2E_MCP_PORT/" \
  node services/mcp/src/onboarding.main.ts

# What the tools said, seen from the other side: the two orders, in the folder of the ERP.
for order in GC-1001 GC-1002; do
  files=$(as_root sh -c "grep -l '^[^;]*H;order;1;$order;' /w/erp/*.csv | wc -l")
  [ "$files" -eq 1 ] || { echo "$files files of the ERP's folder have the order $order, not one" >&2; ls -l "$work/erp" >&2; exit 1; }
done
echo "OK: the ERP's folder has each of the two orders of the partner, once."
