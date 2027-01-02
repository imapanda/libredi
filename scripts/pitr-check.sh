#!/bin/sh
# Says whether point-in-time recovery works (docs/point-in-time-recovery.md): how old the end of the
# archived log is, how much of the log waits on the disk of the database, whether a part of it was
# given up, how old the last base backup is, and the room left in the repository. Quiet while all is
# well, so that it runs from cron every minute, which mails what it prints:
#
#   scripts/pitr-check.sh [--metrics <folder>] [--verbose]
#
# --metrics  a folder read by the textfile collector of node_exporter: the figures are written there,
#            for the alerts of infra/observability (group libredi-pitr).
# --verbose  also prints the figures when all is well.
#
# First, it writes one empty transaction to the log and closes the file of the log that is open. So:
# - the age of the archived log is that of the protection, however quiet the gateway is;
# - there is always a transaction after the time a recovery is asked to stop at, without which
#   PostgreSQL refuses it;
# - the log is closed every minute in the first minutes after a start of PostgreSQL too. Its own
#   archive_timeout is not: its checkpointer, started while the database still recovers, sleeps for
#   checkpoint_timeout (5 minutes) before it looks at it (measured, and in checkpointer.c of 18).
#
# Exits 1 when a figure is past its threshold (the same as the alerts), 2 when PostgreSQL does not
# answer or does not archive.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
metrics=""
verbose=""

usage() {
  echo "Usage: scripts/pitr-check.sh [--metrics <folder>] [--verbose]" >&2
  exit 2
}
while [ $# -gt 0 ]; do
  case "$1" in
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    --verbose) verbose=1; shift ;;
    -h | --help) usage ;;
    *) echo "pitr-check: unknown argument $1" >&2; usage ;;
  esac
done
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || { echo "pitr-check: cannot write in $metrics" >&2; exit 2; }
fi

# Thresholds, the same as the alerts of infra/observability/prometheus/alerts.yml.
archived_seconds=300   # the end of the archived log is 5 minutes old: five times archive_timeout
base_seconds=93600     # no base backup for 26 hours, as LibrediBackupMissing
full_percent=85        # the volume of the repository

work=$(mktemp)
temporary=""
trap 'rm -f "$work" "$work".*; [ -z "$temporary" ] || rm -f "$temporary"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# In the container of PostgreSQL, which sees the log, the repository and the mark of a gap. Each
# line is `name value`. A repository on a network folder that hangs must not hang cron with it.
status=0
if ! (cd "$repo" && timeout 50 docker compose exec -T postgres bash -s) >"$work" 2>"$work.err" <<'CHECK'; then
set -euo pipefail
repository=/var/lib/libredi/pitr
gap=/var/lib/postgresql/pitr-gap
sql() { psql --username=libredi --dbname=libredi --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 --command="$1" </dev/null; }
[[ $(sql "SHOW archive_mode") == on ]] || { echo "PostgreSQL does not archive its log: compose.pitr.yaml is not in COMPOSE_FILE" >&2; exit 1; }
# A run that the last one still holds up, on a repository that hangs, would only add to it.
exec 8>/tmp/pitr-check.lock
flock -n 8 || { echo "the last check still runs: does the repository hang?" >&2; exit 1; }
sql "SELECT pg_current_xact_id()" >/dev/null
closed=$(sql "SELECT pg_walfile_name(pg_switch_wal())")
system=$(sql "SELECT system_identifier FROM pg_control_system()")
# A few seconds for it to be archived: the figures are then those of now.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [[ ! -e $repository/$system/wal/$closed.zst.age ]] || break
  sleep 0.5
done
now=$(date +%s)
# From the repository itself, not from what PostgreSQL believes it archived: the newest file of the
# log by the time it was written, unless a clock that was put back made it later than now. None: 0.
newest=$(find "$repository/$system/wal" -maxdepth 1 -name '*.zst.age' -exec stat -c %Y {} + 2>/dev/null |
  awk -v now="$now" '$1 <= now && $1 > newest { newest = $1 } END { print newest + 0 }') || newest=0
echo "archived_timestamp_seconds ${newest:-0}"
ready=$(find "$PGDATA/pg_wal/archive_status" -name '*.ready' | wc -l)
echo "waiting_files $ready"
echo "waiting_bytes $(find "$PGDATA/pg_wal/archive_status" -name '*.ready' | sed 's|/archive_status/|/|; s|\.ready$||' | xargs -r stat -c %s 2>/dev/null | awk '{ n += $1 } END { printf "%d", n }')"
# The newest base backup that is whole and that a recovery to now can start from, by the time it
# ended; then the log from there to now, which must have every file.
timeline=$(sql "SELECT timeline_id FROM pg_control_checkpoint()")
wal=/usr/local/lib/libredi/pitr-wal.sh
ended=0
hole=0
while read -r base; do
  text="$repository/$system/base/$base/base.txt"
  [[ -s $repository/$system/base/$base/base.tar.zst.age && -s $repository/$system/base/$base/SHA256SUMS ]] || continue
  bash "$wal" on "$system" "$timeline" "$(sed -n 's/^timeline=//p' "$text")" "$(sed -n 's/^stop=//p' "$text")" || continue
  ended=$(sed -n 's/^ended=//p' "$text")
  missing=$(bash "$wal" chain "$system" "$timeline" "$(sed -n 's/^start_wal=//p' "$text")" | tail -n 1) || hole=1
  ((hole == 0)) || echo "the log since the base backup $base lacks $missing" >&2
  break
done < <(find "$repository/$system/base" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*Z' 2>/dev/null | sed 's|.*/||' | sort -r)
echo "base_timestamp_seconds ${ended:-0}"
if [[ -s $gap || -s $gap.before ]]; then hole=1; fi
echo "gap $hole"
echo "repository_used_percent $(df -Pk "$repository" | awk 'NR == 2 && $3 + $4 > 0 { printf "%d", 100 * $3 / ($3 + $4) }')"
if [[ $(stat -c %d "$repository") == $(stat -c %d "$PGDATA") ]]; then echo "same_volume 1"; else echo "same_volume 0"; fi
echo "recipients $(sha256sum </etc/libredi/pitr-recipients.txt | cut -d' ' -f1)"
echo "checked_timestamp_seconds $now"
CHECK
  reason=$(tail -n 1 "$work.err")
  echo "pitr-check: ${reason:-no answer in 50 s: does the repository hang?}" >&2
  status=2
fi
# The keys the log is encrypted to are those of the file as it was when the container was made: Docker
# mounts the file itself, and an editor, or a script, that puts a new one in its place leaves the old.
recipients=${LIBREDI_PITR_RECIPIENTS:-$(sed -n 's/^LIBREDI_PITR_RECIPIENTS=//p' "$repo/.env" 2>/dev/null |
  tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
case "$recipients" in /*) ;; *) recipients="$repo/$recipients" ;; esac
seen=$(sed -n 's/^recipients \([0-9a-f]\{64\}\)$/\1/p' "$work")
current=1
[ -z "$seen" ] || [ "$seen" = "$(sha256sum <"$recipients" 2>/dev/null | cut -d' ' -f1)" ] || current=0
# Only lines shaped like a figure: a warning of docker compose must not reach the metrics.
grep -E '^[a-z_]+ [0-9]+$' "$work" >"$work.figures" || true
value() {
  figure=$(sed -n "s/^$1 //p" "$work.figures" | head -n 1)
  echo "${figure:-0}"
}
say() {
  echo "pitr-check: WARNING: $*" >&2
  [ "$status" -ne 0 ] || status=1
}
if [ "$status" -eq 0 ]; then
  now=$(value checked_timestamp_seconds)
  archived=$(value archived_timestamp_seconds)
  [ "$((now - archived))" -lt "$archived_seconds" ] ||
    say "the archived log ends $([ "$archived" -gt 0 ] && echo "$((now - archived)) s ago" || echo "nowhere that can be seen: the repository is gone, or nothing was ever archived"), and $(value waiting_files) files wait on the disk of the database: is the repository full, or its rights changed? (docker compose logs postgres)"
  [ "$(value gap)" -eq 0 ] ||
    say "a part of the log was given up, or is missing ($(grep -h "^the log since" "$work.err" || echo "docker compose exec postgres cat /var/lib/postgresql/pitr-gap")): no recovery can go past it. Make room, then run scripts/pitr-base.sh, which starts again"
  base=$(value base_timestamp_seconds)
  [ "$((now - base))" -lt "$base_seconds" ] ||
    say "$([ "$base" -gt 0 ] && echo "the last base backup is $(((now - base) / 3600)) hours old" || echo "there is no base backup: nothing can be recovered yet"): run scripts/pitr-base.sh"
  [ "$(value repository_used_percent)" -lt "$full_percent" ] ||
    say "the volume of the repository is $(value repository_used_percent) % full: keep fewer base backups (pitr-base.sh --keep), or make it larger"
  [ "$(value same_volume)" -eq 0 ] ||
    say "the repository is on the same volume as the database: both are lost together. Put LIBREDI_PITR_PATH on another disk"
  [ "$current" -eq 1 ] ||
    say "the log is still encrypted to the keys of before: $recipients was replaced since PostgreSQL started. docker compose up --detach --force-recreate --no-deps postgres, then scripts/pitr-base.sh"
  [ -z "$verbose" ] || sed 's/^/pitr-check: /' "$work.figures"
fi

if [ -n "$metrics" ]; then
  temporary=$(mktemp "$metrics/.libredi_pitr.prom.XXXXXX")
  {
    metric() {
      echo "# HELP $1 $2"
      echo "# TYPE $1 gauge"
      echo "$1 $3"
    }
    metric libredi_pitr_up "Whether PostgreSQL answered scripts/pitr-check.sh and archives its log." "$([ "$status" -eq 2 ] && echo 0 || echo 1)"
    if [ "$status" -ne 2 ]; then
      metric libredi_pitr_archived_timestamp_seconds "When the newest file of the write-ahead log reached the repository." "$(value archived_timestamp_seconds)"
      metric libredi_pitr_waiting_files "Files of the write-ahead log that wait on the disk of the database to be archived." "$(value waiting_files)"
      metric libredi_pitr_waiting_bytes "Their size." "$(value waiting_bytes)"
      metric libredi_pitr_gap "1 when a part of the log was given up or is missing, until the next base backup." "$(value gap)"
      metric libredi_pitr_base_timestamp_seconds "When the newest base backup of this database ended." "$(value base_timestamp_seconds)"
      metric libredi_pitr_repository_used_ratio "How full the volume of the repository is." "$(awk -v p="$(value repository_used_percent)" 'BEGIN { printf "%.2f", p / 100 }')"
      metric libredi_pitr_recipients_current "0 when the recipients file was replaced since PostgreSQL started: the log is encrypted to the keys of before." "$current"
      metric libredi_pitr_same_volume "1 when the repository is on the volume of the database." "$(value same_volume)"
    fi
    metric libredi_pitr_checked_timestamp_seconds "When scripts/pitr-check.sh last ran." "$(date +%s)"
  } >"$temporary"
  chmod 0644 "$temporary"
  mv "$temporary" "$metrics/libredi_pitr.prom"
fi
exit "$status"
