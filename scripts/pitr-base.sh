#!/bin/sh
# Takes a base backup for point-in-time recovery (docs/point-in-time-recovery.md): a copy of the
# files of the whole PostgreSQL cluster (every database and role), made by pg_basebackup while it
# runs, compressed and encrypted with age inside its container, into the repository that
# compose.pitr.yaml mounts. A recovery starts from one, and replays the log archived since. Then it
# removes the base backups past --keep, and the log older than the oldest one kept.
#
#   scripts/pitr-base.sh (--sign-key <file> | --unsigned) [--keep <n>] [--metrics <folder>]
#   scripts/pitr-base.sh --prune --keep <n>
#
# --sign-key  the SSH private key that signs the backups of this machine (scripts/backup.sh),
#             default $LIBREDI_BACKUP_SIGNING_KEY: a recovery can then prove where the copy it starts
#             PostgreSQL from was made.
# --unsigned  sign nothing: for a test.
# --keep      how many base backups to keep, 7 by default: with one a day, how many days back a
#             recovery can go. Those of a history that a recovery left are kept as long, beside them.
# --prune     take none, and only remove what is past --keep: to make room in a repository that is
#             full, where a new one cannot be written.
# --metrics   a folder read by the textfile collector of node_exporter, for the alerts of
#             infra/observability.
#
# pg_basebackup answers only once the log it needs is archived: when a file of the log waits for more
# than 10 minutes, the run is given up, and the repository is as it was. A gap in the log (the
# repository was full or gone for too long) ends with the next base backup that succeeds. Run it from
# cron every night, as the user who owns the repository (LIBREDI_UID).
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
sign_key="${LIBREDI_BACKUP_SIGNING_KEY:-}"
unsigned=""
keep=""
prune=""
metrics=""

usage() {
  echo "Usage: scripts/pitr-base.sh (--sign-key <file> | --unsigned) [--keep <n>] [--metrics <folder>]" >&2
  echo "       scripts/pitr-base.sh --prune --keep <n>" >&2
  exit 2
}
fail() {
  echo "pitr-base: $*" >&2
  exit 1
}
while [ $# -gt 0 ]; do
  case "$1" in
    --sign-key) [ $# -ge 2 ] || usage; sign_key=$2; shift 2 ;;
    --unsigned) unsigned=1; shift ;;
    --prune) prune=1; shift ;;
    --keep) [ $# -ge 2 ] || usage; keep=$2; shift 2 ;;
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    -h | --help) usage ;;
    *) echo "pitr-base: unknown argument $1" >&2; usage ;;
  esac
done
[ -z "$prune" ] || [ -n "$keep" ] || usage
keep=${keep:-7}
case "$keep" in
  '' | *[!0-9]* | 0*) fail "--keep takes a whole number above 0" ;;
esac
if [ -n "$unsigned$prune" ]; then
  sign_key=""
else
  [ -n "$sign_key" ] || fail "give the key that signs the backups (--sign-key or LIBREDI_BACKUP_SIGNING_KEY), or --unsigned"
  [ -f "$sign_key" ] && [ -r "$sign_key" ] || fail "cannot read the signing key $sign_key"
  command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen is needed to sign: install openssh-client"
fi
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || fail "cannot write in the metrics folder $metrics"
fi

compose() {
  (cd "$repo" && docker compose "$@")
}
# The repository on the host, as Compose mounts it: LIBREDI_PITR_PATH of the environment, or of .env.
repository=${LIBREDI_PITR_PATH:-$(sed -n 's/^LIBREDI_PITR_PATH=//p' "$repo/.env" 2>/dev/null |
  tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
[ -n "$repository" ] || fail "LIBREDI_PITR_PATH is not set: point-in-time recovery is not on (docs/point-in-time-recovery.md)"
case "$repository" in /*) ;; *) repository="$repo/$repository" ;; esac
[ -d "$repository" ] && [ -w "$repository" ] || fail "the repository $repository is not a folder this user can write in"

mode=$(compose exec -T postgres psql --username=libredi --dbname=postgres --tuples-only --no-align \
  --command="SHOW archive_mode" 2>/dev/null) || fail "the database does not answer: is the stack running?"
[ "$mode" = on ] ||
  fail "PostgreSQL does not archive its log: add compose.pitr.yaml to COMPOSE_FILE in .env, then docker compose up --detach --wait"

umask 027
# One at a time: a second one would remove the log that the first one needs.
exec 9>"$repository/.base.lock"
flock -n 9 || fail "another base backup is running"

# Takes a base backup, $name.
take() {
  name=$(date -u +%Y%m%dT%H%M%SZ)
  # The names are times, and their order is the age of the backups: what is old is removed by it.
  newest=$(find "$repository" -mindepth 3 -maxdepth 3 -type d -path '*/[0-9]*/base/[0-9]*Z' | sed 's|.*/||' | sort | tail -n 1)
  [ -z "$newest" ] || printf '%s %s\n' "$newest" "$name" | awk '{ exit !($1 "" < $2 "") }' ||
    fail "the last base backup is of $newest, later than now ($name): was the clock put back? Nothing was done"
  # Everything that reads the database stays in its container: the copy leaves it encrypted only. The
  # folder has a hidden name until it is whole, checked and signed.
  compose exec -T postgres bash -s -- "$name" >/dev/null <<'BASE' || fail "the base backup failed: the repository is as it was before"
set -euo pipefail
name=$1
repository=/var/lib/libredi/pitr
gap=/var/lib/postgresql/pitr-gap
fail() { echo "pitr-base: $*" >&2; exit 1; }
sql() { psql --username=libredi --dbname=libredi --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 "$@" </dev/null; }

# The lock of the host is gone if that script is killed, and not what it runs here.
exec 8>/tmp/pitr-base.lock
flock -n 8 || fail "another base backup is running"
system=$(sql --command="SELECT system_identifier FROM pg_control_system()")
base="$repository/$system/base"
(umask 007 && mkdir -p "$base")
# What an earlier run, killed, left behind.
find "$base" -mindepth 1 -maxdepth 1 -name '.*' -exec rm -rf {} +
part="$base/.$name"
(umask 007 && mkdir "$part")

# The gap recorded so far ends with this backup. One that opens while it runs does not.
before="$gap.before"
if [[ -s $gap ]]; then
  # Renamed first: a file given up from now on makes a mark of its own.
  mv "$gap" "$gap.taken"
  cat "$gap.taken" >>"$before"
  rm -f "$gap.taken"
fi
finish() {
  status=$?
  [[ -z ${copying:-} ]] || kill -- "-$copying" 2>/dev/null || true
  if ((status != 0)); then
    rm -rf "$part"
    if [[ -s $before ]]; then cat "$before" >>"$gap" && rm -f "$before"; fi
  fi
}
trap finish EXIT

bytes=$(sql --command="SELECT sum(pg_database_size(oid))::bigint FROM pg_database")
umask 027
copy() {
  set -euo pipefail
  nice -n 10 pg_basebackup --username=libredi --no-password --pgdata=- --format=tar --wal-method=none \
    --checkpoint=fast --label="libredi $1" --manifest-checksums=SHA256 </dev/null |
    nice -n 10 zstd --quiet --stdout |
    age --encrypt --recipients-file /etc/libredi/pitr-recipients.txt >"$2/base.tar.zst.age"
}
export -f copy
setsid bash -c 'copy "$@"' copy "$name" "$part" &
copying=$!
# It would wait for ever for a repository that is full or gone.
while kill -0 "$copying" 2>/dev/null; do
  sleep 1
  stuck=$(find "$PGDATA/pg_wal/archive_status" -name '*.ready' -mmin +10 | awk 'NR == 1')
  [[ -z $stuck ]] || fail "the log is not archived ($(basename "$stuck" .ready) has waited for more than 10 minutes): is the repository full, or gone?"
done
wait "$copying" || fail "pg_basebackup failed"
copying=""
[[ ! -s $gap ]] || fail "the log could not be archived while the backup ran: make room in the repository, then run it again"

# Where its log starts and ends, from the history file PostgreSQL wrote for it.
history=$(grep -lF "LABEL: libredi $name" "$PGDATA"/pg_wal/*.backup | awk 'NR == 1') ||
  fail "PostgreSQL wrote no history of the backup"
field() { sed -n "s/^$1: //p" "$history"; }
start=$(field "START WAL LOCATION" | sed -n 's/.*(file \([0-9A-F]\{24\}\)).*/\1/p')
stop=$(field "STOP WAL LOCATION" | sed -n 's/^\([0-9A-F]*\/[0-9A-F]*\) .*/\1/p')
[[ $(sql --command="SHOW wal_segment_size") == 16MB ]] || fail "the files of the log are not of 16 MB, as these scripts expect"
[[ -n $start && -n $stop ]] || fail "the history of the backup does not say where its log starts and ends"
# A time after the end of the backup, by the clock of PostgreSQL, to the second above: the earliest
# one that a recovery from this backup can stop at.
ended=$(sql --command="SELECT ceil(extract(epoch FROM clock_timestamp()))::bigint")
{
  echo "name=$name"
  echo "system=$system"
  echo "timeline=$(field "START TIMELINE")"
  echo "start_wal=$start"
  echo "stop=$stop"
  echo "ended=$ended"
  echo "ended_at=$(date -u -d "@$ended" +%Y-%m-%dT%H:%M:%SZ)"
  echo "postgres=$(postgres --version | sed 's/^postgres (PostgreSQL) //')"
  echo "bytes=$bytes"
} >"$part/base.txt"
sync "$part/base.tar.zst.age" "$part/base.txt" "$part"
BASE

  system=$(compose exec -T postgres psql --username=libredi --dbname=postgres --tuples-only --no-align \
    --command="SELECT system_identifier FROM pg_control_system()" </dev/null)
  base="$repository/$system/base"
  part="$base/.$name"
  [ -s "$part/base.txt" ] || fail "the container did not write in $repository: is it the folder that compose.pitr.yaml mounts?"
  # A namespace of its own: the signed checksums of a nightly backup must not pass for these.
  (cd "$part" && sha256sum base.tar.zst.age base.txt >SHA256SUMS && sync SHA256SUMS) || fail "cannot read the new base backup"
  if [ -n "$sign_key" ]; then
    signed=$(ssh-keygen -Y sign -f "$sign_key" -n libredi-pitr-base "$part/SHA256SUMS" 2>&1) ||
      { rm -rf "$part"; fail "signing failed: $signed"; }
  fi
  mv "$part" "$base/$name"
  sync "$base"
  # The gap is over: this backup starts after it.
  compose exec -T postgres rm -f /var/lib/postgresql/pitr-gap.before </dev/null
}
[ -n "$prune" ] || take

# What is past --keep: the base backups older than the last one that counts. Those of a history that a
# recovery left do not count, as no recovery to now can start from them, and go when they are older
# than it. Only once the new one is whole: a run that fails removes nothing.
# Not while scripts/pitr-copy.sh reads the repository.
mkdir -p "$repository/lists"
exec 7>"$repository/lists/.lock"
flock -w 1800 7 || fail "scripts/pitr-copy.sh has run for 30 minutes: nothing was removed"
read -r system timeline <<ROW
$(compose exec -T postgres psql --username=libredi --dbname=postgres --tuples-only --no-align --field-separator=' ' \
  --command="SELECT system_identifier, timeline_id FROM pg_control_system(), pg_control_checkpoint()" </dev/null)
ROW
case "$system$timeline" in '' | *[!0-9]*) fail "PostgreSQL does not say which database it is: nothing was removed" ;; esac
base="$repository/$system/base"
[ -d "$base" ] || fail "the repository has no base backup of this database"
find "$base" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*Z' | sed 's|.*/||' | sort -r >"$base/.all"
count=0
oldest=""
while read -r one; do
  if LIBREDI_PITR_REPOSITORY="$repository" bash "$repo/scripts/pitr-wal.sh" on "$system" "$timeline" \
    "$(sed -n 's/^timeline=//p' "$base/$one/base.txt")" "$(sed -n 's/^stop=//p' "$base/$one/base.txt")" 2>/dev/null; then
    count=$((count + 1))
    oldest=$one
  fi
  [ "$count" -lt "$keep" ] || break
done <"$base/.all"
[ -n "$oldest" ] || { rm -f "$base/.all"; fail "no base backup is of the timeline $timeline: nothing was removed"; }
removed=0
if [ "$count" -ge "$keep" ]; then
  awk -v from="$oldest" '$0 "" < from ""' "$base/.all" >"$base/.past"
  while read -r old; do
    rm -rf "${base:?}/$old"
    removed=$((removed + 1))
  done <"$base/.past"
  rm -f "$base/.past"
fi
rm -f "$base/.all"
# Then the log that none of those left starts from, with PostgreSQL's own tool, which compares the
# place in the log whatever the timeline: so the earliest place of them all, which is not always that
# of the oldest, since a recovery goes back in the log.
: >"$base/.starts"
for one in "$base"/[0-9]*Z; do
  grep -E '^start_wal=[0-9A-F]{24}$' "$one/base.txt" >>"$base/.starts" ||
    { rm -f "$base/.starts"; fail "$one/base.txt does not say where its log starts: nothing of the log is removed"; }
done
start=$(sed 's/^start_wal=//' "$base/.starts" | sort -k1.9 | head -n 1)
rm -f "$base/.starts"
oldest="$base/$(find "$base" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*Z' | sed 's|.*/||' | sort | head -n 1)"
for extension in .zst.age .sha256; do
  compose exec -T postgres pg_archivecleanup --clean-backup-history --strip-extension="$extension" \
    "/var/lib/libredi/pitr/$system/wal" "$start" </dev/null || fail "removing the log older than $start failed"
done
# The lists and the files of the archive that scripts/pitr-copy.sh made before the oldest, but the
# lists that name the history of a timeline, which stays for ever: every later recovery reads it.
stamp=$(basename "$oldest")
for folder in lists files; do
  [ -d "$repository/$folder" ] || continue
  # Two times of one width, as 20270101T210000Z: their order is that of their digits.
  (cd "$repository/$folder" && find . -maxdepth 1 -type f -name '[0-9]*Z.*' | sed 's|^\./||' |
    awk -v from="$stamp" 'substr($0, 1, 16) "" < from ""' | while read -r old; do
    grep -qs '\.history' "$repository/lists/${old%%.*}.sums" || rm -f "$old"
  done)
done

if [ -n "$prune" ]; then
  echo "$removed base backups removed: a recovery can go back to $(sed -n 's/^ended_at=//p' "$oldest/base.txt")"
  exit 0
fi
size=$(stat -c %s "$base/$name/base.tar.zst.age")
if [ -n "$metrics" ]; then
  temporary=$(mktemp "$metrics/.libredi_pitr_base.prom.XXXXXX")
  cat >"$temporary" <<METRICS
# HELP libredi_pitr_base_last_success_timestamp_seconds When the last base backup of scripts/pitr-base.sh ended.
# TYPE libredi_pitr_base_last_success_timestamp_seconds gauge
libredi_pitr_base_last_success_timestamp_seconds $(date +%s)
# HELP libredi_pitr_base_last_size_bytes The size of the last base backup of scripts/pitr-base.sh, compressed.
# TYPE libredi_pitr_base_last_size_bytes gauge
libredi_pitr_base_last_size_bytes $size
METRICS
  chmod 0644 "$temporary"
  mv "$temporary" "$metrics/libredi_pitr_base.prom"
fi
echo "Base backup $system/base/$name ($size bytes$([ -n "$sign_key" ] || echo ", not signed")), $removed older removed: a recovery can go back to $(sed -n 's/^ended_at=//p' "$oldest/base.txt")"
