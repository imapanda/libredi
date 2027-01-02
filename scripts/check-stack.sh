#!/bin/sh
# Says whether a Libredi installation is healthy, in one command: the containers of the stack and
# their health, PostgreSQL and the migrations, the queues (a job that waits, dead letters), the
# messages that need a person (failed, or stuck in a step for an hour), the scheduler of the alert
# sweeps, the api tokens that end soon, the alerts that fire (with compose.monitoring.yaml), and the
# last backup and its check.
# Run it from anywhere; it works on the stack of the folder it belongs to, with that folder's .env
# (its COMPOSE_FILE included). See docs/operations.md#is-my-install-healthy.
#
#   scripts/check-stack.sh [--quiet] [--metrics <folder>] [--backups <folder>] [--services <list>]
#                          [--write-metrics <folder>]
#
# --quiet    print only what needs a person, and nothing when all is well: for cron, which mails
#            what a job prints (*/10 * * * * cd /srv/libredi && scripts/check-stack.sh --quiet).
# --metrics  the folder the scripts write their figures to (backup.sh --metrics); default
#            LIBREDI_METRICS_PATH (of .env), or ./data/metrics, when it exists. The last backup and
#            its last check are read there.
# --backups  a folder of backups of scripts/backup.sh: the newest one's date is read there too.
# --services the services to check, separated by spaces; default every service of the stack (its
#            profiles included). For a stack that runs only some of them on purpose.
# --write-metrics  a folder read by the textfile collector of node_exporter: whether each service
#            runs is written there, for the alerts on those that Prometheus does not ask itself (the
#            SFTP gateway, the proxy, the console).
#
# Exits 0 when nothing needs a person, 1 otherwise, 2 on a wrong option. It changes nothing else, and
# prints counts, states, and names of queues and of api tokens: never a secret or a document value.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
quiet=""
metrics=""
backups=""
only=""
write=""

usage() {
  echo "Usage: scripts/check-stack.sh [--quiet] [--metrics <folder>] [--backups <folder>] [--services <list>] [--write-metrics <folder>]" >&2
  exit 2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --quiet) quiet=1; shift ;;
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    --backups) [ $# -ge 2 ] || usage; backups=$2; shift 2 ;;
    --services) [ $# -ge 2 ] || usage; only=$2; shift 2 ;;
    --write-metrics) [ $# -ge 2 ] || usage; write=$2; shift 2 ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) echo "check-stack: unknown argument $1" >&2; usage ;;
  esac
done

if [ -n "$write" ]; then
  [ -d "$write" ] && [ -w "$write" ] || { echo "check-stack: cannot write in $write" >&2; exit 2; }
  write=$(cd "$write" && pwd)
fi

cd "$repo"
problems=0
section() { [ -n "$quiet" ] || printf '%s\n' "$*"; }
ok() { [ -n "$quiet" ] || printf '  ok       %s\n' "$*"; }
note() { [ -n "$quiet" ] || printf '  note     %s\n' "$*"; }
problem() {
  problems=$((problems + 1))
  printf '  PROBLEM  %s\n' "$*"
}
# A setting of .env: the last line that sets it, without quotes.
setting() {
  sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/"
}
now=$(date +%s)
# "3 h 12 min" from seconds.
duration() {
  if [ "$1" -ge 86400 ]; then
    echo "$(($1 / 86400)) d $(($1 % 86400 / 3600)) h"
  elif [ "$1" -ge 3600 ]; then
    echo "$(($1 / 3600)) h $(($1 % 3600 / 60)) min"
  else
    echo "$(($1 / 60)) min"
  fi
}

# Whether the receiver `heartbeat` of an alertmanager.yml has an integration: a `*_configs` key with
# a list item under it, or a flow list that is not empty. A heuristic on the shapes of YAML that
# the example and its edits take (quoted names, comments), not a YAML parser.
heartbeat_configured() {
  awk '
    /^[[:space:]]*-[[:space:]]*name:[[:space:]]*["'"'"']?heartbeat["'"'"']?[[:space:]]*(#.*)?$/ { inside = 1; next }
    inside && (/^[[:space:]]*-[[:space:]]*name:/ || /^[a-z]/) { inside = 0 }
    inside && /^[[:space:]]*[a-z_]+_configs:[[:space:]]*\[[[:space:]]*[^][:space:]]/ { found = 1 }
    inside && /^[[:space:]]*[a-z_]+_configs:[[:space:]]*(#.*)?$/ { pending = 1; next }
    inside && pending && /^[[:space:]]*#/ { next }
    inside && pending && /^[[:space:]]*-[[:space:]]/ { found = 1 }
    inside && pending && /^[[:space:]]*[a-z_]+:/ && !/^[[:space:]]*-/ { pending = 0 }
    END { exit !found }
  ' "$1"
}

command -v docker >/dev/null 2>&1 || { echo "check-stack: docker is needed" >&2; exit 2; }
# Every call to Docker or PostgreSQL has a time limit: a wedged database must not hang cron.
limit=${CHECK_STACK_TIMEOUT:-20}
compose() { timeout "$limit" docker compose "$@"; }

# 1. The containers: each service of the stack runs and is healthy; the one-shot migrate exited 0.
section "Services"
services=$(compose config --services 2>/dev/null) || {
  problem "docker compose cannot read the stack of $repo (its .env, COMPOSE_FILE)"
  services=""
}
# One line per container: service|state|health|exit code (health is empty without a health check).
# Without that list, each service would pass for one that is not started.
if ! states=$(compose ps --all --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' 2>/dev/null); then
  problem "Docker does not list the containers, or not within ${limit} s: the services are not checked"
  states=""
  services=""
  only=""
elif [ -z "$services" ] && [ "$problems" -eq 0 ]; then
  problem "Compose names no service in $repo: nothing is checked"
fi
# A service started with a profile that .env does not name is checked like the others: Compose lists
# its container, and not its service.
for service in $(printf '%s\n' "$states" | cut -d'|' -f1 | sort -u); do
  ! printf '%s\n' "$services" | grep -qxF -e "$service" || continue
  case "$service" in sftp-gateway) profile=sftp ;; proxy-tls) profile=tls ;; *) profile="" ;; esac
  if [ -n "$profile" ]; then
    problem "$service was started with the profile $profile, which .env does not name: \`docker compose up\` and an upgrade leave it as it is. Set COMPOSE_PROFILES in .env"
    services="$services
$service"
  else
    note "$service has a container and is not in the stack of .env any more: docker compose up --detach --remove-orphans removes it"
  fi
done
checked=$services
[ -z "$only" ] || checked=$only
# `service 1` when all its containers run and are healthy, `service 0` otherwise.
states_of_services=""
for service in $checked; do
  line=$(printf '%s\n' "$states" | awk -F'|' -v s="$service" '$1 == s' | head -n 1)
  replicas=$(printf '%s\n' "$states" | awk -F'|' -v s="$service" '$1 == s' | grep -c . || true)
  state=$(printf '%s\n' "$line" | cut -d'|' -f2)
  health=$(printf '%s\n' "$line" | cut -d'|' -f3)
  code=$(printf '%s\n' "$line" | cut -d'|' -f4)
  if [ "$service" = migrate ]; then
    # Any of its containers: the check of the archive runs in another one of it, for hours.
    if printf '%s\n' "$states" | grep -qx 'migrate|exited||0'; then ok "migrate: the migrations ran"; else
      problem "migrate: ${state:-never ran}${code:+ (exit $code)}: docker compose logs migrate"
    fi
    continue
  fi
  # The replicas that are not running and healthy, and the state of the first of them.
  unwell=$(printf '%s\n' "$states" |
    awk -F'|' -v s="$service" '$1 == s && !($2 == "running" && ($3 == "healthy" || $3 == ""))')
  bad=$(printf '%s\n' "$unwell" | grep -c . || true)
  first=$(printf '%s\n' "$unwell" | head -n 1 | cut -d'|' -f2,3 | sed -e 's/|$//' -e 's/|/, /')
  well=1
  if [ "$replicas" -eq 0 ] || [ "$bad" -gt 0 ]; then well=0; fi
  states_of_services="$states_of_services$service $well
"
  if [ "$replicas" -eq 0 ]; then
    problem "$service: not started: docker compose up --detach --wait"
  elif [ "$bad" -gt 0 ]; then
    problem "$service: $bad of $replicas replicas not healthy ($first): docker compose logs $service"
  else
    ok "$service: $replicas running${health:+, $health}"
  fi
done

# 2. PostgreSQL, through the stack's own container, as its superuser.
section "Database"
# A query, on its argument or, without one, on its input (for \gexec).
psql() {
  # PostgreSQL ends it too: the client that gives up leaves it running.
  bound="SET statement_timeout = '${limit}s';"
  if [ $# -gt 0 ]; then set -- --command="$bound" --command="$1"; else set -- --command="$bound" --file=-; fi
  compose exec -T postgres psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 \
    --quiet --tuples-only --no-align --field-separator=' ' "$@" 2>/dev/null
}
database=""
if compose exec -T postgres pg_isready --username=libredi --dbname=libredi >/dev/null 2>&1; then
  database=1
  migration=$(psql "SELECT coalesce(max(version)::text, 'none') FROM libredi_migrations.applied" || echo "")
  if [ -n "$migration" ] && [ "$migration" != none ]; then
    ok "PostgreSQL answers; latest migration $migration"
  else
    problem "PostgreSQL answers, but no migration was applied: docker compose logs migrate"
  fi
else
  problem "PostgreSQL does not answer within ${limit} s: docker compose logs postgres"
fi

if [ -n "$database" ]; then
  # 3. The queues: a job that can be taken and has waited more than 10 minutes (one that waits for
  # its retry is not counted), and dead letters, which wait for a person.
  section "Queues"
  if queues=$(psql <<'SQL'
SELECT format('SELECT %L, count(*), count(*) FILTER (WHERE vt <= clock_timestamp()), coalesce(extract(epoch FROM clock_timestamp() - min(vt) FILTER (WHERE vt <= clock_timestamp())), 0)::bigint FROM pgmq.%I', queue_name, 'q_' || queue_name) FROM pgmq.meta ORDER BY queue_name \gexec
SQL
  ); then
    stuck=0
    while read -r queue length ready age; do
      [ -n "$queue" ] || continue
      case "$queue" in
        *_dlq)
          if [ "$length" -gt 0 ]; then
            problem "$queue: $length dead letters wait for a person (docs/operations.md#the-dead-letter-queue)"
            stuck=1
          fi
          ;;
        *)
          if [ "$ready" -gt 0 ] && [ "$age" -gt 600 ]; then
            problem "$queue: $ready jobs ready, the oldest waiting for $(duration "$age"): is its consumer running?"
            stuck=1
          fi
          ;;
      esac
    done <<EOF
$queues
EOF
    [ "$stuck" = 1 ] || ok "every queue is drained, and no dead letter waits"
  else
    problem "cannot read the queues (pgmq), or no answer within ${limit} s"
  fi

  # 4. The messages that need a person, by environment, as libredi_messages_failed_unhandled counts
  # them (PgMessageFigures of services/api): a failed one that was replayed does not, its replay
  # carries it on; nor one whose alert was acknowledged, or older than the 9 days the alerts look
  # back; nor any where the saved alert settings turn the alerts on failed messages off.
  section "Messages"
  if figures=$(psql "SELECT e.key,
      count(m.id) FILTER (WHERE m.state = 'failed'
        AND NOT EXISTS (SELECT FROM api.alert_settings a
          WHERE a.environment_id = m.environment_id AND a.settings -> 'failed' = 'false'::jsonb)
        AND m.received_at >= now() - interval '216 hours'
        AND NOT EXISTS (SELECT FROM api.messages r WHERE r.replay_of = m.id)
        AND NOT EXISTS (SELECT FROM api.alert_acknowledgements a
          WHERE a.environment_id = m.environment_id AND a.incident = encode(sha256(convert_to(
            'failed' || chr(10) || m.id || chr(10) || to_char(
              (SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id)
                AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
            'UTF8')), 'hex'))),
      count(m.id) FILTER (WHERE m.state IN ('received', 'parsed', 'validated', 'mapped')
        AND m.updated_at < now() - interval '1 hour')
    FROM api.environments e LEFT JOIN api.messages m ON m.environment_id = e.id
    GROUP BY e.key ORDER BY e.key"); then
    while read -r environment failed stuck; do
      [ -n "$environment" ] || continue
      if [ "$failed" -gt 0 ]; then
        problem "$environment: $failed failed messages wait for a person (the console, Messages, failed)"
      fi
      if [ "$stuck" -gt 0 ]; then
        problem "$environment: $stuck messages stuck in a step for more than an hour"
      fi
      [ "$failed" -gt 0 ] || [ "$stuck" -gt 0 ] || ok "$environment: no failed or stuck message"
    done <<EOF
$figures
EOF
    [ -n "$figures" ] || note "no environment yet"
  else
    problem "cannot read the messages (api.messages), or no answer within ${limit} s"
  fi

  # 5. The scheduler of the worker, which sends the alert sweeps: a schedule long past due means
  # that no worker runs it, and that nobody is told in the app of a failed message.
  section "Scheduler"
  if late=$(psql "SELECT name, round(extract(epoch FROM now() - next_run_at))::bigint FROM worker.schedules WHERE enabled AND next_run_at < now() - interval '5 minutes' ORDER BY name"); then
    if [ -n "$late" ]; then
      printf '%s\n' "$late" | while read -r name late_by; do
        printf '  PROBLEM  %s\n' "schedule $name is $(duration "$late_by") late: is a worker running? docker compose logs worker"
      done
      problems=$((problems + $(printf '%s\n' "$late" | grep -c .)))
    else
      ok "every schedule runs on time (the alert sweeps among them)"
    fi
  else
    problem "cannot read the schedules (worker.schedules), or no answer within ${limit} s"
  fi

  # 6. The api tokens that end soon, or ended in the last week: from then on, the program that uses one is
  # refused. The same ones as the alert LibrediApiTokenExpiring: those made for more than 30 days, and
  # neither revoked nor replaced by a rotation. An admin token made for an assistant manages no token; a
  # database from before migration 0047, which an upgrade is about to change, has none.
  section "API tokens"
  if tokens=$(psql "WITH kept AS (
      SELECT name, role, created_at, expires_at, coalesce((to_jsonb(t) ->> 'assistant')::boolean, false) AS assistant
      FROM api.tokens t WHERE NOT bootstrap AND revoked_at IS NULL
    ), ending AS (
      SELECT extract(epoch FROM expires_at - now())::bigint AS seconds, role, name FROM kept
      WHERE expires_at - created_at > interval '30 days'
        AND expires_at BETWEEN now() - interval '7 days' AND now() + interval '30 days'
      ORDER BY expires_at LIMIT 20)
    SELECT 'admins ' || count(*) FILTER (WHERE role = 'admin' AND NOT assistant AND (expires_at IS NULL OR expires_at > now())) || ' ' || count(*) FROM kept
    UNION ALL
    SELECT 'token ' || seconds || ' ' || role || ' '
      || regexp_replace(name, '[\u0001-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]', '', 'g') FROM ending"); then
    told=""
    while read -r kind figure role name; do
      case "$kind" in
        admins)
          # Here, the third field is how many tokens there are: none yet on a new installation.
          if [ "$figure" -eq 0 ] && [ "$role" -gt 0 ]; then
            problem "no admin token is left: nobody can make a token, nor rotate one. scripts/new-admin-token.sh is the way back (docs/operations.md#api-tokens)"
            told=1
          fi
          ;;
        token)
          told=1
          if [ "$figure" -le 0 ]; then
            problem "the $role token \"$name\" ended $(duration $((-figure))) ago: what uses it is refused. Make another, or revoke it if nothing does (docs/operations.md#api-tokens)"
          elif [ "$figure" -lt $((7 * 86400)) ]; then
            problem "the $role token \"$name\" ends in $(duration "$figure"): rotate it before, or revoke it if nothing uses it (docs/operations.md#api-tokens)"
          else
            note "the $role token \"$name\" ends in $(duration "$figure"): rotate it before (docs/operations.md#api-tokens)"
          fi
          ;;
      esac
    done <<EOF
$tokens
EOF
    [ -n "$told" ] || ok "no api token ends within 30 days"
  else
    problem "cannot read the api tokens (api.tokens), or no answer within ${limit} s"
  fi
fi

# 7. The alerts that fire, when the stack runs compose.monitoring.yaml.
section "Alerts"
if printf '%s\n' "$services" | grep -qx alertmanager; then
  # A configuration still as shipped starts green and sends to nobody (docs/monitoring.md).
  receivers=${LIBREDI_CONFIG_PATH:-$(setting LIBREDI_CONFIG_PATH)}
  receivers=${receivers:-./config}/alertmanager/alertmanager.yml
  if [ ! -r "$receivers" ]; then
    note "cannot read $receivers: its receivers are not checked"
  else
    # Not the comments: the example's own say example.com.
    if grep -v '^[[:space:]]*#' "$receivers" | grep -q 'example\.com'; then
      problem "$receivers still sends to example.com: no alert reaches you (docs/monitoring.md#receivers)"
    fi
    if ! heartbeat_configured "$receivers"; then
      problem "the heartbeat receiver of $receivers is empty: nothing outside notices when this machine stops"
    fi
  fi
  if firing=$(compose exec -T alertmanager amtool alert query --alertmanager.url=http://127.0.0.1:9093 \
    --output=simple 2>/dev/null); then
    # It always fires, so that its absence shows: no rule is loaded, or none reaches Alertmanager.
    watchdog=1
    printf '%s\n' "$firing" | grep -q '^LibrediWatchdog[[:space:]]' || {
      watchdog=""
      problem "the watchdog, which always fires, is not there (a minute after a start, it is): Prometheus loads no rule, or cannot reach Alertmanager, so no alert can fire: docker compose logs prometheus"
    }
    firing=$(printf '%s\n' "$firing" | sed 1d | grep -v -e '^[[:space:]]*$' -e '^LibrediWatchdog[[:space:]]' || true)
    if [ -n "$firing" ]; then
      printf '%s\n' "$firing" | while read -r alert rest; do
        printf '  PROBLEM  %s\n' "alert $alert fires since ${rest%% *}"
      done
      problems=$((problems + $(printf '%s\n' "$firing" | grep -c .)))
    elif [ -n "$watchdog" ]; then
      ok "no alert fires"
    fi
  else
    problem "Alertmanager does not answer: docker compose logs alertmanager"
  fi
else
  note "no compose.monitoring.yaml: nothing tells you of an outage (docs/monitoring.md)"
fi

# 8. The backups: the time the scripts wrote with --metrics, and the newest folder of --backups.
section "Backups"
if [ -z "$metrics" ]; then
  metrics=${LIBREDI_METRICS_PATH:-$(setting LIBREDI_METRICS_PATH)}
  metrics=${metrics:-./data/metrics}
  [ -d "$metrics" ] || metrics=""
fi
figure() {
  [ -n "$metrics" ] || return 0
  # A time in seconds, written as an integer or with decimals: never in exponent form.
  cat "$metrics"/*.prom 2>/dev/null | sed -n "s/^$1 \([0-9][0-9]*\)\(\.[0-9]*\)\{0,1\}\$/\1/p" | head -n 1
}
last=$(figure libredi_backup_last_success_timestamp_seconds)
if [ -n "$backups" ]; then
  newest=$(find "$backups" -mindepth 2 -maxdepth 2 -name backup.txt 2>/dev/null | while read -r file; do
    # Without a date, `date` would say today.
    made=$(sed -n 's/^created: //p' "$file" | head -n 1)
    [ -z "$made" ] || date -d "$made" +%s 2>/dev/null || true
  done | sort -n | tail -n 1)
  if [ -n "$newest" ] && { [ -z "$last" ] || [ "$newest" -gt "$last" ]; }; then last=$newest; fi
fi
if [ -z "$last" ]; then
  problem "no backup is known: schedule scripts/backup.sh with --metrics, or give --backups (docs/backup.md#schedule)"
elif [ $((now - last)) -gt $((26 * 3600)) ]; then
  problem "the last backup is $(duration $((now - last))) old (docs/backup.md)"
else
  ok "the last backup is $(duration $((now - last))) old"
fi
verified=$(figure libredi_backup_last_verified_timestamp_seconds)
if [ -z "$verified" ]; then
  note "no check of a backup is known (scripts/verify-backup.sh --metrics, docs/backup.md#verify)"
elif [ $((now - verified)) -gt $((8 * 24 * 3600)) ]; then
  problem "the last check of a backup is $(duration $((now - verified))) old: run scripts/verify-backup.sh"
else
  ok "a backup was restored and checked $(duration $((now - verified))) ago"
fi
# The check of every week takes the newest backup it finds: an old one means that none arrives there.
checked_made=$(figure libredi_backup_last_verified_created_timestamp_seconds)
if [ -n "$checked_made" ] && [ $((now - checked_made)) -gt $((9 * 24 * 3600)) ]; then
  problem "the last backup that was checked was made $(duration $((now - checked_made))) ago: do newer ones still arrive where it is checked? (docs/backup.md#verify)"
fi

# When no service was looked at, the file of the last time stays, and the time in it grows old.
if [ -n "$write" ] && [ -n "$states_of_services" ]; then
  temporary=$(mktemp "$write/.libredi_stack.prom.XXXXXX")
  {
    echo "# HELP libredi_stack_service_up 1 when every container of a service runs and is healthy, as scripts/check-stack.sh saw it."
    echo "# TYPE libredi_stack_service_up gauge"
    printf '%s' "$states_of_services" | while read -r service well; do
      echo "libredi_stack_service_up{service=\"$service\"} $well"
    done
    echo "# HELP libredi_stack_check_timestamp_seconds When scripts/check-stack.sh last looked at the services."
    echo "# TYPE libredi_stack_check_timestamp_seconds gauge"
    echo "libredi_stack_check_timestamp_seconds $now"
  } >"$temporary"
  chmod 0644 "$temporary"
  mv "$temporary" "$write/libredi_stack.prom"
fi

if [ "$problems" -gt 0 ]; then
  [ -n "$quiet" ] || echo
  echo "$problems problems need a person"
  exit 1
fi
[ -n "$quiet" ] || { echo; echo "OK: nothing needs a person"; }
