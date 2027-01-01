# shellcheck shell=sh
# shellcheck disable=SC2154 # work, config, api, compose and the rest come from scripts/e2e-compose.sh
# A large configuration (docs/performance.md), on the stack scripts/e2e-compose.sh started: sourced
# by it when E2E_SCALE is set, after the partners and flows of e2e/pilot.sh are there.
#
#   E2E_SCALE=500 scripts/e2e-compose.sh                     # 500 partners, 4 flows each
#   E2E_SCALE=500 E2E_SCALE_FLOWS=8 scripts/e2e-compose.sh   # 4,000 flows
#
# It makes the partners, two endpoints and the flows of each through the api (e2e/scale.mjs), as an
# import would, and the endpoints in the connectors' file, half of them polled. Then it measures:
#   - what the console asks for when it opens a page, before and after;
#   - the start of the connectors with every endpoint, their connections to PostgreSQL, their
#     memory and CPU at rest, polling;
#   - an order of every partner at once, each delivered to its own ERP folder, once;
#   - a flow changed through the api while orders come in: how long until a message runs it, and
#     that no message sent after the change is acknowledged runs the version before it for longer
#     than the minute the worker may keep a flow.

scale_report="$work/scale.md"
: >"$scale_report"
scale_say() { printf '%s\n' "$*" | tee -a "$scale_report"; }
scale_flows=${E2E_SCALE_FLOWS:-4}
scale_run() { LIBREDI_API_TOKEN="$LIBREDI_ADMIN_TOKEN" node e2e/scale.mjs "$@" --partners "$E2E_SCALE"; }
scale_connections() {
  query "SELECT count(*) FROM pg_stat_activity WHERE usename = 'libredi_connectors_login'"
}
scale_rest() {
  sleep 20
  # shellcheck disable=SC2046 # one argument for each container
  docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' $(compose ps --quiet api worker connectors postgres) |
    sed -e "s/^$project-//" -e 's/-[0-9]* / /' | sort | sed 's/^/    /' | tee -a "$scale_report"
}

echo
echo "A large configuration: $E2E_SCALE partners, $((E2E_SCALE * scale_flows)) flows (e2e/scale.sh)..."
scale_say "## $E2E_SCALE partners, $((E2E_SCALE * scale_flows)) flows"
scale_say ""
scale_say "Before:"
scale_say ""
scale_run lists --api "$api" | tee -a "$scale_report"
scale_say ""
scale_in=$(query "SELECT id FROM api.flows WHERE environment_id = 1 AND partner_id = $pilot_partner AND direction = 'inbound'")
scale_out=$(query "SELECT id FROM api.flows WHERE environment_id = 1 AND partner_id = $pilot_partner AND direction = 'outbound'")
scale_run make --api "$api" --flows "$scale_flows" --inbound "$scale_in" --outbound "$scale_out" | tee -a "$scale_report"
scale_say ""
scale_say "After:"
scale_say ""
scale_run lists --api "$api" | tee -a "$scale_report"
scale_say ""

scale_say "- At rest before the endpoints: $(scale_connections) PostgreSQL connections of the connectors"
scale_rest
scale_run endpoints --work "$work" --connectors "$config/connectors/connectors.json"
scale_began=$(date +%s)
compose restart connectors >/dev/null 2>&1
compose up --detach --wait connectors >/dev/null 2>&1 || { echo "The connectors did not start with $E2E_SCALE polled endpoints" >&2; exit 1; }
scale_say "- The connectors with $((E2E_SCALE * 2)) endpoints more, half of them polled every 10 s: ready in $(($(date +%s) - scale_began)) s"
sleep 15
scale_say "- At rest with them: $(scale_connections) PostgreSQL connections of the connectors, of $(query "SHOW max_connections")"
scale_rest
scale_run orders --work "$work" | tee "$work/scale-orders" | tee -a "$scale_report"
grep -q '; 0 partners without exactly one file' "$work/scale-orders" ||
  { echo "An order of a partner was lost, or came twice" >&2; exit 1; }

# A flow changed while its orders come in: one a second, until a message ran the new version.
pilot_flow scale-orders orders-to-csv "$pilot_gln" 'Pilot SFTP'
sed -i 's/Reads an ORDERS message/Changed while orders come in. Reads an ORDERS message/' "$work/pilot/scale-orders/orders.mapping.yaml"
scale_version() {
  query "SELECT max(v.version) FROM api.transitions t JOIN api.messages m ON m.id = t.message_id
    JOIN api.mapping_versions v ON v.id = ANY (t.mapping_version_ids)
    WHERE m.file_name LIKE '%scale-change-%' AND t.to_state = 'mapped'"
}
scale_n=0
scale_changed=""
while [ "$scale_n" -lt 90 ]; do
  scale_n=$((scale_n + 1))
  scale_i=$(printf '%04d' "$scale_n")
  pilot_order "$pilot_gln" "SV$scale_i" "PO-SV-$scale_i"
  pilot_put pilot/sftp/out "scale-change-$scale_i.edi" "$work/pilot/SV$scale_i.edi"
  if [ "$scale_n" = 5 ]; then
    scale_first=$(scale_version)
    libredi flow import "$work/pilot/scale-orders/flow.yaml" --api "$api" --partner 'Sample Pilot Retail' \
      --source pilot-sftp --destination erp-pilot-orders --acknowledgements pilot-sftp >/dev/null
    scale_changed=$(query "SELECT now()")
  fi
  if [ -n "$scale_changed" ] && [ "$(scale_version)" != "$scale_first" ]; then break; fi
  sleep 1
done
scale_last_old=$(query "SELECT coalesce(round(extract(epoch FROM max(t.at) - '$scale_changed'::timestamptz)::numeric, 1), 0)
  FROM api.transitions t JOIN api.messages m ON m.id = t.message_id JOIN api.mapping_versions v ON v.id = ANY (t.mapping_version_ids)
  WHERE m.file_name LIKE '%scale-change-%' AND t.to_state = 'mapped' AND v.version = $scale_first AND t.at > '$scale_changed'")
scale_first_new=$(query "SELECT round(extract(epoch FROM min(t.at) - '$scale_changed'::timestamptz)::numeric, 1)
  FROM api.transitions t JOIN api.messages m ON m.id = t.message_id JOIN api.mapping_versions v ON v.id = ANY (t.mapping_version_ids)
  WHERE m.file_name LIKE '%scale-change-%' AND t.to_state = 'mapped' AND v.version <> $scale_first")
[ -n "$scale_first_new" ] || { echo "No message ran the changed flow within 90 s" >&2; exit 1; }
scale_say "- A flow changed through the api while its orders come in: the first message that ran the change, $scale_first_new s after it; the last that ran the version before, $scale_last_old s after it"
echo "OK: a large configuration: $E2E_SCALE partners and $((E2E_SCALE * scale_flows)) flows (figures in $scale_report)."
