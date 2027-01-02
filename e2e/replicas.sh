# shellcheck shell=sh disable=SC2154 # $work, $project and the functions come from scripts/e2e-compose.sh
# Three replicas of the connectors take each file once (#109): sourced by scripts/e2e-compose.sh
# when E2E_REPLICAS is set, after the checks of #114 and #115, with its compose, query, as_root,
# node_image, project and $work. The Go tests of internal/remote prove it against real SFTP and FTP
# servers with three pollers (#461); this proves it with the service itself, three containers of
# the stack sharing one PostgreSQL.
#
#   E2E_REPLICAS=60 scripts/e2e-compose.sh
#
# The connectors scale to three replicas, each its own lease owner (its host name). All three poll
# the partner's folder (partner-drop, every 2 s, under its lease) and take the deliveries to the
# ERP's folder (erp-orders) from the one queue. Distinct fictitious ORDERS are dropped in the
# partner's folder in 12 waves, a second apart, so that the polls of several replicas find files
# (one poll takes every file it finds). While they go through, PostgreSQL's advisory locks are
# sampled every second. Then it checks that:
#   - every order is one message, delivered, and in the ERP's folder once;
#   - the replicas' own metrics, added up, count each file received from the partner's folder once
#     and each delivery to the ERP's folder once. A file two replicas polled would be counted by
#     both, though the api's idempotency would record it once: the counts are what shows it;
#   - more than one replica received files, so the leases did move between them;
#   - no lease of the connectors, an exclusive advisory lock, was ever held by two sessions. Their
#     shared ones say which replicas are there, and each of them holds the same (#914).
# A loop stands for the ERP and takes each CSV as soon as it is there (see e2e/measure.sh for why).

replicas_n=$E2E_REPLICAS
echo
echo "Three connectors replicas, $replicas_n orders dropped in 12 waves (e2e/replicas.sh)..."
compose up --detach --wait --scale connectors=3 connectors >/dev/null 2>&1

# A counter of one endpoint in each connectors replica, one "replica value" line each, read from
# the replica's /metrics (METRICS_PORT, e2e/compose.e2e.yaml) on the stack's database network.
replicas_counted() {
  for replicas_id in $(compose ps --quiet connectors); do
    replicas_host=$(docker inspect --format '{{.Name}}' "$replicas_id" | tr -d /)
    replicas_value=$(docker run --rm --network "${project}_db" "$node_image" node -e "
      fetch('http://$replicas_host:9464/metrics').then((r) => r.text()).then((text) => {
        const lines = text.split('\n').filter((l) => l.startsWith('$1{') && l.includes('endpoint=\"$2\"'));
        console.log(lines.reduce((sum, l) => sum + Number(l.split(' ').pop()), 0));
      }).catch((e) => { console.error(e.message); process.exit(1); })") || return 1
    echo "$replicas_host $replicas_value"
  done
}
replicas_counted libredi_connector_files_received_total partner-drop | sort >"$work/replicas-received-before"
replicas_counted libredi_connector_files_delivered_total erp-orders | sort >"$work/replicas-delivered-before"
[ "$(wc -l <"$work/replicas-received-before")" -eq 3 ] || { echo "Not three connectors replicas" >&2; exit 1; }

# The CSV the earlier checks left in the ERP's folder are not this run's.
mkdir -p "$work/replicas-earlier"
for f in "$work"/erp/in/*.csv; do
  if [ -e "$f" ]; then mv "$f" "$work/replicas-earlier/"; fi
done

replicas_stage="$work/replicas-stage"
replicas_taken="$work/replicas-taken"
mkdir -p "$replicas_stage" "$replicas_taken"
i=0
while [ "$i" -lt "$replicas_n" ]; do
  n=$(printf '8%05d' "$i")
  sed -e "s/IC000101/IC$n/g" -e "s/PO-0100/PO-$n/" examples/flows/orders-to-csv/fixtures/po-0100.edi \
    >"$replicas_stage/po-$n.edi"
  i=$((i + 1))
done
chmod -R a+rwX "$replicas_stage"

rm -f "$work/stop-erp"
(
  k=0
  while [ ! -e "$work/stop-erp" ]; do
    for f in "$work"/erp/in/*.csv; do
      [ -e "$f" ] || continue
      k=$((k + 1))
      mv "$f" "$replicas_taken/$k.csv" 2>/dev/null || true
    done
  done
) &
replicas_erp=$!

replicas_start=$(query "SELECT now()")
(
  wave=0
  for f in "$replicas_stage"/*.edi; do
    mv "$f" "$work/partner/out/"
    wave=$((wave + 1))
    if [ "$wave" -ge $(((replicas_n + 11) / 12)) ]; then
      wave=0
      sleep 1
    fi
  done
) &
replicas_waves=$!

# Every second until every order is in a final state: whether any exclusive advisory lock of the
# connectors (their leases) is held by two sessions.
doubled=0
tries=0
while :; do
  final=$(query "SELECT count(*) FROM api.messages WHERE received_at >= '$replicas_start' AND direction = 'inbound' AND state IN ('delivered', 'failed', 'duplicate', 'acknowledged')")
  [ "$final" -ge "$replicas_n" ] && break
  tries=$((tries + 1))
  [ "$tries" -lt 600 ] || { echo "  Stopped waiting: $final of $replicas_n orders in a final state."; break; }
  twice=$(query "SELECT count(*) FROM (SELECT l.classid, l.objid, l.objsubid FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    WHERE l.locktype = 'advisory' AND l.mode = 'ExclusiveLock' AND l.granted AND a.usename = 'libredi_connectors_login'
    GROUP BY l.classid, l.objid, l.objsubid HAVING count(*) > 1) d")
  doubled=$((doubled + twice))
  sleep 1
done
wait "$replicas_waves" 2>/dev/null || true
sleep 5 # the last deliveries are taken by the ERP loop
touch "$work/stop-erp"
wait "$replicas_erp" 2>/dev/null || true

replicas_ok=1
messages=$(query "SELECT count(*) FROM api.messages WHERE received_at >= '$replicas_start' AND direction = 'inbound'")
delivered=$(query "SELECT count(*) FROM api.messages WHERE received_at >= '$replicas_start' AND direction = 'inbound' AND state = 'delivered'")
echo "  Messages: $messages for $replicas_n orders, $delivered delivered"
[ "$messages" -eq "$replicas_n" ] && [ "$delivered" -eq "$replicas_n" ] || replicas_ok=0

as_root sh -c "cat /w/replicas-taken/*.csv" 2>/dev/null | tr -d '\r' | awk -F';' '$1 ~ /H$/ { sub(/^PO-/, "", $4); print $4 }' | sort >"$work/replicas-orders"
files=$(wc -l <"$work/replicas-orders")
unique=$(sort -u "$work/replicas-orders" | wc -l)
echo "  CSV in the ERP's folder: $files, distinct orders among them: $unique"
[ "$files" -eq "$replicas_n" ] && [ "$unique" -eq "$replicas_n" ] || replicas_ok=0

# What each replica counted during the run: its count now less its count before.
replicas_counted libredi_connector_files_received_total partner-drop | sort >"$work/replicas-received-after"
replicas_counted libredi_connector_files_delivered_total erp-orders | sort >"$work/replicas-delivered-after"
during() { join "$work/replicas-$1-before" "$work/replicas-$1-after" | awk '{ print $1, $3 - $2 }'; }
during received >"$work/replicas-received"
during delivered >"$work/replicas-delivered"
received=$(awk '{ s += $2 } END { print s + 0 }' "$work/replicas-received")
delivered_files=$(awk '{ s += $2 } END { print s + 0 }' "$work/replicas-delivered")
# One replica can take every file: the one that polled an endpoint last comes first for its next poll
# (docs/scaling.md). The deliveries are jobs of a queue, which the replicas share.
senders=$(awk '$2 > 0' "$work/replicas-delivered" | wc -l)
echo "  Received from the partner's folder, by replica: $(awk '{ printf "%s%d", (NR > 1 ? ", " : ""), $2 }' "$work/replicas-received") (total $received)"
echo "  Delivered to the ERP's folder, by replica: $(awk '{ printf "%s%d", (NR > 1 ? ", " : ""), $2 }' "$work/replicas-delivered") (total $delivered_files)"
[ "$received" -eq "$replicas_n" ] || { echo "  POLLED TWICE OR MISSED: $received receptions for $replicas_n files"; replicas_ok=0; }
[ "$delivered_files" -eq "$replicas_n" ] || { echo "  DELIVERED TWICE OR MISSED: $delivered_files deliveries for $replicas_n files"; replicas_ok=0; }
[ "$senders" -ge 2 ] || { echo "  ONE REPLICA DELIVERED EVERY FILE: the others did not take part"; replicas_ok=0; }

echo "  Samples with a lease held by two sessions: $doubled"
[ "$doubled" -eq 0 ] || replicas_ok=0

compose up --detach --wait --scale connectors=1 connectors >/dev/null 2>&1
[ "$replicas_ok" -eq 1 ] || { echo "Replicas: a file was taken twice, or missed (see above)." >&2; exit 1; }
echo "OK: #109, three connectors replicas took each of $replicas_n files once, and delivered each once."
