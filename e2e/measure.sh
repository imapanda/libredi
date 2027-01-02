# shellcheck shell=sh disable=SC2154 # $work, $project and the functions come from scripts/e2e-compose.sh
# The measurements of ADR 10, section 7, on the stack scripts/e2e-compose.sh started: sourced by it
# when E2E_MEASURE is set, after the checks of #114 and #115, with its compose, query and $work.
#
#   E2E_MEASURE=200 scripts/e2e-compose.sh           # 200 orders per run, with 1 then 3 workers
#   E2E_MEASURE=200 E2E_WORKERS="1 2 3" scripts/e2e-compose.sh
#   E2E_MEASURE=600 E2E_RATE=20 E2E_WORKERS=1 scripts/e2e-compose.sh # 20 orders a second
#
# For each number of workers: memory of each container at rest, then a batch of distinct fictitious
# ORDERS (the reference flow's, renumbered) dropped at once in the partner's folder; the connectors
# poll it, and each order goes the whole way to a CSV in the ERP's folder. Reported:
#   - throughput, orders per second, from the first received to the last delivered;
#   - latency of each order from received (api.messages.received_at) to delivered (its transition);
#   - PostgreSQL rows written (pg_stat_user_tables), transactions and WAL bytes, per order;
#   - how PostgreSQL holds up: the growth of the database and of the archive per order, and for
#     the busiest tables their dead rows, the share of updates that were HOT, the runs of
#     autovacuum and their size;
#   - the highest memory of each container under load (docker stats, sampled every 2 s).
# Results go to the standard output and to $work/measurements.md.
#
# The worker runs the flows the api stores (#452) and keeps them in memory: the reads of a flow from
# the database (api.worker_flow) are counted for each batch, with PostgreSQL's statistics of
# functions, on for the workers' sessions. After the batches, the translator is measured alone: the
# mapping of the flow, on the trees the batches archived, sent straight to its HTTP endpoint from
# inside the stack, E2E_TRANSLATOR_REQUESTS requests (default 2,000) 1, 4 and 16 at a time.
#
# The worker names each ERP file after its message (orders-<message id>.csv), and the connectors
# never replace a file (a conflict is for a person to look at): a loop stands for the ERP and
# takes each file as soon as it is there. An order delivered onto a file of the same name would
# fail; their number is reported.

measure_report="$work/measurements.md"
: >"$measure_report"
say() { printf '%s\n' "$*" | tee -a "$measure_report"; }

# Memory and CPU of the stack's containers, one "service MiB CPU%" line each, replicas apart.
memory() {
  # shellcheck disable=SC2046 # one argument per container
  docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' $(compose ps --quiet) |
    awk '{ split($2, v, /[A-Za-z]+/); unit = $2; sub(/^[0-9.]+/, "", unit);
            mib = v[1] * (unit == "GiB" ? 1024 : (unit == "KiB" ? 1 / 1024 : 1));
            cpu = $NF; sub(/%$/, "", cpu);
            name = $1; sub(/^'"$project"'-/, "", name); printf "%s %.1f %.0f\n", name, mib, cpu }' | sort
}

counters() {
  query "SELECT (SELECT sum(n_tup_ins + n_tup_upd + n_tup_del) FROM pg_stat_user_tables)
            || ' ' || (SELECT xact_commit FROM pg_stat_database WHERE datname = current_database())
            || ' ' || pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')
            || ' ' || pg_database_size(current_database())"
}

# Calls of api.worker_flow, which the workers' sessions count once track_functions is on for them.
query "ALTER DATABASE libredi SET track_functions = 'all'" >/dev/null
compose restart worker >/dev/null 2>&1
flow_reads() {
  query "SELECT coalesce(sum(calls), 0) FROM pg_stat_user_functions WHERE schemaname = 'api' AND funcname = 'worker_flow'"
}

batch=0
for workers in ${E2E_WORKERS:-1 3}; do
  batch=$((batch + 1))
  say ""
  say "## $workers worker(s), $E2E_MEASURE orders${E2E_RATE:+, $E2E_RATE per second}"
  compose up --detach --wait --scale "worker=$workers" worker >/dev/null 2>&1
  sleep 5
  say ""
  say "At rest, per container: memory (MiB) and CPU (% of one core):"
  memory | sed 's/^/    /' | tee -a "$measure_report"

  # Distinct orders: the interchange reference (UNB, UNZ) and the order number (BGM) of each.
  stage="$work/stage-$batch"
  mkdir -p "$stage"
  i=0
  while [ "$i" -lt "$E2E_MEASURE" ]; do
    n=$(printf '%d%05d' "$batch" "$i")
    sed -e "s/IC000101/IC$n/g" -e "s/PO-0100/PO-$n/" examples/flows/orders-to-csv/fixtures/po-0100.edi \
      >"$stage/po-$n.edi"
    i=$((i + 1))
  done
  chmod -R a+rwX "$stage"

  sleep 2 # statistics of PostgreSQL are flushed about every second
  start=$(query "SELECT now()")
  # shellcheck disable=SC2046 # four numbers
  set -- $(counters)
  rows0=$1 xacts0=$2 wal0=$3 size0=$4
  reads0=$(flow_reads)
  archive0=$(as_root du -sk /w/archive | cut -f1)
  # The ERP, taking each file it receives.
  mkdir -p "$work/erp/taken"
  (
    k=0
    while [ ! -e "$work/stop-erp" ]; do
      for f in "$work"/erp/in/*.csv; do
        [ -e "$f" ] || continue
        k=$((k + 1))
        mv "$f" "$work/erp/taken/$batch-$k.csv" 2>/dev/null || true
      done
    done
  ) &
  erp_pid=$!
  # One rename each into the polled folder (same file system), so no file is read half-written:
  # all at once, or E2E_RATE files a second (a steady load instead of a burst).
  if [ -n "${E2E_RATE:-}" ]; then
    # shellcheck disable=SC2011 # the files are named by this script
    (ls "$stage"/*.edi | xargs -n "$E2E_RATE" sh -c 'mv "$@" "$0"; sleep 1' "$work/partner/out/") &
  else
    mv "$stage"/*.edi "$work/partner/out/"
  fi

  peak="$work/peak-$batch"
  : >"$peak"
  done_count=0
  tries=0
  while [ "$done_count" -lt "$E2E_MEASURE" ]; do
    memory >>"$peak"
    query "SELECT 'queue ' || (SELECT count(*) FROM pgmq.q_messages) || ' ' || (SELECT count(*) FROM pgmq.q_connectors_deliver)" >>"$work/queues-$batch"
    done_count=$(query "SELECT count(*) FROM api.messages WHERE received_at >= '$start' AND state IN ('delivered', 'failed', 'duplicate')")
    tries=$((tries + 1))
    [ "$tries" -lt 600 ] || { say "Stopped waiting after about 20 minutes: $done_count of $E2E_MEASURE done."; break; }
    sleep 2
  done
  sleep 2
  # shellcheck disable=SC2046 # four numbers
  set -- $(counters)
  rows1=$1 xacts1=$2 wal1=$3 size1=$4
  reads1=$(flow_reads)
  archive1=$(as_root du -sk /w/archive | cut -f1)
  touch "$work/stop-erp"
  wait "$erp_pid" || true
  rm -f "$work/stop-erp"

  say ""
  query "SELECT state || coalesce(' (' || (error ->> 'code') || ')', ''), count(*) FROM api.messages WHERE received_at >= '$start' GROUP BY 1 ORDER BY 1" |
    sed 's/^/    states: /' | tee -a "$measure_report"
  query "WITH m AS (
            SELECT m.received_at, t.at AS delivered_at
            FROM api.messages m JOIN api.transitions t ON t.message_id = m.id AND t.to_state = 'delivered'
            WHERE m.received_at >= '$start' AND m.direction = 'inbound')
          SELECT 'orders delivered: ' || count(*) || E'\n'
            || 'throughput: ' || round((count(*) / extract(epoch FROM max(delivered_at) - min(received_at)))::numeric, 2) || ' orders/s' || E'\n'
            || 'latency p50: ' || round(extract(epoch FROM percentile_cont(0.5) WITHIN GROUP (ORDER BY delivered_at - received_at))::numeric, 2) || ' s' || E'\n'
            || 'latency p95: ' || round(extract(epoch FROM percentile_cont(0.95) WITHIN GROUP (ORDER BY delivered_at - received_at))::numeric, 2) || ' s' || E'\n'
            || 'latency max: ' || round(extract(epoch FROM max(delivered_at - received_at))::numeric, 2) || ' s' || E'\n'
            || 'first received to last delivered: ' || round(extract(epoch FROM max(delivered_at) - min(received_at))::numeric, 1) || ' s'
          FROM m" | sed 's/^/    /' | tee -a "$measure_report"
  say "    rows written per order: $(echo "$rows0 $rows1 $E2E_MEASURE" | awk '{ printf "%.1f", ($2 - $1) / $3 }')"
  say "    transactions per order: $(echo "$xacts0 $xacts1 $E2E_MEASURE" | awk '{ printf "%.1f", ($2 - $1) / $3 }')"
  say "    WAL per order: $(echo "$wal0 $wal1 $E2E_MEASURE" | awk '{ printf "%.1f KiB", ($2 - $1) / $3 / 1024 }')"
  say "    flow reads from the database: $((reads1 - reads0)) for $E2E_MEASURE orders (the worker keeps each flow, a minute at most)"
  query "SELECT relname, n_tup_ins, n_tup_upd, n_tup_del FROM pg_stat_user_tables
          WHERE n_tup_ins + n_tup_upd + n_tup_del > 0 ORDER BY n_tup_ins + n_tup_upd + n_tup_del DESC LIMIT 12" |
    sed 's/^/    cumulative rows (table|ins|upd|del): /' | tee -a "$measure_report"
  say "    database growth per order: $(echo "$size0 $size1 $E2E_MEASURE" | awk '{ printf "%.1f KiB", ($2 - $1) / $3 / 1024 }')"
  say "    archive growth per order: $(echo "$archive0 $archive1 $E2E_MEASURE" | awk '{ printf "%.1f KiB", ($2 - $1) / $3 }')"
  query "SELECT schemaname || '.' || relname || ': ' || n_live_tup || ' live, ' || n_dead_tup || ' dead, '
            || CASE WHEN n_tup_upd > 0 THEN round(100.0 * n_tup_hot_upd / n_tup_upd) || ' % of updates HOT, ' ELSE '' END
            || autovacuum_count || ' autovacuums, ' || pg_size_pretty(pg_total_relation_size(relid))
          FROM pg_stat_user_tables WHERE n_tup_ins + n_tup_upd + n_tup_del > 0
          ORDER BY pg_total_relation_size(relid) DESC LIMIT 10" |
    sed 's/^/    table: /' | tee -a "$measure_report"
  say ""
  say "Under load, per container: highest memory (MiB), mean and highest CPU (% of one core):"
  awk '{ n[$1]++; cpu[$1] += $3; if ($2 > mem[$1]) mem[$1] = $2; if ($3 > top[$1]) top[$1] = $3 }
        END { for (k in n) printf "%s %.1f %.0f %.0f\n", k, mem[k], cpu[k] / n[k], top[k] }' "$peak" |
    sort | sed 's/^/    /' | tee -a "$measure_report"
  say "    jobs waiting, highest seen: messages $(awk '{ if ($2 > m) m = $2 } END { print m + 0 }' "$work/queues-$batch"), connectors_deliver $(awk '{ if ($3 > m) m = $3 } END { print m + 0 }' "$work/queues-$batch")"
  query "SELECT 'arrivals (first to last received): ' || round(extract(epoch FROM max(received_at) - min(received_at))::numeric, 1) || ' s' FROM api.messages WHERE received_at >= '$start' AND direction = 'inbound'" |
    sed 's/^/    /' | tee -a "$measure_report"
done

# The translator alone: the mapping of the flow of orders, as the api stores it, on the trees of
# messages the batches archived, from a client in a worker's container (Node.js, fetch), with the
# translator's CPU sampled meanwhile.
mapping=$(query "SELECT v.document FROM api.mapping_versions v JOIN api.mappings m ON m.id = v.mapping_id
  WHERE m.name LIKE 'Distributor orders%' ORDER BY v.version DESC LIMIT 1")
inputs=$(query "SELECT string_agg(sha, ',') FROM (SELECT encode(edifact_sha256, 'hex') AS sha
  FROM api.documents WHERE edifact_sha256 IS NOT NULL LIMIT 500) d")
say ""
say "## The translator alone, ${E2E_TRANSLATOR_REQUESTS:-2000} requests of the mapping of orders"
if [ -z "$mapping" ] || [ -z "$inputs" ]; then
  say "    skipped: no mapping of orders or no archived tree to map"
  mapping=""
fi
# As the api stores it (fixtures included), and as the worker sends it (without its fixtures, which
# the translator does not run).
for run in "stored 1" "stored 4" "stored 16" "sent 16"; do
  [ -n "$mapping" ] || break
  set -- $run
  concurrency=$2
  cpu="$work/translator-cpu-$concurrency"
  : >"$cpu"
  (while [ ! -e "$work/stop-cpu" ]; do memory | awk '$1 ~ /^translator/ { print $3 }' >>"$cpu"; done) &
  sampler=$!
  answer=$(compose exec -T -e MAPPING="$mapping" -e INPUTS="$inputs" -e STRIP="$1" \
    -e REQUESTS="${E2E_TRANSLATOR_REQUESTS:-2000}" -e CONCURRENCY="$concurrency" worker \
    node --input-type=module -e '
      const url = "http://translator:8080/v1/mappings/run";
      const { fixtures, ...rest } = JSON.parse(process.env.MAPPING);
      const mapping = process.env.STRIP === "sent" ? rest : { ...rest, fixtures };
      const inputs = process.env.INPUTS.split(",");
      const total = Number(process.env.REQUESTS);
      const times = [];
      let next = 0;
      let failed = 0;
      const started = performance.now();
      const client = async () => {
        for (let i = next++; i < total; i = next++) {
          const sent = performance.now();
          const answer = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mapping, input: { sha256: inputs[i % inputs.length] } }),
          });
          await answer.arrayBuffer();
          if (answer.status !== 200) failed++;
          times.push(performance.now() - sent);
        }
      };
      await Promise.all(Array.from({ length: Number(process.env.CONCURRENCY) }, client));
      const seconds = (performance.now() - started) / 1000;
      times.sort((a, b) => a - b);
      const at = (p) => times[Math.min(times.length - 1, Math.floor(p * times.length))].toFixed(1);
      console.log(`${(total / seconds).toFixed(0)} requests/s, p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, ${failed} failed`);
    ') || answer="the client failed"  # reported, and the sampler stopped, rather than the script ended
  touch "$work/stop-cpu"
  wait "$sampler" || true
  rm -f "$work/stop-cpu"
  say "    $1, $concurrency at a time: $answer; translator CPU, mean $(awk '{ s += $1; n++ } END { printf "%.0f", n ? s / n : 0 }' "$cpu") %, highest $(awk '{ if ($1 > m) m = $1 } END { print m + 0 }' "$cpu") %"
done
