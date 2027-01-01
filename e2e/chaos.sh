# shellcheck shell=sh disable=SC2154 # $work, $project and the functions come from scripts/e2e-compose.sh
# Chaos on the whole chain (#101), on the stack scripts/e2e-compose.sh started: sourced by it when
# E2E_CHAOS is set, after the checks of #114 and #115, with its compose, query and $work.
#
#   E2E_CHAOS=300 scripts/e2e-compose.sh                  # one run of 300 orders
#   E2E_CHAOS=300 E2E_CHAOS_RUNS=3 scripts/e2e-compose.sh
#
# Each run scales to 5 workers, 3 translators and 2 connectors, drops a burst of distinct
# fictitious ORDERS in the partner's folder, and kills (SIGKILL) a random replica of the worker,
# the translator or the connectors every few seconds while the orders go through, restarting it a
# moment later. Then it checks that:
#   - every order dropped is one message, and every message reached a final state;
#   - every delivered order is in the ERP's folder exactly once (by its order number), and no
#     order is there that was not delivered;
#   - the queues are empty.
# A loop stands for the ERP and takes each CSV as soon as it is there (see e2e/measure.sh for why).

chaos_runs=${E2E_CHAOS_RUNS:-1}
chaos_failed=0
run=0
while [ "$run" -lt "$chaos_runs" ]; do
  run=$((run + 1))
  tag="9$run"
  echo
  echo "Chaos run $run of $chaos_runs: $E2E_CHAOS orders, 5 workers, 3 translators, 2 connectors"
  compose up --detach --wait --scale worker=5 --scale translator=3 --scale connectors=2 \
    worker translator connectors >/dev/null 2>&1

  stage="$work/chaos-$run"
  taken="$work/chaos-taken-$run"
  mkdir -p "$stage" "$taken"
  i=0
  while [ "$i" -lt "$E2E_CHAOS" ]; do
    n=$(printf '%s%05d' "$tag" "$i")
    sed -e "s/IC000101/IC$n/g" -e "s/PO-0100/PO-$n/" examples/flows/orders-to-csv/fixtures/po-0100.edi \
      >"$stage/po-$n.edi"
    i=$((i + 1))
  done
  chmod -R a+rwX "$stage"

  rm -f "$work/stop-erp"
  (
    k=0
    while [ ! -e "$work/stop-erp" ]; do
      for f in "$work"/erp/in/*.csv; do
        [ -e "$f" ] || continue
        k=$((k + 1))
        mv "$f" "$taken/$k.csv" 2>/dev/null || true
      done
    done
  ) &
  erp_pid=$!

  start=$(query "SELECT now()")
  mv "$stage"/*.edi "$work/partner/out/"

  # The kills, until every order is in a final state (or 15 minutes pass).
  kills=0
  tries=0
  while :; do
    done_count=$(query "SELECT count(*) FROM api.messages WHERE received_at >= '$start' AND state IN ('delivered', 'failed', 'duplicate', 'acknowledged')")
    [ "$done_count" -ge "$E2E_CHAOS" ] && break
    tries=$((tries + 1))
    [ "$tries" -lt 900 ] || { echo "Stopped waiting: $done_count of $E2E_CHAOS orders in a final state."; break; }
    if [ "$kills" -lt 60 ]; then
      service=$(printf 'worker\ntranslator\nconnectors\n' | shuf -n 1)
      victim=$(compose ps --quiet "$service" | shuf -n 1)
      if [ -n "$victim" ]; then
        docker kill --signal KILL "$victim" >/dev/null 2>&1 || true
        kills=$((kills + 1))
        echo "  killed a $service replica ($kills)"
        (sleep 1 && docker start "$victim" >/dev/null 2>&1) &
      fi
    fi
    sleep 1
  done
  # Let the deliveries already made be taken, and the restarted replicas finish.
  sleep 10
  touch "$work/stop-erp"
  wait "$erp_pid" 2>/dev/null || true

  echo "  $kills replicas killed. Messages of this run:"
  query "SELECT state || coalesce(' (' || (error ->> 'code') || ')', '') || ': ' || count(*) FROM api.messages WHERE received_at >= '$start' GROUP BY state, error ->> 'code' ORDER BY 1" | sed 's/^/    /'

  ok=1
  messages=$(query "SELECT count(*) FROM api.messages WHERE received_at >= '$start' AND direction = 'inbound'")
  [ "$messages" -eq "$E2E_CHAOS" ] || { echo "  LOST OR DOUBLED AT INTAKE: $messages messages for $E2E_CHAOS orders"; ok=0; }
  pending=$(query "SELECT count(*) FROM api.messages WHERE received_at >= '$start' AND state NOT IN ('delivered', 'failed', 'duplicate', 'acknowledged')")
  [ "$pending" -eq 0 ] || { echo "  NOT FINISHED: $pending messages"; query "SELECT state, count(*) FROM api.messages WHERE received_at >= '$start' AND state NOT IN ('delivered', 'failed', 'duplicate', 'acknowledged') GROUP BY state" | sed 's/^/    /'; ok=0; }
  twice=$(query "SELECT count(*) FROM (SELECT message_id FROM api.transitions t JOIN api.messages m ON m.id = t.message_id WHERE m.received_at >= '$start' GROUP BY message_id, to_state HAVING count(*) > 1) d")
  [ "$twice" -eq 0 ] || { echo "  A STATE ENTERED TWICE by $twice messages"; ok=0; }

  # Each order, by its number: in the ERP's folder or not, against the state of its message
  # (po-<n>.edi was the name of the file dropped, PO-<n> is the order number in the CSV).
  as_root sh -c "cat /w/chaos-taken-$run/*.csv" 2>/dev/null | tr -d '\r' | awk -F';' '$1 ~ /H$/ { sub(/^PO-/, "", $4); print $4 }' | sort >"$work/chaos-orders-$run"
  files=$(wc -l <"$work/chaos-orders-$run")
  sort -u "$work/chaos-orders-$run" >"$work/chaos-unique-$run"
  unique=$(wc -l <"$work/chaos-unique-$run")
  echo "  CSV taken by the ERP: $files, distinct orders among them: $unique"
  [ "$files" -eq "$unique" ] || { echo "  APPLIED TWICE: $((files - unique)) orders in the ERP's folder more than once"; uniq -d "$work/chaos-orders-$run" | head -5 | sed 's/^/    /'; ok=0; }
  query "SELECT substring(file_name from 'po-([0-9]+)') || ' ' || state || coalesce(':' || (error ->> 'code'), '') FROM api.messages WHERE received_at >= '$start' AND direction = 'inbound'" |
    sort >"$work/chaos-states-$run"
  join -a 1 "$work/chaos-states-$run" "$work/chaos-unique-$run" -o 1.1,1.2,2.1 -e '-' | awk '
    $2 == "delivered" && $3 != "-" { ok++ }
    $2 == "delivered" && $3 == "-" { lost++; if (lost <= 5) print "    lost: " $1 }
    $2 != "delivered" && $3 != "-" { marked++; if (marked <= 5) print "    in the folder, but its message is " $2 ": " $1 }
    $2 == "failed:CONFLICT" && $3 == "-" { collided++ }
    END { printf "  delivered and in the folder: %d; refused because a file of the same name was still there (CONFLICT): %d\n", ok, collided
          printf "  DELIVERED BUT NOT IN THE FOLDER: %d; IN THE FOLDER BUT MARKED FAILED: %d\n", lost, marked
          exit (lost + marked > 0) }' || ok=0

  queued=$(query "SELECT (SELECT count(*) FROM pgmq.q_messages) + (SELECT count(*) FROM pgmq.q_worker_events) + (SELECT count(*) FROM pgmq.q_connectors_deliver)")
  [ "$queued" -eq 0 ] || { echo "  JOBS LEFT IN THE QUEUES: $queued"; ok=0; }
  echo "  Dead-letter queues (all runs so far): $(query "SELECT 'messages ' || (SELECT count(*) FROM pgmq.q_messages_dlq) || ', worker_events ' || (SELECT count(*) FROM pgmq.q_worker_events_dlq) || ', connectors_deliver ' || (SELECT count(*) FROM pgmq.q_connectors_deliver_dlq)")"

  if [ "$ok" -eq 1 ]; then
    echo "  Run $run: no order lost, none applied twice."
  else
    chaos_failed=$((chaos_failed + 1))
  fi
done
[ "$chaos_failed" -eq 0 ] || { echo "Chaos: $chaos_failed of $chaos_runs runs found lost or doubled orders." >&2; exit 1; }
echo "OK: #101, $chaos_runs chaos runs, no order lost and none applied twice."
