#!/bin/sh
# End to end over AS2, on the Compose stack with compose.as2.yaml (#168).
#
# A partner with an AS2 station of its own (tools/as2-partner, which shares no code with the gateway)
# is set up through the api, as an admin does: its endpoint, its certificate, and ours with its
# private key. Then:
#
#   1. it sends a fictitious ORDERS to the address of the installation (the proxy, /as2), and gets a
#      signed receipt with the MIC of what it sent; the order becomes the CSV of the reference flow
#      in the ERP's folder. Once with a receipt in the answer, once with one that comes later, which
#      the connectors carry to the partner;
#   2. a despatch CSV from the ERP becomes a DESADV at the partner's station, and the message says
#      delivered with the partner's receipt. Once with each kind of receipt;
#   3. the gateway, killed, is back by itself and takes the next message;
#   4. the gateway has no way out: neither the Internet nor the partner answers it.
#
#   scripts/test-as2.sh             # runs, checks, and removes the stack, its volumes and its images
#   E2E_KEEP=1 scripts/test-as2.sh  # leaves it running
#
# Needs docker compose, go, node, curl, jq and openssl. Fictitious data, and keys made for the run.
set -eu

cd "$(dirname "$0")/.."
repo=$(pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/libredi-as2.XXXXXX")
project="${E2E_PROJECT:-libredi-as2}"
compose() {
  docker compose -p "$project" -f compose.yaml -f compose.as2.yaml -f e2e/compose.as2.yaml \
    --project-directory "$repo" "$@"
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- logs (the run failed)" >&2
    compose logs --no-color --tail 40 as2-gateway connectors worker api proxy partner >&2 || true
  fi
  if [ "${E2E_KEEP:-}" = "" ]; then
    compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
    docker image rm "$project-as2-gateway" >/dev/null 2>&1 || true # it has a name, which "local" leaves
    rm -rf "$work"
  else
    echo "Left running as project $project; files in $work"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { echo "FAIL: $*" >&2; exit 1; }
# wait_for SECONDS WHAT COMMAND...: until the command succeeds.
wait_for() {
  left=$1 what=$2
  shift 2
  until "$@" >/dev/null 2>&1; do
    left=$((left - 1))
    [ "$left" -gt 0 ] || fail "$what: not in time"
    sleep 1
  done
}

random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
free_port() { node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"; }
export POSTGRES_PASSWORD LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD LIBREDI_CONNECTORS_DB_PASSWORD
POSTGRES_PASSWORD=$(random)
LIBREDI_API_DB_PASSWORD=$(random)
LIBREDI_WORKER_DB_PASSWORD=$(random)
LIBREDI_CONNECTORS_DB_PASSWORD=$(random)
export LIBREDI_ADMIN_TOKEN
LIBREDI_ADMIN_TOKEN="libredi_$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')_$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)"
# The sealing key of the run: the api seals our private key to it, the connectors open it.
export LIBREDI_SEAL_PRIVATE_KEYS LIBREDI_SEAL_PUBLIC_KEY=""
LIBREDI_SEAL_PRIVATE_KEYS="e2e-1:$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
export LIBREDI_UID LIBREDI_GID
LIBREDI_UID=$(id -u)
LIBREDI_GID=$(id -g)
export LIBREDI_ARCHIVE_PATH="$work/archive" LIBREDI_CONFIG_PATH="$work/config" LIBREDI_AS2_PATH="$work/as2"
export E2E_DIR="$work" E2E_API_PORT LIBREDI_PORT
E2E_API_PORT=$(free_port)
LIBREDI_PORT=$(free_port)
# What an operator sets (docs/as2-gateway.md). The partner calls the proxy by its name here.
export COMPOSE_PROFILES=as2 LIBREDI_AS2_PUBLIC_URL=http://proxy LIBREDI_HOSTS="localhost 127.0.0.1 proxy"

mkdir -p "$work/archive" "$work/as2" "$work/erp/in" "$work/erp/out" "$work/station" "$work/received" \
  "$work/config/connectors" "$work/config/secrets" "$work/config/registries" "$work/config/alerts" "$work/config/retention"
chmod 700 "$work/as2"
cat >"$work/config/connectors/connectors.json" <<'JSON'
{
  "database": { "env": "LIBREDI_DATABASE_URL" },
  "archiveDir": "/var/lib/libredi/archive",
  "intake": {
    "url": "http://api:8080",
    "token": { "env": "LIBREDI_CONNECTORS_API_TOKEN" },
    "environment": "test"
  },
  "deliver": { "queue": "connectors_deliver", "concurrency": 2 },
  "egress": { "allow": ["partner"] },
  "endpoints": [
    { "name": "erp-orders", "kind": "folder", "folder": { "dir": "/srv/erp/in" } },
    { "name": "erp-despatch", "kind": "folder", "folder": { "dir": "/srv/erp/out", "pattern": "*.csv" }, "poll": { "interval": "2s" } }
  ]
}
JSON
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  corpusRegistries.forEach((registry, i) => writeFileSync('$work/config/registries/' + i + '.json', JSON.stringify(registry)));
"
# The certificates of the run: ours, and the partner's.
for name in libredi acme; do
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=$name AS2 test only" \
    -keyout "$work/station/$name.key" -out "$work/station/$name.pem" 2>/dev/null
done
(cd tools/as2-partner && CGO_ENABLED=0 go build -o "$work/station/as2-partner" .)

compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
echo "Building and starting the stack..."
compose build --quiet migrate api worker translator connectors proxy as2-gateway
# It prints the line of .env.
LIBREDI_SEAL_PUBLIC_KEY=$(compose run --rm --no-deps -T connectors seal-public-key | sed -n 's/^LIBREDI_SEAL_PUBLIC_KEY=//p')
[ -n "$LIBREDI_SEAL_PUBLIC_KEY" ] || fail "no public sealing key"
compose up --detach --wait postgres
compose run --rm --no-deps migrate
compose exec -T postgres psql --quiet --output=/dev/null --username=libredi --dbname=libredi --set ON_ERROR_STOP=1 <<'SQL'
INSERT INTO api.partners (environment_id, name) VALUES (1, 'Sample Retail');
INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
  VALUES (1, 1, 'gln', '14', '9520000000011');
INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES
  (1, NULL, 'erp-despatch', 'local-folder'), (1, NULL, 'erp-orders', 'local-folder');
INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width)
  VALUES (1, 1, 'interchange', 901, 'IC', 6);
SELECT setval('api.configuration_ids', greatest(
  (SELECT last_value FROM api.configuration_ids), (SELECT max(id) FROM api.endpoints)));
SQL
compose up --detach --wait api worker translator connectors as2-gateway
# Without the console and the MCP server, which the proxy waits for otherwise.
compose up --detach --wait --no-deps proxy partner

api() { # api METHOD PATH [BODY]
  curl --silent --show-error --fail-with-body --request "$1" "http://127.0.0.1:$E2E_API_PORT$2" \
    --header "Authorization: Bearer $LIBREDI_ADMIN_TOKEN" --header 'Content-Type: application/json' \
    ${3:+--data-binary "$3"}
}
libredi() { LIBREDI_API_TOKEN="$LIBREDI_ADMIN_TOKEN" node packages/cli/src/main.ts "$@"; }

echo "Setting the partner up through the api..."
endpoint=$(api POST /environments/test/endpoints '{
  "partnerId": "1", "name": "retail-as2", "kind": "as2",
  "settings": { "url": "http://partner:8080/", "receiptUrl": "http://partner:8081/", "allowHttp": true,
                "as2From": "LIBREDI", "as2To": "ACME", "receipt": "sync" }
}' | jq -r .id)
api POST /environments/test/as2-certificates \
  "$(jq -n --rawfile c "$work/station/acme.pem" '{as2Id: "ACME", certificate: $c}')" >/dev/null
added=$(api POST /environments/test/as2-certificates \
  "$(jq -n --rawfile c "$work/station/libredi.pem" --rawfile k "$work/station/libredi.key" \
    '{as2Id: "LIBREDI", certificate: $c, privateKey: $k}')")
case "$added" in *PRIVATE*) fail "the api answered with the private key" ;; esac
libredi flow import examples/flows/orders-to-csv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
  --partner 'Sample Retail' --source retail-as2 --destination erp-orders
libredi flow import examples/flows/csv-to-desadv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
  --partner 'Sample Retail' --source erp-despatch --destination retail-as2

# station PATH: a request to the partner's station, which sends on demand.
station() { compose exec -T partner wget -q -O - --post-data= "http://127.0.0.1:8082/send?partner=LIBREDI&file=$1"; }
orders=/flows/orders-to-csv/fixtures/po-0100.edi
# Each checks the receipt's signature and its MIC itself, and says so by an empty error.
taken() { station "$1" | tee "$work/answer" | jq -e 'select(.error == "") | .disposition | test("processed$")'; }
taken_later() { station "$1&async=1" | tee "$work/answer" | jq -e '.error == ""'; }
erp_files() { find "$work/erp/in" -name 'orders-*.csv' | wc -l; }

echo "The partner sends an ORDERS, with a receipt in the answer..."
# The gateway takes the partner once the connectors have given it the new configuration.
wait_for 90 "a message of the partner taken" taken "$orders"
echo "  its receipt: $(jq -c '{disposition}' "$work/answer")"
some_orders() { [ "$(erp_files)" -ge 1 ]; }
wait_for 90 "the order in the ERP's folder" some_orders
for file in "$work"/erp/in/orders-*.csv; do
  cmp "$file" examples/flows/orders-to-csv/fixtures/po-0100.orders.csv || fail "the ERP has another order than the partner's"
done

echo "...and with a receipt that comes later, through the connectors."
taken_later "$orders" >/dev/null || fail "no asynchronous receipt: $(cat "$work/answer")"

messages() { api GET "/messages?environment=test&limit=50"; }
# proven N: N messages to the partner are delivered, and the api shows a receipt for each: the partner's
# signed answer, with the digest of what it received.
proven() {
  messages | jq -r '.items[] | select(.direction == "outbound" and .state == "delivered") | .id' >"$work/delivered"
  count=0
  while read -r id; do
    api GET "/messages/$id/history" </dev/null | jq -e '[.outputs[].files[].receipt] | length == 1 and
      all(.[]; .kind == "as2-mdn" and (.mic | test(", *sha-256$")) and (.disposition | test("processed$")))' >/dev/null &&
      count=$((count + 1))
  done <"$work/delivered"
  [ "$count" -eq "$1" ]
}
received() { find "$work/received" -type f | wc -l | grep -qx "$1"; }
# The station says each request it gets: whether the last message asked for a receipt that comes later.
asked_later() {
  compose logs --no-color --no-log-prefix partner | grep '"event":"request"' | tail -n 1 | jq -r .asyncMdn
}

echo "The ERP gives a despatch, the partner answers with a receipt..."
cp examples/flows/csv-to-desadv/fixtures/des-0001.csv "$work/erp/out/despatch-1.csv"
wait_for 120 "the despatch delivered, with its receipt" proven 1
received 1 || fail "the partner's station has $(find "$work/received" -type f | wc -l) files, not 1"
grep -rqE 'UNH\+[^+]+\+DESADV:' "$work/received" || fail "what the partner has is no DESADV"
grep -rq 'DES-0001' "$work/received" || fail "the partner has another despatch than the ERP's"
[ "$(asked_later)" = false ] || fail "the first message asked for a receipt that comes later"

echo "...then with one that comes later, to /as2/receipts."
configuration() { compose exec -T as2-gateway cat /run/as2/current; }
first=$(configuration)
api PATCH "/environments/test/endpoints/$endpoint" '{
  "settings": { "url": "http://partner:8080/", "receiptUrl": "http://partner:8081/", "allowHttp": true,
                "as2From": "LIBREDI", "as2To": "ACME", "receipt": "async", "compress": true }
}' >/dev/null
changed() { [ "$(configuration)" != "$first" ]; }
wait_for 60 "a new configuration from the connectors" changed
handed_over() { compose logs --no-color --no-log-prefix as2-gateway | grep -qF "configuration $(configuration) handed over"; }
wait_for 60 "the new configuration in the gateway" handed_over
sleep 10 # OpenAS2 looks at its files every 5 seconds
sed 's/DES-0001/DES-0002/g' examples/flows/csv-to-desadv/fixtures/des-0001.csv >"$work/erp/out/despatch-2.csv"
wait_for 120 "the second despatch delivered, with its receipt" proven 2
received 2 || fail "the partner's station has $(find "$work/received" -type f | wc -l) files, not 2"
grep -rq 'DES-0002' "$work/received" || fail "the partner does not have the second despatch"
# It has one address for such a receipt: the installation's, /as2/receipts (e2e/compose.as2.yaml).
[ "$(asked_later)" = true ] || fail "the second message did not ask for a receipt that comes later"

echo "The gateway has no way out."
compose exec -T as2-gateway sh -c 'wget -q -T 5 -O /dev/null http://partner:8080/' 2>/dev/null &&
  fail "the gateway reaches the partner by itself"
compose exec -T as2-gateway sh -c 'wget -q -T 5 -O /dev/null http://1.1.1.1/' 2>/dev/null &&
  fail "the gateway reaches the Internet"

echo "The gateway is killed, and starts again by itself..."
before=$(erp_files)
container=$(compose ps --quiet as2-gateway)
docker exec "$container" sh -c 'kill -9 $(pidof java)' || true
wait_for 90 "a message taken after the gateway was killed" taken "$orders"
[ "$(docker inspect --format '{{.RestartCount}}' "$container")" -ge 1 ] || fail "the gateway was not restarted"
echo "  $before orders before, $(messages | jq '.items | length') messages in all."

echo "OK: messages and receipts of both kinds, both ways, over AS2."
