# shellcheck shell=sh
# shellcheck disable=SC2154 # work, project, compose and the rest come from scripts/e2e-compose.sh
# The load of the pilot (docs/performance.md), on the stack scripts/e2e-compose.sh started: sourced
# by it when E2E_LOAD is set, after the scenarios of e2e/pilot.sh, whose partners and flows it uses.
#
#   E2E_LOAD=600 scripts/e2e-compose.sh                 # ten minutes, at the pace of a working day
#   E2E_LOAD=600 E2E_LOAD_RATE=5 scripts/e2e-compose.sh # a steadier, higher rate
#   E2E_LOAD=600 E2E_LOAD_DESCRIPTIONS=1 scripts/e2e-compose.sh # the largest files of 6,309 small
#                                          # orders each instead of 1,243 of about 42 KB (#720)
#
# 50,000 messages a day, sent in ten hours, are 1.4 files a second: the steady rate. Every minute, a
# burst of 20 a second for 10 seconds comes on top, so that the run sends 4.7 files a second on
# average, and two files of the size limit come in the run. Half are orders
# polled from the two partners' servers (SFTP, FTP over TLS), of 3, 20 and 90 lines, which each ask
# for a CONTRL; half are despatches of the ERP, pushed to those servers, which the partners answer
# with a CONTRL. e2e/load.mjs is the partners and the ERP: it sends, takes, answers and counts. The
# limits of what one partner may send (#398) are raised for the run (scripts/e2e-compose.sh): two
# partners stand for all of them.
#
# Reported, and written to $work/load.md:
#   - files and messages, every one arrived once (the run fails otherwise);
#   - the latency of each step, in percentiles, in the steady minutes and for what came in a burst:
#     waiting for the poll and the intake, in the worker's queue, and the delivery; from the
#     database's times, and the whole way from the sender's folder to the receiver's;
#   - the jobs waiting and the connections of PostgreSQL, seen every second; the growth of the
#     database, of its journal and of the archive, less what an idle stack writes;
#   - the memory and the CPU of each container, against its limits in compose.yaml, seen every few
#     seconds: a shorter peak is not in them.

load_seconds=$E2E_LOAD
load_rate=${E2E_LOAD_RATE:-1.4}
load_burst=${E2E_LOAD_BURST:-20}
load_tag=${E2E_LOAD_TAG:-1}
load_large=${E2E_LOAD_LARGE:-2}
load_report="$work/load.md"
: >"$load_report"
load_say() { printf '%s\n' "$*" | tee -a "$load_report"; }

# One line for each container of Libredi: its service, memory and limit in MiB, CPU in % of a core.
load_stats() {
  # shellcheck disable=SC2046 # one argument for each container
  docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' \
    $(compose ps --quiet postgres api worker translator connectors sftp-gateway mcp web proxy) |
    awk -v prefix="$project-" '
      function mib(text, value, unit) {
        value = text + 0; unit = text; sub(/^[0-9.]+/, "", unit)
        return value * (unit == "GiB" ? 1024 : unit == "KiB" ? 1 / 1024 : unit == "B" ? 1 / 1048576 : 1)
      }
      { name = $1; sub("^" prefix, "", name); sub(/-[0-9]+$/, "", name); cpu = $5; sub(/%$/, "", cpu)
        printf "%s %.1f %.0f %.1f\n", name, mib($2), mib($4), cpu }'
}
load_counters() {
  query "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0') || ' ' || pg_database_size(current_database())
    || ' ' || (SELECT xact_commit FROM pg_stat_database WHERE datname = current_database())"
}
load_archive() { as_root sh -c 'du -sk /w/archive | cut -f1; find /w/archive/objects -type f | wc -l' | tr '\n' ' '; }

echo
echo "The load of the pilot: $load_seconds s at $load_rate files a second, bursts of $load_burst a second (e2e/load.sh)..."
mkdir -p "$work/load/before"
for load_where in pilot/sftp/in pilot/ftp/in erp/pilot/orders erp/ftp/orders; do
  find "$work/$load_where" -maxdepth 1 -type f -exec mv {} "$work/load/before/" \;
done
load_config=$(LOAD="$load_seconds $load_rate $load_burst $load_tag $load_large ${E2E_LOAD_DESCRIPTIONS:-9}" node -e "
  const [seconds, rate, burst, tag, large, descriptions] = process.env.LOAD.split(' ').map(Number);
  console.log(JSON.stringify({
    seconds, rate, burst, burstSeconds: 10, burstEvery: 60, tag: String(tag), lines: [3, 20, 90, 20, 3],
    large: Array.from({ length: large }, (_, i) => ({ at: Math.round(seconds * (i + 1) / (large + 1)), bytes: $pilot_limit, descriptions })),
    partners: [
      { name: 'sftp', gln: '$pilot_gln', out: 'pilot/sftp/out', in: 'pilot/sftp/in', orders: 'erp/pilot/orders', despatch: 'erp/pilot/despatch' },
      { name: 'ftp', gln: '$pilot_ftp_gln', out: 'pilot/ftp/out', in: 'pilot/ftp/in', orders: 'erp/ftp/orders', despatch: 'erp/ftp/despatch' },
    ],
  }));
")
load_stats >"$work/load/rest"
# What the stack writes at rest, for 30 s: taken off the figures of the run.
# shellcheck disable=SC2046 # numbers
set -- $(load_counters)
load_wal0=$1 load_xacts0=$3
sleep 30
# shellcheck disable=SC2046 # numbers
set -- $(load_counters)
load_idle_wal=$((($1 - load_wal0) / 30)) load_idle_xacts=$((($3 - load_xacts0) / 30))
load_start=$(query "SELECT now()")
load_began=$(date +%s)
load_since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
load_deadlocks0=$(query "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
# shellcheck disable=SC2046 # numbers
set -- $(load_counters) $(load_archive)
load_wal0=$1 load_size0=$2 load_xacts0=$3 load_kib0=$4 load_files0=$5

node e2e/load.mjs --work "$work" --config "$load_config" --result "$work/load/result.json" >"$work/load/summary" 2>&1 &
load_pid=$!
: >"$work/load/stats"
: >"$work/load/queues"
(
  while [ -d "$work/load" ]; do
    query "SELECT (SELECT count(*) FROM pgmq.q_messages) || ' ' || (SELECT count(*) FROM pgmq.q_connectors_deliver)
    || ' ' || (SELECT count(*) FROM pgmq.q_worker_events) || ' ' || (SELECT count(*) FROM pg_stat_activity WHERE datname = 'libredi' AND usename LIKE 'libredi\_%')" >>"$work/load/queues"
    sleep 1
  done
) &
load_sampler=$!
while kill -0 "$load_pid" 2>/dev/null; do
  load_stats >>"$work/load/stats"
  sleep 1
done
load_status=0
wait "$load_pid" || load_status=$?
# What is still under way is said below, and fails the run, once the figures are written.
load_wait=180
until pilot_idle || [ "$load_wait" -le 0 ]; do load_wait=$((load_wait - 2)); sleep 2; done
pilot_idle || { load_status=1; echo "  The queues are not empty 3 minutes after the last arrival."; }
sleep 2
# shellcheck disable=SC2046 # numbers
set -- $(load_counters) $(load_archive)
kill "$load_sampler" 2>/dev/null || true
load_took=$(($(date +%s) - load_began))
load_wal=$(($1 - load_wal0 - load_idle_wal * load_took)) load_size=$(($2 - load_size0)) load_xacts=$(($3 - load_xacts0 - load_idle_xacts * load_took))
load_kib=$(($4 - load_kib0)) load_files=$(($5 - load_files0))

load_mine="m.received_at >= '$load_start' AND m.file_name ~ 'load-$load_tag-(order|despatch|large)-'"
load_messages=$(query "SELECT count(*) FROM api.messages m WHERE m.received_at >= '$load_start'")
load_say "## $load_seconds s at $load_rate files a second, bursts of $load_burst a second for 10 s every minute, $load_large files of $pilot_limit bytes"
load_say ""
load_say "- $(cat "$work/load/summary")"
load_say "- Sent in $load_seconds s, $(awk -v n="$(grep -o '^[0-9]*' "$work/load/summary" || echo 0)" -v s="$load_seconds" 'BEGIN { printf "%.1f", n / s }') files a second on average"
load_say "- Messages: $load_messages, $(query "SELECT string_agg(state || ' ' || n, ', ' ORDER BY state) FROM (SELECT m.direction || ' ' || m.state AS state, count(*) AS n FROM api.messages m WHERE m.received_at >= '$load_start' GROUP BY 1) s")"

# One message for each file sent, in its final state: a file taken twice would be a duplicate more.
load_due=$(node -p "JSON.parse(require('node:fs').readFileSync('$work/load/result.json', 'utf8')).messages")
load_odd=$(query "SELECT count(*) FROM api.messages m WHERE m.received_at >= '$load_start'
  AND m.state <> CASE WHEN m.direction = 'outbound' OR m.file_name ~ 'contrl-' THEN 'acknowledged' ELSE 'delivered' END")
if [ "$load_messages" != "$load_due" ] || [ "$load_odd" != 0 ]; then
  load_say "- NOT AS EXPECTED: $load_messages messages for $load_due files, $load_odd of them not in their final state"
  load_status=1
fi

# The steps of each message: when its file was sent and when it arrived, from e2e/load.mjs, and the
# database's times in between. Steady and burst apart; the files of the size limit on their own.
query "COPY (SELECT regexp_replace(m.file_name, '^.*/', ''), extract(epoch FROM m.received_at) * 1000,
    extract(epoch FROM m.recorded_at) * 1000,
    extract(epoch FROM (SELECT min(t.at) FROM api.transitions t WHERE t.message_id = m.id AND t.to_state = 'parsed')) * 1000,
    extract(epoch FROM (SELECT min(t.at) FROM api.transitions t WHERE t.message_id = m.id AND t.to_state = 'mapped')) * 1000,
    extract(epoch FROM (SELECT min(t.at) FROM api.transitions t WHERE t.message_id = m.id AND t.to_state = 'delivered')) * 1000
  FROM api.messages m WHERE $load_mine) TO STDOUT WITH (FORMAT csv)" >"$work/load/steps.csv"
node -e "
  const { readFileSync } = require('node:fs');
  const result = JSON.parse(readFileSync('$work/load/result.json', 'utf8'));
  const steps = new Map(readFileSync('$work/load/steps.csv', 'utf8').trim().split('\n').map((line) => {
    const [file, ...times] = line.split(',');
    return [file, times.map(Number)];
  }));
  const files = new Map();
  for (const s of result.sent) if (!files.has(s.file)) files.set(s.file, { ...s, numbers: 0 });
  const arrived = new Map(result.arrived.map((a) => [a.number, a.at]));
  const end = new Map();
  for (const s of result.sent) end.set(s.file, Math.max(end.get(s.file) ?? 0, arrived.get(s.number) ?? Number.NaN));
  const groups = { 'Steady': [], 'In a burst': [], 'Files of the size limit': [] };
  for (const f of files.values())
    groups[f.kind === 'large' ? 'Files of the size limit' : f.burst ? 'In a burst' : 'Steady'].push(f);
  const at = (list, p) => list.length === 0 ? '-' : (list[Math.max(0, Math.ceil(p * list.length) - 1)] / 1000).toFixed(2);
  const columns = [
    ['Sent to recorded (poll, download, intake)', (f, s) => s[1] - f.at],
    ['Recorded to read (queue)', (f, s) => s[2] - s[1]],
    ['Read to mapped and written', (f, s) => s[3] - s[2]],
    ['Mapped to delivered (queue, transfer)', (f, s) => s[4] - s[3]],
    ['Recorded to delivered', (f, s) => s[4] - s[1]],
    ['Sent to received, the whole way', (f) => end.get(f.file) - f.at],
  ];
  for (const [name, list] of Object.entries(groups)) {
    if (list.length === 0) continue;
    console.log('\n| ' + name + ', ' + list.length + ' files | p50 | p95 | p99 | highest |\n| --- | ---: | ---: | ---: | ---: |');
    for (const [label, of] of columns) {
      const values = list.map((f) => of(f, steps.get(f.file) ?? [])).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
      console.log('| ' + label + ' | ' + [0.5, 0.95, 0.99, 1].map((p) => at(values, p) + ' s').join(' | ') + ' |');
    }
  }
" | tee -a "$load_report"

load_say ""
load_say "- Jobs waiting, at most: $(awk '{ for (i = 1; i <= 3; i++) if ($i > m[i]) m[i] = $i } END { printf "messages %d, connectors_deliver %d, worker_events %d", m[1], m[2], m[3] }' "$work/load/queues"); PostgreSQL connections, at most: $(awk '{ if ($4 > m) m = $4 } END { print m + 0 }' "$work/load/queues")"
load_say "- For each message, CONTRL included: database $(awk -v b="$load_size" -v n="$load_messages" 'BEGIN { printf "%.1f KiB", b / n / 1024 }'), journal (WAL) $(awk -v b="$load_wal" -v n="$load_messages" 'BEGIN { printf "%.1f KiB", b / n / 1024 }'), $(awk -v b="$load_xacts" -v n="$load_messages" 'BEGIN { printf "%.1f", b / n }') transactions; archive, on disk $(awk -v b="$load_kib" -v n="$load_messages" 'BEGIN { printf "%.1f KiB", b / n }') and $(awk -v b="$load_files" -v n="$load_messages" 'BEGIN { printf "%.1f", b / n }') files, the files of the size limit included"
load_deadlocks=$(query "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")
load_say "- Jobs tried again or given up by the worker: $(compose logs --no-color --no-log-prefix --since "$load_since" worker | grep -c '"result":"\(retry\|dead\)"'); PostgreSQL deadlocks: $((load_deadlocks - load_deadlocks0))"
if [ "$load_deadlocks" -gt "$load_deadlocks0" ]; then
  # What PostgreSQL says of each: the two statements that waited for each other.
  echo "  The first deadlocks, as PostgreSQL logs them:"
  compose logs --no-color --no-log-prefix --since "$load_since" postgres | grep -A 12 'deadlock detected' | cut -c1-400 | head -n 60
fi
load_say ""
load_say "| Container | Memory at rest | Highest | Limit | Of its limit | CPU, mean | Highest |"
load_say "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"
awk 'FNR == NR { rest[$1] += $2; next }
  { n[$1]++; cpu[$1] += $4; if ($2 > mem[$1]) mem[$1] = $2; if ($4 > top[$1]) top[$1] = $4; limit[$1] = $3 }
  END { for (k in n) printf "| %s | %.0f MiB | %.0f MiB | %d MiB | %.0f %% | %.0f %% | %.0f %% |\n", k, rest[k], mem[k], limit[k], 100 * mem[k] / limit[k], cpu[k] / n[k], top[k] }' \
  "$work/load/rest" "$work/load/stats" | sort | tee -a "$load_report"
load_restarts=$(compose ps --quiet postgres api worker translator connectors | xargs docker inspect --format '{{.Name}} {{.RestartCount}} {{.State.OOMKilled}}' | awk '$2 > 0 || $3 == "true"')
[ -z "$load_restarts" ] || { load_say ""; load_say "Restarted or out of memory: $load_restarts"; load_status=1; }

if [ "$load_status" -ne 0 ]; then
  node -e "
    const r = JSON.parse(require('node:fs').readFileSync('$work/load/result.json', 'utf8'));
    for (const [k, list] of Object.entries(r.wrong)) if (list.length) console.error(k + ': ' + list.slice(0, 5).join(', '));
  " || true
  pilot_fail "The load did not end as expected"
fi
echo "OK: the load of the pilot: every file arrived once (figures in $load_report)."
