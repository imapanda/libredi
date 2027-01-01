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
#     that none runs the version before once a minute has passed, the longest the worker keeps one.

scale_report="$work/scale.md"
: >"$scale_report"
scale_say() { printf '%s\n' "$*" | tee -a "$scale_report"; }
scale_flows=${E2E_SCALE_FLOWS:-4}
# scale_run <command> ...: what it prints goes to the report; a failure ends the run.
scale_run() {
  LIBREDI_API_TOKEN="$LIBREDI_ADMIN_TOKEN" node e2e/scale.mjs "$@" --partners "$E2E_SCALE" >"$work/scale-step" ||
    { cat "$work/scale-step" >&2; echo "scale.mjs $1 failed" >&2; exit 1; }
  tee -a "$scale_report" <"$work/scale-step"
}
scale_connections() {
  query "SELECT count(*) FROM pg_stat_activity WHERE usename = 'libredi_connectors_login'"
}
# The mean of ten looks, about 2 s apart: two polls of every endpoint.
scale_rest() {
  sleep 20
  : >"$work/scale-stats"
  for scale_look in 1 2 3 4 5 6 7 8 9 10; do
    # shellcheck disable=SC2046 # one argument for each container
    docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' $(compose ps --quiet api worker connectors postgres) >>"$work/scale-stats"
  done
  awk -v looks="$scale_look" -v prefix="$project-" '{ name = $1; sub("^" prefix, "", name); sub(/-[0-9]+$/, "", name); mem[name] = $2; cpu[name] += $5 }
    END { for (k in cpu) printf "    %s: %s, %.1f %% of a core on average\n", k, mem[k], cpu[k] / looks }' "$work/scale-stats" | sort | tee -a "$scale_report"
}

echo
echo "A large configuration: $E2E_SCALE partners, $((E2E_SCALE * scale_flows)) flows (e2e/scale.sh)..."
scale_say "## $E2E_SCALE partners, $((E2E_SCALE * scale_flows)) flows"
scale_say ""
scale_say "Before:"
scale_say ""
scale_run lists --api "$api"
scale_say ""
scale_in=$(query "SELECT id FROM api.flows WHERE environment_id = 1 AND partner_id = $pilot_partner AND direction = 'inbound'")
scale_out=$(query "SELECT id FROM api.flows WHERE environment_id = 1 AND partner_id = $pilot_partner AND direction = 'outbound'")
scale_run make --api "$api" --flows "$scale_flows" --inbound "$scale_in" --outbound "$scale_out"
scale_say ""
scale_say "After:"
scale_say ""
scale_run lists --api "$api"
scale_say ""

scale_say "- At rest before the endpoints: $(scale_connections) PostgreSQL connections of the connectors"
scale_rest
scale_run endpoints --work "$work" --connectors "$config/connectors/connectors.json"
compose stop connectors >/dev/null 2>&1
scale_began=$(date +%s)
compose up --detach --wait connectors >/dev/null 2>&1 || { echo "The connectors did not start with $E2E_SCALE polled endpoints" >&2; exit 1; }
scale_say "- The connectors with $((E2E_SCALE * 2)) endpoints more, half of them polled every 10 s: ready in $(($(date +%s) - scale_began)) s"
sleep 15
scale_say "- At rest with them: $(scale_connections) PostgreSQL connections of the connectors, of $(query "SHOW max_connections")"
scale_rest
scale_run orders --work "$work"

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
  if [ -z "$scale_changed" ] && [ -n "$(scale_version)" ]; then
    # Once an order ran the version there is: the one before the change.
    scale_first=$(scale_version)
    scale_changed=$(query "SELECT now()")
    libredi flow import "$work/pilot/scale-orders/flow.yaml" --api "$api" --partner 'Sample Pilot Retail' \
      --source pilot-sftp --destination erp-pilot-orders --acknowledgements pilot-sftp >/dev/null
  fi
  if [ -n "$scale_changed" ]; then
    # A few orders more once one ran the change: none may go back.
    [ "$(scale_version)" = "$scale_first" ] || scale_after=$((${scale_after:-0} + 1))
    [ "${scale_after:-0}" -lt 5 ] || break
  fi
  sleep 1
done
# Its last orders too, which are nobody else's to count.
scale_done() {
  [ "$(query "SELECT count(*) FROM api.messages WHERE file_name LIKE '%scale-change-%' AND state = 'delivered'")" = "$scale_n" ] && pilot_idle
}
pilot_until 120 "the orders of the changed flow delivered" scale_done
scale_last_old=$(query "SELECT coalesce(round(extract(epoch FROM max(t.at) - '$scale_changed'::timestamptz)::numeric, 1), 0)
  FROM api.transitions t JOIN api.messages m ON m.id = t.message_id JOIN api.mapping_versions v ON v.id = ANY (t.mapping_version_ids)
  WHERE m.file_name LIKE '%scale-change-%' AND t.to_state = 'mapped' AND v.version = $scale_first AND t.at > '$scale_changed'")
scale_first_new=$(query "SELECT round(extract(epoch FROM min(t.at) - '$scale_changed'::timestamptz)::numeric, 1)
  FROM api.transitions t JOIN api.messages m ON m.id = t.message_id JOIN api.mapping_versions v ON v.id = ANY (t.mapping_version_ids)
  WHERE m.file_name LIKE '%scale-change-%' AND t.to_state = 'mapped' AND v.version <> $scale_first")
[ -n "$scale_first_new" ] || { echo "No message ran the changed flow within 90 s" >&2; exit 1; }
awk -v last="$scale_last_old" 'BEGIN { exit !(last <= 61) }' ||
  { echo "A message still ran the flow as it was $scale_last_old s after it changed" >&2; exit 1; }
scale_say "- A flow changed through the api while its orders come in: the first message that ran the change, $scale_first_new s after it; the last that ran the version before, $scale_last_old s after it"
echo "OK: a large configuration: $E2E_SCALE partners and $((E2E_SCALE * scale_flows)) flows (figures in $scale_report)."
