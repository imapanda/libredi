#!/bin/sh
# End to end on the Compose stack (#114): a fictitious ORDERS dropped in a partner's folder becomes
# the CSV of the reference flow orders-to-csv in the ERP's folder. The connectors poll the partner
# folder and hand the file to the api's intake (by reference to the shared archive); the api
# records it and sends its first job; the worker validates, maps through the translator and
# renders; the connectors deliver the CSV and report it; the worker moves the message to delivered.
#
#   scripts/e2e-compose.sh            # runs, checks, and removes the stack and its volumes
#   E2E_KEEP=1 scripts/e2e-compose.sh # leaves the stack running to look at it
#
# Needs docker compose, node and pnpm (for the migrations and the registries). Fictitious data only.
set -eu

cd "$(dirname "$0")/.."
repo=$(pwd)

work=$(mktemp -d "${TMPDIR:-/tmp}/libredi-e2e.XXXXXX")
project="libredi-e2e-$$"
compose() {
  docker compose -p "$project" -f compose.yaml -f e2e/compose.e2e.yaml --project-directory "$repo" "$@"
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- logs (the run failed)" >&2
    compose logs --no-color --tail 40 api worker translator connectors >&2 || true
  fi
  if [ "${E2E_KEEP:-}" = "" ]; then
    compose down --volumes --remove-orphans >/dev/null 2>&1 || true
    rm -rf "$work"
  else
    echo "Left running as project $project; files in $work"
  fi
  exit "$status"
}
trap cleanup EXIT

# The secrets of this run only.
random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(random)
export E2E_PASSWORD
E2E_PASSWORD=$(random)
export LIBREDI_ADMIN_TOKEN
LIBREDI_ADMIN_TOKEN="libredi_$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')_$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)"
export E2E_DIR="$work"
export E2E_FLOW_FOLDERS="1=orders-to-csv"

# What the worker reads: the reference flow with its endpoint, and the registries of the corpus.
mkdir -p "$work/flows" "$work/registries" "$work/partner/out" "$work/erp/in" "$work/archive"
cp -r examples/flows/orders-to-csv "$work/flows/orders-to-csv"
printf 'endpoint: erp-orders\n' >"$work/flows/orders-to-csv/deliver.yaml"
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  corpusRegistries.forEach((registry, i) => writeFileSync('$work/registries/' + i + '.json', JSON.stringify(registry)));
"
chmod -R a+rwX "$work"

echo "Building and starting the stack..."
compose build --quiet api worker translator connectors
compose up --detach --wait postgres

# The schema, the login role of each service, and the configuration of the demonstration.
# The database is on an internal network: the migrations run from a container on it, with the
# repository's code and node_modules mounted read-only.
docker run --rm --network "${project}_db" --user "$(id -u):$(id -g)" \
  --volume "$repo:/repo:ro" --workdir /repo \
  --env LIBREDI_DATABASE_URL="postgres://libredi:$POSTGRES_PASSWORD@postgres:5432/libredi" \
  node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 \
  node packages/db/src/main.ts
compose exec -T postgres psql --quiet --username=libredi --dbname=libredi --set ON_ERROR_STOP=1 <<SQL
CREATE ROLE libredi_api_login LOGIN PASSWORD '$E2E_PASSWORD' IN ROLE libredi_api;
CREATE ROLE libredi_worker_login LOGIN PASSWORD '$E2E_PASSWORD' IN ROLE libredi_worker;
CREATE ROLE libredi_connectors_login LOGIN PASSWORD '$E2E_PASSWORD' IN ROLE libredi_connectors;
INSERT INTO api.environments (key, name) VALUES ('test', 'Test');
INSERT INTO api.partners (name) VALUES ('Sample Retail');
INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version)
  VALUES (1, 1, 'Distributor orders to the ERP', 'inbound', 'ORDERS', 'D.96A');
SQL

compose up --detach --wait api worker translator connectors

echo "Dropping a fictitious ORDERS in the partner's folder..."
cp examples/flows/orders-to-csv/fixtures/po-0100.edi "$work/partner/out/po-0100.edi"

tries=0
until [ -f "$work/erp/in/orders.csv" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "No CSV in the ERP folder after 90 s" >&2; ls -R "$work/erp" "$work/partner" >&2; exit 1; }
  sleep 1
done
cmp "$work/erp/in/orders.csv" examples/flows/orders-to-csv/fixtures/po-0100.orders.csv
echo "The ERP folder has orders.csv, identical to the reference flow's expected file."

query() {
  compose exec -T postgres psql --quiet --tuples-only --no-align --username=libredi --dbname=libredi -c "$1"
}
tries=0
until [ "$(query "SELECT state FROM api.messages ORDER BY id DESC LIMIT 1")" = "delivered" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { echo "The message did not reach delivered" >&2; query "SELECT state, error FROM api.messages"; exit 1; }
  sleep 1
done
echo "Transitions of the message:"
query "SELECT from_state || ' -> ' || to_state || '  (' || login_role || ')' FROM api.transitions ORDER BY id"
echo "OK: #114, an ORDERS from the partner's folder is a CSV in the ERP's folder, and the message is delivered."
