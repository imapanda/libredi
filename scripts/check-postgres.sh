#!/bin/sh
# Says how PostgreSQL itself is doing: connections, long transactions, transaction ids left before
# wraparound, WAL and replication slots, deadlocks, the size of each database, and the length and
# age of every pgmq queue, dead-letter queues included. Quiet while all is well, so that it runs
# from cron every minute, which mails what it prints (docs/operations.md#postgresql):
#
#   scripts/check-postgres.sh [--metrics <folder>] [--verbose]
#
# --metrics  a folder read by the textfile collector of node_exporter: the figures are written
#            there, for the alerts and the dashboard of infra/observability (job libredi-host).
# --verbose  also prints the figures when all is well.
#
# The queries run inside the container of PostgreSQL, as its superuser over the local socket: no
# role, password or port to add. Exits 1 when a figure is past its threshold (below), 2 when
# PostgreSQL does not answer (then the metrics say libredi_postgres_up 0) or a query fails.
# COMPOSE_PROJECT_NAME selects another project.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
metrics=""
verbose=""

usage() {
  echo "Usage: scripts/check-postgres.sh [--metrics <folder>] [--verbose]" >&2
  exit 2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    --verbose) verbose=1; shift ;;
    -h | --help) usage ;;
    *) echo "check-postgres: unknown argument $1" >&2; usage ;;
  esac
done
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || { echo "check-postgres: cannot write in $metrics" >&2; exit 2; }
fi

# Thresholds, the same as the alerts of infra/observability/prometheus/alerts.yml.
connections_ratio=80        # percent of the connections a client may open
transaction_seconds=900     # a transaction running for 15 minutes holds locks and blocks vacuum
idle_seconds=300            # a session idle in a transaction for 5 minutes, the same
xid_age=1000000000          # half of the 2^31 transaction ids before wraparound
queue_seconds=600           # the oldest job of a queue, as LibrediQueueStuck

work=$(mktemp)
trap 'rm -f "$work" "$work".*' EXIT

# Runs SQL inside the container of PostgreSQL; what it prints goes to $1, its errors to $1.err.
# From the folder of the stack, as its operator runs Compose (.env gives it its files and project).
psql_into() {
  (cd "$repo" && docker compose exec -T postgres psql --username=libredi \
    --dbname=libredi --set=ON_ERROR_STOP=1 --quiet --tuples-only --no-align) >"$1" 2>"$1.err"
}
up=1
status=0
if ! echo "SELECT 1;" | psql_into "$work.ping"; then
  echo "check-postgres: PostgreSQL does not answer: $(tail -n 1 "$work.ping.err")" >&2
  up=0
  status=2
fi

# One line per figure: `name{labels} value`, the names of the metrics without libredi_postgres_.
# Every label value is a name of PostgreSQL, with its quotes and backslashes removed. A query that
# fails says so (exit 2) without making PostgreSQL look down.
if [ "$up" -eq 1 ] && ! psql_into "$work.server" <<'SQL'; then
SELECT 'connections_used ' || count(*) FROM pg_stat_activity WHERE backend_type = 'client backend';
SELECT 'connections_max ' || (current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int);
SELECT format('connections{state="%s"} %s', translate(coalesce(state, 'unknown'), '"\', ''), count(*))
  FROM pg_stat_activity WHERE backend_type = 'client backend' GROUP BY state;
-- Not the dump of scripts/backup.sh, one transaction that a large database makes long every night:
-- LibrediBackupMissing says when it does not end.
SELECT 'longest_transaction_seconds ' || coalesce(round(max(extract(epoch FROM now() - xact_start))), 0)
  FROM pg_stat_activity
  WHERE backend_type = 'client backend' AND state NOT LIKE 'idle%' AND pid <> pg_backend_pid()
    AND application_name <> 'pg_dump';
SELECT 'longest_idle_in_transaction_seconds ' || coalesce(round(max(extract(epoch FROM now() - state_change))), 0)
  FROM pg_stat_activity WHERE state LIKE 'idle in transaction%';
SELECT 'xid_age ' || max(age(datfrozenxid)) FROM pg_database;
-- The size of a database dropped meanwhile is an error, which would lose every figure: it is asked for
-- only while the database is there, which pg_describe_object sees as of now, not as of the query.
SELECT format('database_size_bytes{database="%s"} %s', translate(datname, '"\', ''), size)
  FROM (
    SELECT datname, CASE WHEN pg_describe_object('pg_database'::regclass, oid, 0) IS NOT NULL
        THEN pg_database_size(oid) END AS size
      FROM pg_database WHERE NOT datistemplate
  ) AS sizes
  WHERE size IS NOT NULL;
SELECT format('deadlocks_total{database="%s"} %s', translate(datname, '"\', ''), deadlocks)
  FROM pg_stat_database WHERE datname IS NOT NULL AND datname NOT LIKE 'template%';
SELECT 'wal_bytes ' || coalesce(sum(size), 0) FROM pg_ls_waldir();
SELECT 'replication_slots_inactive ' || count(*) FILTER (WHERE NOT active) FROM pg_replication_slots;
SQL
  echo "check-postgres: cannot read the figures of PostgreSQL: $(tail -n 1 "$work.server.err")" >&2
  status=2
fi
# The queues, apart: before the first migration there is no pgmq to read. Their age is how long the
# job that has been ready the longest has waited to be taken (vt is when it was ready), not the
# oldest_msg_age_sec of pgmq, since it was sent: a job tried again every few minutes while a
# partner's server is down is old, and waits for no consumer.
if [ "$up" -eq 1 ] && ! psql_into "$work.queues" <<'SQL'; then
SELECT format('queue_length{queue="%s"} %s', queue_name, queue_length) FROM pgmq.metrics_all();
SELECT format('queue_oldest_message_age_seconds{queue="%s"} %s', queue_name,
    (xpath('/row/seconds/text()', query_to_xml(format(
      'SELECT coalesce(round(extract(epoch FROM clock_timestamp() - min(vt))), 0) AS seconds
        FROM pgmq.%I WHERE vt <= clock_timestamp()', 'q_' || queue_name), false, true, '')))[1])
  FROM pgmq.list_queues();
SQL
  echo "check-postgres: cannot read the queues: $(tail -n 1 "$work.queues.err")" >&2
  status=2
fi
# The interchanges the worker recorded as received already in the last hour, by environment
# (#556): a partner that sends again, or whose control references start again. Apart: before
# migration 0031 there is nothing to count. The transitions are found by their time (BRIN).
if [ "$up" -eq 1 ] && ! psql_into "$work.messages" <<'SQL'; then
SELECT format('duplicate_interchanges_last_hour{environment="%s"} %s', translate(e.key, '"\', ''),
    count(d.id))
  FROM api.environments e
  LEFT JOIN (
    SELECT t.id, m.environment_id
    FROM api.transitions t JOIN api.messages m ON m.id = t.message_id
    WHERE t.at > now() - interval '1 hour' AND t.to_state = 'duplicate'
      AND t.detail ->> 'duplicate' = 'interchange'
  ) d ON d.environment_id = e.id
  GROUP BY e.key;
SQL
  echo "check-postgres: cannot count the interchanges received again: $(tail -n 1 "$work.messages.err")" >&2
  status=2
fi
# Only lines shaped like a figure: a warning of docker compose must not reach the metrics.
cat "$work.server" "$work.queues" "$work.messages" 2>/dev/null |
  grep -E '^[a-z_]+(\{[a-z_]+="[^"\\]*"\})? -?[0-9]+(\.[0-9]+)?$' >"$work" || true
# A figure, or 0 when it is missing (its query failed, which was said).
value() {
  figure=$(sed -n "s/^$1 //p" "$work" | head -n 1)
  echo "${figure:-0}"
}

# Past a threshold: exit 1, unless a query failed already (exit 2).
say_status() { [ "$status" -ne 0 ] || status=1; }
say() {
  echo "check-postgres: WARNING: $*" >&2
  say_status
}
if [ "$up" -eq 1 ]; then
  used=$(value connections_used)
  max=$(value connections_max)
  [ "$max" -gt 0 ] || max=1
  [ "$((used * 100))" -lt "$((max * connections_ratio))" ] ||
    say "$used connections of $max: past $connections_ratio %"
  longest=$(value longest_transaction_seconds)
  [ "$longest" -lt "$transaction_seconds" ] ||
    say "a transaction has run for $longest s: it holds its locks and stops vacuum (pg_stat_activity)"
  idle=$(value longest_idle_in_transaction_seconds)
  [ "$idle" -lt "$idle_seconds" ] ||
    say "a session has been idle in a transaction for $idle s (pg_stat_activity)"
  age=$(value xid_age)
  [ "$age" -lt "$xid_age" ] ||
    say "transaction ids are $age old: past half of the way to wraparound, vacuum must catch up"
  slots=$(value replication_slots_inactive)
  [ "$slots" -eq 0 ] ||
    say "$slots inactive replication slots keep every WAL file: drop the ones no replica uses"
  sed -n 's/^queue_length{queue="\(.*_dlq\)"} \([1-9][0-9]*\)$/\1 \2/p' "$work" |
    while read -r queue length; do
      echo "check-postgres: WARNING: $length jobs in the dead-letter queue $queue (docs/operations.md#the-dead-letter-queue)" >&2
    done
  [ -z "$(sed -n 's/^queue_length{queue=".*_dlq"} [1-9].*/x/p' "$work")" ] || say_status
  sed -n 's/^queue_oldest_message_age_seconds{queue="\(.*\)"} \([0-9]*\).*$/\1 \2/p' "$work" |
    grep -v '_dlq ' |
    while read -r queue seconds; do
      [ "$seconds" -lt "$queue_seconds" ] ||
        echo "check-postgres: WARNING: the oldest job of $queue has waited $seconds s (docs/operations.md#a-queue-that-does-not-drain)" >&2
    done
  [ -z "$(grep -v '_dlq"' "$work" |
    sed -n 's/^queue_oldest_message_age_seconds{queue=".*"} \([0-9]*\).*$/\1/p' |
    awk -v limit="$queue_seconds" '$1 >= limit')" ] || say_status
  if [ -n "$verbose" ] && [ "$status" -eq 0 ]; then
    echo "check-postgres: $used connections of $max, longest transaction $longest s, idle in a transaction $idle s, transaction ids $age old"
    sed -n 's/^queue_length{queue="\(.*\)"} \(.*\)$/check-postgres: queue \1: \2 jobs/p' "$work"
  fi
fi

# What a figure means, as contracts/metrics/metrics.json says.
help_of() {
  case "$1" in
    connections) echo "Client connections to PostgreSQL, by state." ;;
    connections_max) echo "Connections PostgreSQL gives its clients, those of superusers apart." ;;
    connections_used) echo "Client connections to PostgreSQL." ;;
    database_size_bytes) echo "Size of each database." ;;
    deadlocks_total) echo "Deadlocks PostgreSQL broke, by database." ;;
    duplicate_interchanges_last_hour) echo "Files of the last hour not processed: their interchanges were received already." ;;
    longest_idle_in_transaction_seconds) echo "How long a session has been idle in a transaction, at most." ;;
    longest_transaction_seconds) echo "How long the longest transaction of a client has run, the dump of the backup apart." ;;
    queue_length) echo "Jobs in each queue of pgmq, dead-letter queues included, whether they are ready or not." ;;
    queue_oldest_message_age_seconds) echo "How long the job of a queue that has been ready the longest has waited to be taken; 0 when none is ready." ;;
    replication_slots_inactive) echo "Replication slots that no replica reads: each keeps every WAL file." ;;
    wal_bytes) echo "Size of the write-ahead log." ;;
    xid_age) echo "Age of the oldest transaction id not frozen, in transactions: writes stop at 2 billion." ;;
  esac
}
if [ -n "$metrics" ]; then
  temporary=$(mktemp "$metrics/.libredi_postgres.prom.XXXXXX")
  {
    # One family after the other, as the text format of Prometheus wants them.
    sed 's/[{ ].*//' "$work" | sort -u | while read -r family; do
      echo "# HELP libredi_postgres_$family $(help_of "$family")"
      echo "# TYPE libredi_postgres_$family $(case "$family" in *_total) echo counter ;; *) echo gauge ;; esac)"
      grep "^${family}[{ ]" "$work" | sed 's/^/libredi_postgres_/'
    done
    echo "# HELP libredi_postgres_up 1 when scripts/check-postgres.sh could query PostgreSQL."
    echo "# TYPE libredi_postgres_up gauge"
    echo "libredi_postgres_up $up"
    echo "# HELP libredi_postgres_check_timestamp_seconds When scripts/check-postgres.sh last ran."
    echo "# TYPE libredi_postgres_check_timestamp_seconds gauge"
    echo "libredi_postgres_check_timestamp_seconds $(date +%s)"
  } >"$temporary"
  chmod 0644 "$temporary"
  mv "$temporary" "$metrics/libredi_postgres.prom"
fi
exit "$status"
