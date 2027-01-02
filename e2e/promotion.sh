# shellcheck shell=sh disable=SC2154 # $work, $project and the functions come from scripts/e2e-compose.sh
# Sourced by scripts/e2e-compose.sh, once its flows run in test (#452): the flow of orders, created
# through the api, is promoted to production; a new version of its mapping is imported in test.
# Test runs that draft, production the promoted version only; promoted in turn, the new version
# runs in production from the next message, without a restart. The messages come in through the
# api's intake, and what each ran with is read from api.transitions. Fictitious data only.

echo
echo "Promoting the flow of orders to production..."
api="http://127.0.0.1:$E2E_API_PORT"
call() {
  curl --silent --show-error --fail-with-body --header "Authorization: Bearer $LIBREDI_ADMIN_TOKEN" "$@"
}
post() { call --header 'content-type: application/json' --data "$2" "$api/$1"; }
# A field of the JSON on standard input: `field flow.id`.
field() {
  node -e "
    let text = '';
    process.stdin.on('data', (d) => { text += d; });
    process.stdin.on('end', () => {
      const value = '$1'.split('.').reduce((v, k) => v?.[k], JSON.parse(text));
      if (value === undefined) { console.error('no $1 in ' + text); process.exit(1); }
      console.log(value);
    });
  "
}
orders_flow=$(call "$api/environments/test/flows" |
  node -e "process.stdin.on('data', (d) => console.log(JSON.parse(d).items.find((f) => f.messageType === 'ORDERS').id))")

# Production has the endpoints of the flow, by their names; the partner comes with the promotion.
post environments/production/endpoints '{"name":"sftp-gateway","kind":"sftp-folder"}' >/dev/null
post environments/production/endpoints '{"name":"erp-orders","kind":"local-folder"}' >/dev/null
# The promotion names the report it follows, by its digest.
promote() {
  reviewed=$(post "environments/test/flows/$orders_flow/promotion/check" '{}' | field digest)
  post "environments/test/flows/$orders_flow/promotion" "{\"reviewed\":\"$reviewed\"}"
}
promoted=$(promote)
production_flow=$(printf '%s' "$promoted" | field flow.id)
production_partner=$(printf '%s' "$promoted" | field flow.partnerId)
echo "Flow $orders_flow of test is flow $production_flow of production."

# The ids of the versions of the mapping of orders.
version_id() {
  query "SELECT v.id FROM api.mapping_versions v JOIN api.mappings m ON m.id = v.mapping_id
    WHERE m.name LIKE 'Distributor orders%' AND v.version = $1"
}
v1=$(version_id 1)
[ "$(query "SELECT status FROM api.mapping_versions WHERE id = $v1")" = "promoted" ] ||
  { echo "Version 1 of the mapping was not frozen by the promotion" >&2; exit 1; }

# A new version of the mapping in test: the same mapping, described anew.
cp -r examples/flows/orders-to-csv "$work/orders-v2"
node -e "
  const { readFileSync, writeFileSync } = require('node:fs');
  const path = '$work/orders-v2/orders.mapping.yaml';
  writeFileSync(path, readFileSync(path, 'utf8').replace('Reads an ORDERS message', 'Revised. Reads an ORDERS message'));
"
libredi flow import "$work/orders-v2/flow.yaml" --api "$api" \
  --partner 'Sample Retail' --source sftp-gateway --destination erp-orders
v2=$(version_id 2)
[ "$(query "SELECT status FROM api.mapping_versions WHERE id = $v2")" = "draft" ] ||
  { echo "Version 2 of the mapping is not a draft" >&2; exit 1; }

# An order through the api's intake, renumbered so that it is no duplicate; prints its id.
send() {
  sed -e "s/IC000101/$2/g" -e "s/PO-0100/PO-$2/" examples/flows/orders-to-csv/fixtures/po-0100.edi >"$work/$2.edi"
  call --header 'content-type: application/octet-stream' --data-binary "@$work/$2.edi" \
    "$api/messages?environment=$1&partnerId=$3&fileName=$2.edi" | field id
}
# The versions the message was mapped with, once the worker is done with it.
mapped_with() {
  tries=0
  until [ -n "$(query "SELECT 1 FROM api.messages WHERE id = '$1' AND state IN ('mapped', 'delivered', 'failed')")" ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo "Message $1 was not mapped" >&2; query "SELECT state, error FROM api.messages WHERE id = '$1'" >&2; exit 1; }
    sleep 1
  done
  query "SELECT coalesce(array_to_string(mapping_version_ids, ','), '') FROM api.transitions
    WHERE message_id = '$1' AND to_state = 'mapped'"
}

in_test=$(send test IC000201 1)
in_production=$(send production IC000202 "$production_partner")
[ "$(mapped_with "$in_test")" = "$v2" ] ||
  { echo "Test did not run the draft version 2 ($v2)" >&2; exit 1; }
[ "$(mapped_with "$in_production")" = "$v1" ] ||
  { echo "Production did not run the promoted version 1 ($v1) only" >&2; exit 1; }
echo "Test runs the draft version 2; production runs the promoted version 1 only."

promote >/dev/null
[ "$(query "SELECT status FROM api.mapping_versions WHERE id = $v2")" = "promoted" ] ||
  { echo "Version 2 of the mapping was not frozen by the second promotion" >&2; exit 1; }
after=$(send production IC000203 "$production_partner")
[ "$(mapped_with "$after")" = "$v2" ] ||
  { echo "Production did not run version 2 once it was promoted" >&2; exit 1; }
echo "OK: #452, a flow created through the api and promoted runs in production with its promoted versions only, and a new version from the next message once it is promoted."
