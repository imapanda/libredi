#!/bin/sh
# End to end on the Compose stack. #114: a fictitious ORDERS a partner uploads over SFTP to SFTPGo
# becomes the CSV of the reference flow orders-to-csv in the ERP's folder; SFTPGo's upload rule
# posts it to the connectors' hook, which archives it and calls the api's intake. #115: a despatch CSV dropped in
# the ERP's folder becomes a DESADV (csv-to-desadv) in the partner's folder, and the CONTRL the
# partner drops in its folder moves it to acknowledged. The connectors poll the
# folders and hand the files to the api's intake (by reference to the shared archive); the api
# records it and sends its first job; the worker validates, maps through the translator and
# renders; the connectors deliver the CSV and report it; the worker moves the message to delivered.
# #421: an upload whose hook call fails (the connectors stopped) is found in in/ by the connectors'
# sweeper once they start again, recorded, and moved to in/.processed.
# The two flows are created through the api (`libredi flow import`), as an operator does: the
# worker runs the flows the api stores (#452). The flow of orders is then promoted to production,
# which runs its promoted versions only (e2e/promotion.sh).
#
#   scripts/e2e-compose.sh            # runs, checks, and removes the stack, its volumes and its images
#   E2E_KEEP=1 scripts/e2e-compose.sh # leaves the stack running to look at it
#   E2E_MEASURE=200 scripts/e2e-compose.sh # then measures the chain (e2e/measure.sh)
#   E2E_REPLICAS=60 scripts/e2e-compose.sh # then three connectors replicas take each file once
#                                          # (e2e/replicas.sh, #109)
#   E2E_CHAOS=300 scripts/e2e-compose.sh   # then kills replicas under load (e2e/chaos.sh, #101)
#   E2E_DRILL=1 scripts/e2e-compose.sh     # then backs up, destroys every volume and restores
#                                          # (e2e/restore-drill.sh)
#   E2E_CONSOLE=1 scripts/e2e-compose.sh   # then runs the console in a real browser (e2e/console.sh)
#
# Needs docker compose, node and pnpm (for the migrations and the registries), curl, sftp and
# ssh-keygen. Fictitious data only.
set -eu

cd "$(dirname "$0")/.."
repo=$(pwd)

work=$(mktemp -d "${TMPDIR:-/tmp}/libredi-e2e.XXXXXX")
# One project name, so that the images of a run killed before its cleanup are those the next run
# replaces and removes, instead of piling up under a new name each time. Two runs at once need two
# names: E2E_PROJECT=libredi-e2e-2.
project="${E2E_PROJECT:-libredi-e2e}"
compose() {
  docker compose -p "$project" -f compose.yaml -f e2e/compose.e2e.yaml --project-directory "$repo" "$@"
}
# The services write the run's files as E2E_UID (the caller by default), with modes such as 600
# and 700. The script reads and removes them through a container running as root, so that it works
# whatever user wrote them: the base image of the services (Node.js on Alpine).
node_image=node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
as_root() { docker run --rm --user 0:0 --volume "$work:/w" "$node_image" "$@"; }
# The content of a file of the run that a service wrote, by its path in the run's folder.
produced() { as_root cat "/w/$1"; }
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- logs (the run failed)" >&2
    # GreenMail logs its command line, the mail password of the run included: masked.
    compose logs --no-color --tail 40 migrate api worker translator connectors sftp-gateway mail webhook-sink proxy partner-sftp partner-ftp 2>&1 |
      sed "s/${E2E_MAIL_PASSWORD:-no mail password yet}/[mail password]/g" >&2 || true
  fi
  if [ "${E2E_KEEP:-}" = "" ]; then
    # The images built for this run go too (they are named after the project): only the pulled
    # base images stay, shared with the other stacks.
    compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
    as_root sh -c 'rm -rf /w/* /w/.[!.]*' >/dev/null 2>&1 || true
    rm -rf "$work"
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
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(random)
export E2E_PASSWORD
E2E_PASSWORD=$(random)
export LIBREDI_ADMIN_TOKEN
LIBREDI_ADMIN_TOKEN="libredi_$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')_$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)"
export E2E_DIR="$work"
# The passwords of the services' login roles, which the migrate service of compose.yaml creates.
export LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD LIBREDI_CONNECTORS_DB_PASSWORD
LIBREDI_API_DB_PASSWORD=$(random)
LIBREDI_WORKER_DB_PASSWORD=$(random)
LIBREDI_CONNECTORS_DB_PASSWORD=$(random)
# The user the services run as. E2E_UID=1234 simulates a runner whose user is not the one that
# reads the files.
export LIBREDI_UID="${E2E_UID:-$(id -u)}" LIBREDI_GID="${E2E_GID:-$(id -g)}"
# The archive and the configuration folder of compose.yaml, in the folder of the run.
export LIBREDI_ARCHIVE_PATH="$work/archive" LIBREDI_CONFIG_PATH="$work/config"
# SFTPGo (profile sftp): its database, the password of the connectors' hook, and two free ports on
# 127.0.0.1, for SFTP and for SFTPGo's REST API.
export COMPOSE_PROFILES=sftp
export SFTPGO_DB_PASSWORD
SFTPGO_DB_PASSWORD=$(random)
export E2E_HOOK_PASSWORD
E2E_HOOK_PASSWORD=$(random)
# The secret of the api and the connectors, without which no endpoint is tested.
export CONNECTORS_API_SECRET
CONNECTORS_API_SECRET=$(random)
free_port() { node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"; }
export LIBREDI_SFTP_PORT E2E_SFTPGO_API_PORT E2E_API_PORT
LIBREDI_SFTP_PORT=$(free_port)
E2E_SFTPGO_API_PORT=$(free_port)
# The api, published on 127.0.0.1 for the run (e2e/compose.e2e.yaml): the flows are created
# through it.
E2E_API_PORT=$(free_port)

# The configuration folder, as scripts/init-env.sh makes it: the connectors' endpoints (the
# partner's and the ERP's folders of the run), and the registries of the corpus, which the worker
# reads.
config="$work/config"
mkdir -p "$config/connectors" "$config/secrets" "$config/registries" "$config/alerts" \
  "$config/retention" "$work/partner/out" "$work/partner/in" "$work/erp/in" "$work/erp/out" "$work/archive"
cp e2e/connectors.json "$config/connectors/connectors.json"
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  corpusRegistries.forEach((registry, i) => writeFileSync('$config/registries/' + i + '.json', JSON.stringify(registry)));
"
# Mail in, a webhook and mail out (e2e/mail.sh): its certificate, secrets and flow.
. ./e2e/mail.sh
mail_prepare
# The first production setup, scenario by scenario (e2e/pilot.sh): the partners' own servers.
. ./e2e/pilot.sh
pilot_prepare
chmod -R a+rwX "$work"

# What a run killed before its cleanup left under this name (the compose file needs the variables
# above, so this comes after them).
compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true

echo "Building and starting the stack..."
compose build --quiet migrate api worker translator connectors
compose pull --quiet sftp-gateway
compose up --detach --wait postgres

# The schema and the login role of each service, by the migrate service of compose.yaml, as in
# production; then the configuration of the demonstration, before the services start.
# (`compose up` below runs it again, as every start does, and it finds nothing left to do.)
compose run --rm --no-deps migrate
compose exec -T postgres psql --quiet --username=libredi --dbname=libredi --set ON_ERROR_STOP=1 <<SQL
-- The migrate service created the environments, test first (id 1), then production (#419).
-- A partner belongs to one environment. Its id is the one e2e/connectors.json names.
INSERT INTO api.partners (environment_id, name) VALUES (1, 'Sample Retail');
-- Its GLN: the sender of its interchanges and of its CONTRL (the worker refuses an inbound file
-- from anyone else), and the recipient of the despatches.
INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
  VALUES (1, 1, 'gln', '14', '9520000000011');
-- The endpoints of e2e/connectors.json: where files come from, and where the worker delivers.
INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES
  (1, 1, 'partner-drop', 'local-folder'),
  (1, NULL, 'erp-despatch', 'local-folder'),
  (1, 1, 'sftp-gateway', 'sftp-folder'),
  (1, NULL, 'erp-orders', 'local-folder'),
  (1, 1, 'partner-in', 'local-folder');
-- The interchanges of the partner are numbered IC000901, IC000902...: the reference flow's.
INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width)
  VALUES (1, 1, 'interchange', 901, 'IC', 6);
-- #546: a second partner and the ERP upload over SFTP too, each through an endpoint of its own.
INSERT INTO api.partners (environment_id, name) VALUES (1, 'Second Retail');
INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
  VALUES (1, 2, 'gln', '14', '9520000000080');
INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES
  (1, 2, 'globex-sftp', 'sftp-folder'),
  (1, NULL, 'erp-sftp', 'sftp-folder');
-- The api names the partners, endpoints, mappings and flows it creates from one sequence, set
-- past the ids of the time of the migration (0014): past these rows too (no mapping or flow is
-- inserted here).
SELECT setval('api.configuration_ids', greatest(
  (SELECT max(id) FROM api.partners), (SELECT max(id) FROM api.endpoints), 1)) \gset
SQL
mail_database
pilot_servers
# The rows above have the ids of their identity columns; the api names the partners, endpoints,
# mappings and flows it creates from api.configuration_ids (migration 0014), which must start past
# them, as the migration makes it do for the rows that existed before it.
compose exec -T postgres psql --quiet --output=/dev/null --username=libredi --dbname=libredi \
  --set ON_ERROR_STOP=1 <<SQL
SELECT setval('api.configuration_ids', greatest(
  (SELECT last_value FROM api.configuration_ids),
  (SELECT coalesce(max(id), 0) FROM api.partners),
  (SELECT coalesce(max(id), 0) FROM api.endpoints),
  (SELECT coalesce(max(id), 0) FROM api.mappings),
  (SELECT coalesce(max(id), 0) FROM api.flows)));
SQL

compose up --detach --wait sftp-gateway

# The gateway as an installation sets it up (docs/install.md, steps 4 and 5), with a key of this run:
# the sweeper's account (#421, #660) and its key, made before the connectors start; the rules that post
# each file uploaded under in/ to their hook; and a user for the partner retail, the second partner,
# the ERP (#546), and one that sftpGateway.endpoints does not name.
ssh-keygen -q -t ed25519 -N '' -C e2e-partner -f "$work/partner.key"
mkdir -p "$work/gateway/secrets"
printf '%s' "$E2E_HOOK_PASSWORD" >"$work/gateway/secrets/sftpgo-hook-password"
gateway() {
  LIBREDI_CONFIG_PATH="$work/gateway" SFTPGO_API="http://127.0.0.1:$E2E_SFTPGO_API_PORT/api/v2" \
    SFTPGO_ADMIN=e2e-admin SFTPGO_ADMIN_PASSWORD="$E2E_PASSWORD" \
    SFTPGO_EXEC="docker compose -p $project -f compose.yaml -f e2e/compose.e2e.yaml --project-directory $repo exec -T sftp-gateway" \
    scripts/sftp-gateway.sh "$@"
}
gateway sweeper
gateway rules
for sftp_user in retail globex erp forgotten; do gateway user "$sftp_user" --key "$work/partner.key.pub"; done
export E2E_SFTPGO_API_KEY
E2E_SFTPGO_API_KEY=$(cat "$work/gateway/secrets/sftpgo-api-key")

compose up --detach --wait api worker translator connectors

# The reference flows, created through the api as an operator does, with the admin token of the
# run: orders come over SFTP (sftp-gateway) and go to the ERP's folder; despatches come from the
# ERP's folder and go to the partner's. The CONTRL dropped in partner-drop finds the partner's only
# inbound flow.
echo "Creating the flows through the api (libredi flow import)..."
libredi() { LIBREDI_API_TOKEN="$LIBREDI_ADMIN_TOKEN" node packages/cli/src/main.ts "$@"; }
libredi flow import examples/flows/orders-to-csv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
  --partner 'Sample Retail' --source sftp-gateway --destination erp-orders
libredi flow import examples/flows/csv-to-desadv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
  --partner 'Sample Retail' --source erp-despatch --destination partner-in

partner_sftp() {
  sftp -q -b - -i "$work/partner.key" -P "$LIBREDI_SFTP_PORT" -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR retail@127.0.0.1
}

echo "The partner uploads a fictitious ORDERS over SFTP..."
printf '%s\n' '-mkdir in' 'put examples/flows/orders-to-csv/fixtures/po-0100.edi in/po-0100.edi' | partner_sftp

# The worker names each ERP file after its message (orders-<message id>.csv), so that the next
# order never meets the file of the previous one.
erp_csv() { for f in "$work"/erp/in/orders-*.csv; do [ -f "$f" ] && echo "$f"; done; }
tries=0
until [ -n "$(erp_csv)" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "No CSV in the ERP folder after 90 s" >&2; ls -R "$work/erp" "$work/partner" >&2; exit 1; }
  sleep 1
done
csv=$(erp_csv)
produced "erp/in/$(basename "$csv")" | cmp - examples/flows/orders-to-csv/fixtures/po-0100.orders.csv
echo "The ERP folder has $(basename "$csv"), identical to the reference flow's expected file."

query() {
  compose exec -T postgres psql --quiet --tuples-only --no-align --username=libredi --dbname=libredi -c "$1"
}
tries=0
until [ "$(query "SELECT state FROM api.messages WHERE direction = 'inbound' ORDER BY id DESC LIMIT 1")" = "delivered" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { echo "The message did not reach delivered" >&2; query "SELECT state, error FROM api.messages"; exit 1; }
  sleep 1
done
echo "Transitions of the message:"
query "SELECT from_state || ' -> ' || to_state || '  (' || login_role || ')' FROM api.transitions ORDER BY id"
printf '%s\n' 'ls in/.processed' | partner_sftp | grep -q 'po-0100.edi' ||
  { echo "SFTPGo did not move the uploaded file to in/.processed" >&2; exit 1; }
echo "SFTPGo moved the uploaded file to in/.processed."
endpoint=$(query "SELECT e.name FROM api.messages m JOIN api.endpoints e ON e.id = m.endpoint_id WHERE m.direction = 'inbound' ORDER BY m.received_at LIMIT 1")
[ "$endpoint" = "sftp-gateway" ] || { echo "The order came through '$endpoint', not sftp-gateway" >&2; exit 1; }
echo "The api recorded it as received through the endpoint sftp-gateway."
id=$(query "SELECT id FROM api.messages WHERE direction = 'inbound' ORDER BY received_at LIMIT 1")
[ "$(basename "$csv")" = "orders-$id.csv" ] || { echo "The ERP file is $(basename "$csv"), not orders-$id.csv" >&2; exit 1; }
echo "OK: #114, an ORDERS uploaded over SFTP is a CSV in the ERP's folder, and the message is delivered."

echo
echo "Dropping a fictitious despatch CSV in the ERP's folder..."
cp examples/flows/csv-to-desadv/fixtures/des-0001.csv "$work/erp/out/despatch.csv"
tries=0
until [ -f "$work/partner/in/IC000901.test.edi" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "No DESADV in the partner's folder after 90 s" >&2; ls -R "$work/partner" "$work/erp" >&2; query "SELECT direction, state, error FROM api.messages"; exit 1; }
  sleep 1
done
# The same interchange as the reference flow's, but for the time it was prepared (UNB 0017/0019),
# and marked as a test, as all that leaves the test environment (UNB 0035, #604).
produced partner/in/IC000901.test.edi >"$work/desadv.edi"
undated() { sed -E 's/^(UNB\+[^+]*\+[^+]*\+[^+]*\+)[^+]*/\1<prepared>/' "$1"; }
undated "$work/desadv.edi" >"$work/desadv.got"
undated examples/flows/csv-to-desadv/fixtures/des-0001.edi | sed "/^UNB/s/'\$/++++++1'/" >"$work/desadv.expected"
cmp "$work/desadv.got" "$work/desadv.expected"
echo "The partner's folder has IC000901.test.edi, the reference flow's DESADV, marked as a test, but for the time it was prepared."
tries=0
until [ "$(query "SELECT state FROM api.messages WHERE direction = 'outbound'")" = "delivered" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { echo "The DESADV did not reach delivered" >&2; query "SELECT direction, state, error FROM api.messages"; exit 1; }
  sleep 1
done

echo "The partner sends its CONTRL back, accepting the interchange..."
node --input-type=module -e "
  import { readFileSync, writeFileSync } from 'node:fs';
  import { acknowledge } from '$repo/packages/edifact/src/index.ts';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  const answer = acknowledge(readFileSync('$work/desadv.edi'), {
    reference: 'CT000001', always: true, validate: { registries: corpusRegistries },
  });
  writeFileSync('$work/partner/out/contrl-IC000901.edi', answer.interchanges[0].contrl);
"
tries=0
until [ "$(query "SELECT state FROM api.messages WHERE direction = 'outbound'")" = "acknowledged" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "The DESADV was not acknowledged" >&2; query "SELECT direction, state, error FROM api.messages"; exit 1; }
  sleep 1
done
echo "Messages:"
query "SELECT direction || '  ' || state || coalesce('  ' || (error ->> 'code'), '') FROM api.messages ORDER BY received_at"
echo "OK: #115, a despatch CSV from the ERP is a DESADV in the partner's folder, and the partner's CONTRL acknowledged it."

# #452: the flow of orders promoted to production, which runs its promoted versions only.
. ./e2e/promotion.sh

echo
echo "#421, #661: the partner uploads while the connectors are stopped, so SFTPGo's hook call fails..."
compose stop connectors
sed -e "s/IC000101/IC000421/g" -e "s/PO-0100/PO-0421/" examples/flows/orders-to-csv/fixtures/po-0100.edi \
  >"$work/po-0421.edi"
printf '%s\n' "put $work/po-0421.edi in/po-0421.edi" | partner_sftp
sleep 2
printf '%s\n' 'ls in/.waiting' | partner_sftp | grep -q 'po-0421.edi' ||
  { echo "The upload does not wait in in/.waiting after the hook failed" >&2; exit 1; }
echo "It waits in in/.waiting. The connectors start again; their sweeper sends it again..."
compose up --detach --wait connectors
tries=0
until printf '%s\n' 'ls in/.processed' | partner_sftp | grep -q 'po-0421.edi'; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "The sweeper did not record the upload that waits" >&2; exit 1; }
  sleep 1
done
recorded=$(query "SELECT count(*) FROM api.messages m JOIN api.endpoints e ON e.id = m.endpoint_id WHERE e.name = 'sftp-gateway'")
[ "$recorded" = 2 ] || { echo "Expected 2 messages through sftp-gateway, got $recorded" >&2; exit 1; }
compose logs --no-color connectors | grep -q 'uploads wait in the in folder' ||
  { echo "The connectors did not report the upload that waited" >&2; exit 1; }
echo "OK: #421, an upload whose hook call failed is recorded by the sweeper, moved to in/.processed, and reported."

echo
echo "The partner's client uploads under a temporary name, then renames the file once complete..."
sed -e "s/IC000101/IC000102/g" -e "s/PO-0100/PO-0102/" examples/flows/orders-to-csv/fixtures/po-0100.edi \
  >"$work/po-0102.edi"
printf '%s\n' "put $work/po-0102.edi in/po-0102.edi.filepart" | partner_sftp
sleep 2
printf '%s\n' 'ls -1 in' | partner_sftp | grep -q 'po-0102\.edi\.filepart$' ||
  { echo "The file under its temporary name was taken from under the client" >&2; exit 1; }
printf '%s\n' 'rename in/po-0102.edi.filepart in/po-0102.edi' | partner_sftp
tries=0
until printf '%s\n' 'ls -1 in/.processed' | partner_sftp | grep -q -- '-po-0102\.edi$'; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "The renamed file was not recorded and moved to in/.processed" >&2; exit 1; }
  sleep 1
done
recorded=$(query "SELECT count(*) FROM api.messages m JOIN api.endpoints e ON e.id = m.endpoint_id WHERE e.name = 'sftp-gateway'")
[ "$recorded" = 3 ] || { echo "Expected 3 messages through sftp-gateway, got $recorded" >&2; exit 1; }
[ "$(query "SELECT count(*) FROM api.messages WHERE file_name LIKE '%filepart%'")" = 0 ] ||
  { echo "A message was recorded for the temporary name" >&2; exit 1; }
echo "OK: a file uploaded under a temporary name is recorded once, under the name the client renames it to."

echo
echo "#579: the partner uploads the first order again, the same file under the same name..."
printf '%s\n' 'put examples/flows/orders-to-csv/fixtures/po-0100.edi in/po-0100.edi' | partner_sftp
again() {
  query "SELECT count(*) FROM api.messages WHERE file_name = 'retail:/in/po-0100.edi' AND state = 'duplicate' AND duplicate_of = '$id'"
}
tries=0
until [ "$(again)" = 1 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "The order uploaded again was not recorded as a duplicate" >&2; query "SELECT file_name, state FROM api.messages"; exit 1; }
  sleep 1
done
recorded=$(query "SELECT count(*) FROM api.messages m JOIN api.endpoints e ON e.id = m.endpoint_id WHERE e.name = 'sftp-gateway'")
[ "$recorded" = 4 ] || { echo "Expected 4 messages through sftp-gateway, got $recorded" >&2; exit 1; }
echo "OK: #579, the same file uploaded again is recorded, as a duplicate of the first message."

echo
echo "#646: the connectors' configuration names a user the gateway does not have (zenith)..."
# The sweeper runs every 10 seconds here, with an account of its own (#660): before, its second call as
# that user banned the connectors. The line of the log shows that it did look for the user's folder.
compose logs --no-color connectors | grep 'SFTPGO_NO_IN_FOLDER' | grep -q 'zenith' ||
  { echo "The connectors do not say that the gateway has no folder of the user zenith" >&2; exit 1; }
if compose logs --no-color sftp-gateway | grep 'defender' | grep '"event":"banned"'; then
  echo "The gateway banned an address" >&2
  exit 1
fi
echo "OK: #646, reported once, and the connectors are not banned."

echo
echo "#546: a second partner and the ERP upload over SFTP, each as its own user..."
user_sftp() {
  sftp -q -b - -i "$work/partner.key" -P "$LIBREDI_SFTP_PORT" -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$1@127.0.0.1"
}
sed -e 's/IC000101/IC054601/g' -e 's/PO-0100/PO-0546/' examples/flows/orders-to-csv/fixtures/po-0100.edi >"$work/po-0546.edi"
printf '%s\n' '-mkdir in' "put $work/po-0546.edi in/po-0546.edi" | user_sftp globex
printf '%s\n' '-mkdir in' 'put examples/flows/csv-to-desadv/fixtures/des-0001.csv in/despatch-0546.csv' | user_sftp erp
recorded() {
  query "SELECT e.name || ' ' || coalesce(m.partner_id::text, '-') || ' ' || m.direction FROM api.messages m
    JOIN api.endpoints e ON e.id = m.endpoint_id WHERE m.file_name LIKE '%$1' ORDER BY m.id LIMIT 1"
}
tries=0
until [ -n "$(recorded po-0546.edi)" ] && [ -n "$(recorded despatch-0546.csv)" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "The uploads of globex and erp were not recorded" >&2; query "SELECT file_name, endpoint_id, partner_id, direction FROM api.messages"; exit 1; }
  sleep 1
done
[ "$(recorded po-0546.edi)" = "globex-sftp 2 inbound" ] || { echo "globex's upload: $(recorded po-0546.edi)" >&2; exit 1; }
[ "$(recorded despatch-0546.csv)" = "erp-sftp - outbound" ] || { echo "the ERP's upload: $(recorded despatch-0546.csv)" >&2; exit 1; }
[ "$(recorded po-0100.edi)" = "sftp-gateway 1 inbound" ] || { echo "retail's upload: $(recorded po-0100.edi)" >&2; exit 1; }
echo "Recorded: retail's through sftp-gateway (partner 1), globex's through globex-sftp (partner 2), the ERP's through erp-sftp, outbound."
# A user sftpGateway.endpoints does not name is refused: nothing recorded, its file waits.
printf '%s\n' '-mkdir in' "put $work/po-0546.edi in/forgotten-0546.edi" | user_sftp forgotten
sleep 5
[ -z "$(recorded forgotten-0546.edi)" ] || { echo "a user without an endpoint was recorded: $(recorded forgotten-0546.edi)" >&2; exit 1; }
printf '%s\n' 'ls in/.waiting' | user_sftp forgotten | grep -q 'forgotten-0546.edi' || { echo "the refused file does not wait in in/.waiting" >&2; exit 1; }
echo "Refused: the upload of a user sftpGateway.endpoints does not name, which waits in its in/.waiting."
echo "OK: #546, two partners and the ERP upload over SFTP, each through its own endpoint, with its own partner and direction."

# The way back: the order of globex becomes the CSV of the reference flow in the out folder of the ERP's
# user, which takes it over SFTP and deletes it.
echo
echo "globex orders again, and the ERP takes the CSV from its out folder on the gateway..."
libredi flow import examples/flows/orders-to-csv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
  --partner 'Second Retail' --source globex-sftp --destination erp-sftp
sed -e 's/IC000101/IC054602/g' -e 's/PO-0100/PO-0547/' -e 's/9520000000011/9520000000080/' examples/flows/orders-to-csv/fixtures/po-0100.edi >"$work/po-0547.edi"
printf '%s\n' "put $work/po-0547.edi in/po-0547.edi" | user_sftp globex
out_folder() { printf '%s\n' 'ls -1 out' | user_sftp erp | sed -n 's|^out/||p'; }
tries=0
until [ -n "$(out_folder)" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "No CSV in the ERP's out folder after 90 s" >&2; query "SELECT file_name, direction, state, error FROM api.messages"; exit 1; }
  sleep 1
done
csv=$(out_folder)
case "$csv" in orders-*.csv) ;; *) echo "in the out folder: $csv" >&2; exit 1 ;; esac
printf '%s\n' "get out/$csv $work/po-0547.csv" "rm out/$csv" | user_sftp erp
sed -e 's/PO-0100/PO-0547/' -e 's/9520000000011/9520000000080/' examples/flows/orders-to-csv/fixtures/po-0100.orders.csv | cmp - "$work/po-0547.csv"
[ -z "$(out_folder)" ] || { echo "The ERP could not delete what it took" >&2; exit 1; }
tries=0
until [ "$(query "SELECT state FROM api.messages WHERE file_name LIKE '%po-0547.edi'")" = "delivered" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { echo "globex's order did not reach delivered" >&2; exit 1; }
  sleep 1
done
echo "OK: the ERP took $csv from its out folder, the reference flow's file, and deleted it."
# The synthetic probe (#457), as cron runs it on an installation: an order of its own through the
# intake of the api, the worker, the translator and the connectors, followed until it is
# delivered, and its figures for node_exporter.
echo
echo "The synthetic probe: an order through intake, mapping and delivery (scripts/probe.sh)..."
mkdir -p "$work/metrics"
# Its token as docs/monitoring.md asks for it, to prove that it is enough: the role operator, the
# test environment only (not the admin token of the run).
probe_token=$(printf '%s' '{"name":"e2e-probe","role":"operator","environments":["test"],"expiresInDays":1}' |
  curl --silent --show-error --fail --header "Authorization: Bearer $LIBREDI_ADMIN_TOKEN" \
    --header 'Content-Type: application/json' --data-binary @- "http://127.0.0.1:$E2E_API_PORT/tokens" |
  node -e "let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => console.log(JSON.parse(s).secret))")
LIBREDI_PROBE_URL="http://127.0.0.1:$E2E_API_PORT" LIBREDI_PROBE_TOKEN="$probe_token" \
  scripts/probe.sh --partner 1 --timeout 120 --metrics "$work/metrics"
grep -q '^libredi_probe_success 1$' "$work/metrics/libredi_probe.prom" ||
  { echo "The probe wrote no success for node_exporter" >&2; exit 1; }
# Its CSV leaves the ERP's folder, where the measurements and the chaos test count theirs.
as_root sh -c 'grep -l "PRB-" /w/erp/in/*.csv | xargs -r rm -f'
echo "OK: the synthetic probe was delivered, and its figures are written."

mail_check

# FTP and SFTP servers of the partners, CONTRL both ways, refusals, duplicates, limits, replay and
# production (e2e/pilot.sh).
pilot_check

if [ "${E2E_MEASURE:-}" != "" ]; then
  echo
  echo "Measuring with $E2E_MEASURE orders per run (e2e/measure.sh)..."
  . ./e2e/measure.sh
fi

if [ "${E2E_REPLICAS:-}" != "" ]; then
  . ./e2e/replicas.sh
fi

if [ "${E2E_CHAOS:-}" != "" ]; then
  . ./e2e/chaos.sh
fi

if [ "${E2E_DRILL:-}" != "" ]; then
  . ./e2e/restore-drill.sh
fi

if [ "${E2E_CONSOLE:-}" != "" ]; then
  . ./e2e/console.sh
fi
