#!/bin/sh
# Brings PostgreSQL back to a chosen time, or to the end of its archived log, from the repository of
# compose.pitr.yaml (docs/point-in-time-recovery.md): the newest base backup before that time, then
# the log replayed up to it. The whole cluster goes back: Libredi's database, the SFTP gateway's, and
# the roles. The archive of files and the configuration folder do not.
#
#   scripts/pitr-restore.sh (--to '<time>' | --latest) --identity <file>
#                           (--signer <file> [--sign-key <file>] | --unsigned)
#                           (--keep-numbering | --advance-numbering <n> | --no-advance)
#                           [--archive <archive folder>] [--system <identifier>] [--timeline <n>]
#                           --yes
#
# --to        a time with its zone: '2030-10-15 14:05:00+02:00', '2030-10-15T12:05:00Z'. What was
#             committed up to it comes back; to undo a mistake, give the second before it.
# --latest    the end of the archived log: for a database that is lost.
# --identity  the age private key; default $LIBREDI_BACKUP_IDENTITY. It goes to the memory of the
#             container that recovers, never to a disk.
# --signer    the SSH public key that signed the base backup and the lists of the log (default
#             $LIBREDI_BACKUP_SIGNER): what it did not sign is not replayed.
# --sign-key  on the machine that wrote the log: signs first the files that no list names yet
#             (scripts/pitr-copy.sh), those of the last minute.
# --unsigned  recover without checking where the files come from.
# The database forgets the references it gave to interchanges and messages (UNB 0020, UNH 0062)
# after that time, and a partner takes a reference used twice for a duplicate. So one of:
# --keep-numbering  the counters go on from those of the database in use, which must answer.
# --advance-numbering  every counter moves <n> past the time recovered: more than any partner was
#             sent since.
# --no-advance  nothing was sent to a partner since.
# --archive   adds to this archive folder the files that scripts/pitr-copy.sh --archive kept and it
#             lacks: for a machine that is lost, after the restore of its last backup.
# --system    which database of the repository, when it has several (the system identifier).
# --timeline  which history of that database, when it was recovered before: by default the latest.
#
# The services must be stopped (docker compose stop api worker connectors sftp-gateway). The recovery
# is made beside the data in use, which then gives its place and is kept: nothing is deleted. Without
# --yes, it checks everything that can be, says what it would do, and changes nothing.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
to=""
latest=""
identity="${LIBREDI_BACKUP_IDENTITY:-}"
signer="${LIBREDI_BACKUP_SIGNER:-}"
sign_key=""
unsigned=""
keep_numbering=""
advance=""
no_advance=""
archive=""
system=""
timeline=""
yes=""

usage() {
  echo "Usage: scripts/pitr-restore.sh (--to '<time>' | --latest) --identity <file> (--signer <file> [--sign-key <file>] | --unsigned) (--keep-numbering | --advance-numbering <n> | --no-advance) [--archive <archive folder>] [--system <identifier>] [--timeline <n>] --yes" >&2
  exit 2
}
fail() {
  echo "pitr-restore: $*" >&2
  exit 1
}
while [ $# -gt 0 ]; do
  case "$1" in
    --to) [ $# -ge 2 ] || usage; to=$2; shift 2 ;;
    --latest) latest=1; shift ;;
    --identity) [ $# -ge 2 ] || usage; identity=$2; shift 2 ;;
    --signer) [ $# -ge 2 ] || usage; signer=$2; shift 2 ;;
    --sign-key) [ $# -ge 2 ] || usage; sign_key=$2; shift 2 ;;
    --unsigned) unsigned=1; shift ;;
    --keep-numbering) keep_numbering=1; shift ;;
    --advance-numbering) [ $# -ge 2 ] || usage; advance=$2; shift 2 ;;
    --no-advance) no_advance=1; shift ;;
    --archive) [ $# -ge 2 ] || usage; archive=$2; shift 2 ;;
    --system) [ $# -ge 2 ] || usage; system=$2; shift 2 ;;
    --timeline) [ $# -ge 2 ] || usage; timeline=$2; shift 2 ;;
    --yes) yes=1; shift ;;
    -h | --help) usage ;;
    *) echo "pitr-restore: unknown argument $1" >&2; usage ;;
  esac
done

# 1. What was asked.
target=""
epoch=""
if [ -n "$to" ]; then
  [ -z "$latest" ] || fail "give --to or --latest, not both"
  # Without its zone, a time is another one on a server in UTC and on the clock of its operator.
  printf '%s\n' "$to" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,6})?)? ?(Z|UTC|[+-][0-9]{2}(:?[0-9]{2})?)$' ||
    fail "--to takes a time with its zone, such as '2030-10-15 14:05:00+02:00' or '2030-10-15T12:05:00Z', not '$to'"
  epoch=$(date -u -d "$to" +%s 2>/dev/null) || fail "'$to' is not a time"
  target=$(date -u -d "$to" '+%Y-%m-%d %H:%M:%S.%6N+00')
  [ "$epoch" -le "$(date +%s)" ] || fail "$target is in the future"
elif [ -z "$latest" ]; then
  usage
fi
case "${keep_numbering:+1}${advance:+1}${no_advance:+1}" in
  1) ;;
  "") fail "the references given to interchanges after that time would be given again, and a partner drops one it has seen: give --keep-numbering (the database in use still answers), --advance-numbering <n> (past what any partner was sent since), or --no-advance (nothing was sent since)" ;;
  *) fail "give one of --keep-numbering, --advance-numbering and --no-advance" ;;
esac
case "$advance" in
  "") ;;
  *[!0-9]* | 0* | ??????????*) fail "--advance-numbering takes a whole number above 0, of 9 digits at most" ;;
esac
case "$timeline" in
  "" | latest) timeline=latest ;;
  *[!0-9]* | 0*) fail "--timeline takes a number above 0" ;;
esac
case "$system" in *[!0-9]*) fail "--system takes the number that names a folder of the repository" ;; esac
[ -n "$identity" ] || fail "the repository is encrypted: give its private key with --identity"
[ -f "$identity" ] && [ -r "$identity" ] || fail "cannot read the identity file $identity"
if [ -n "$unsigned" ]; then
  [ -z "$sign_key" ] || fail "give --sign-key or --unsigned, not both"
  signer=""
else
  [ -n "$signer" ] || fail "give the public key that signed the repository (--signer), or --unsigned to recover without checking where it comes from"
  [ -f "$signer" ] && [ -r "$signer" ] || fail "cannot read the signer's public key $signer"
  ! grep -q 'PRIVATE KEY' "$signer" || fail "$signer is a private key: give the public one (.pub)"
  command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen is needed to check the signatures: install openssh-client"
fi
[ -z "$archive" ] || [ -d "$archive" ] || fail "$archive does not exist"

compose() {
  (cd "$repo" && docker compose "$@")
}
absolute() {
  path=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
  case "$path" in *:* | *,*) fail "the path $path may not hold ':' or ','" ;; esac
  echo "$path"
}
repository=${LIBREDI_PITR_PATH:-$(sed -n 's/^LIBREDI_PITR_PATH=//p' "$repo/.env" 2>/dev/null |
  tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
[ -n "$repository" ] || fail "LIBREDI_PITR_PATH is not set: point-in-time recovery is not on (docs/point-in-time-recovery.md)"
case "$repository" in /*) ;; *) repository="$repo/$repository" ;; esac
[ -d "$repository" ] || fail "the repository $repository does not exist"

umask 077
work=$(mktemp -d)
staging=""
cleanup() {
  status=$?
  rm -rf "$work"
  [ -z "$staging" ] || rm -rf "$staging"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

running=$(compose ps --status running --services 2>/dev/null) || fail "docker compose does not answer in $repo"
busy=$(printf '%s\n' "$running" | grep -xE 'api|worker|connectors|sftp-gateway|migrate' | tr '\n' ' ') || busy=""
[ -z "$busy" ] || fail "services use the database ($busy): stop them first (docker compose stop api worker connectors sftp-gateway)"

# 2. The database in use, when it still answers: its counters, and the last of its log, closed and
# archived now, so that the recovery can go up to this moment.
sql() {
  compose exec -T postgres psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 --quiet \
    --tuples-only --no-align --command="$1" </dev/null
}
alive=""
: >"$work/counters"
if printf '%s\n' "$running" | grep -qx postgres && current=$(sql "SELECT system_identifier FROM pg_control_system()" 2>/dev/null); then
  alive=1
  if [ -n "$keep_numbering" ]; then
    sql "COPY (SELECT environment_id, partner_id, kind, next_value, prefix, width FROM api.reference_counters ORDER BY 1, 2, 3) TO STDOUT" >"$work/counters" ||
      fail "cannot read the counters of the database in use: give --advance-numbering <n> instead"
  fi
  closed=$(sql "SELECT pg_current_xact_id()" >/dev/null && sql "SELECT pg_walfile_name(pg_switch_wal())") || closed=""
  tries=0
  until [ -n "$closed" ] && [ -e "$repository/$current/wal/$closed.zst.age" ]; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then
      echo "pitr-restore: the end of the log is not archived: what is on the disk of the database is used for it" >&2
      break
    fi
    sleep 1
  done
elif [ -n "$keep_numbering" ]; then
  fail "the database in use does not answer, so its counters cannot be kept: give --advance-numbering <n>, past what any partner was sent since"
fi
if [ -n "$sign_key" ]; then
  "$repo/scripts/pitr-copy.sh" --sign-key "$sign_key" || fail "the last of the log could not be signed"
fi

# 3. Which database, and which base backup: the newest that ended before the time asked for.
with_bases=$(cd "$repository" && find . -mindepth 3 -maxdepth 3 -type d -path './[0-9]*/base/[0-9]*Z' | cut -d/ -f2 | sort -u)
if [ -z "$system" ]; then
  if [ -n "${current:-}" ] && printf '%s\n' "$with_bases" | grep -qx "$current"; then
    system=$current
  elif [ "$(printf '%s\n' "$with_bases" | grep -c .)" = 1 ]; then
    system=$with_bases
  else
    fail "the repository holds base backups of these databases: $(printf '%s' "${with_bases:-none}" | tr '\n' ' '). Say which with --system"
  fi
fi
field() { sed -n "s/^$1=//p" "$2/base.txt"; }
base=""
first=""
for folder in "$repository/$system/base"/[0-9]*Z; do
  [ -s "$folder/SHA256SUMS" ] && [ -s "$folder/base.txt" ] || continue
  ended=$(field ended "$folder")
  case "$ended" in '' | *[!0-9]*) continue ;; esac
  [ "$timeline" = latest ] || [ "$(field timeline "$folder")" -le "$timeline" ] || continue
  [ -n "$first" ] || first=$folder
  if [ -z "$epoch" ] || [ "$ended" -le "$epoch" ]; then base=$folder; fi
done
[ -n "$first" ] || fail "the repository holds no base backup of the database $system$([ "$timeline" = latest ] || echo " on timeline $timeline")"
[ -n "$base" ] || fail "no base backup is as old as $target: a recovery can go back to $(field ended_at "$first")"
start=$(field start_wal "$base")
printf '%s\n' "$start" | grep -Eq '^[0-9A-F]{24}$' || fail "$base/base.txt does not say where its log starts"

# The log from there on, by the number of its files: the first 8 digits are the timeline.
(cd "$repository" && find "$system/wal" -maxdepth 1 -type f ! -name '.*' | sort) >"$work/wal"
after=$(echo "$start" | cut -c9-)
awk -v after="$after" '{ name = $0; sub(/.*\//, "", name)
  if (name ~ /^[0-9A-F]+\.history\./ || substr(name, 9, 16) "" >= after "") print }' "$work/wal" >"$work/needed"

# 4. Where the files come from, then that they are whole.
verify() {
  ssh-keygen -Y verify -f "$work/allowed_signers" -I libredi-backup -n "$2" -s "$1.sig" <"$1" >/dev/null 2>&1
}
if [ -n "$signer" ]; then
  grep -v -E '^[[:space:]]*(#|$)' "$signer" | head -n 1 | awk '{ print "libredi-backup " $1 " " $2 }' >"$work/allowed_signers"
  verify "$base/SHA256SUMS" libredi-backup ||
    fail "the base backup $(basename "$base") is not signed by the signer's key: it was not made by that server, or it was changed"
  # The lists made since that backup, and the older ones that name the history of a timeline, which is
  # kept for ever (all of them for the files of the archive, which are older), each with its signature. One that is not signed by the key is as if it were not there: what it
  # names is then missing below.
  : >"$work/lists"
  for list in "$repository/lists"/[0-9]*Z.sums; do
    [ -e "$list" ] || continue
    at=$(basename "$list" .sums)
    [ -n "$archive" ] || [ "$(printf '%s\n%s\n' "$at" "$(basename "$base")" | sort | head -n 1)" = "$(basename "$base")" ] ||
      grep -q '\.history\.' "$list" || continue
    if verify "$list" libredi-pitr; then cat "$list" >>"$work/lists"; fi
  done
  cp "$work/needed" "$work/asked"
  if [ -n "$archive" ]; then (cd "$repository" && find files -type f ! -name '.*') >>"$work/asked"; fi
  # Each file is told apart by a name, not by `NR == FNR`: with no list at all, that would take the
  # files asked for as the lists.
  awk 'reading == "lists" { hash[substr($0, 67)] = $0; next }
    $0 in hash { print hash[$0]; next }
    { print $0 >missing }' missing="$work/missing" reading=lists "$work/lists" reading=asked "$work/asked" >"$work/sums"
  if [ -s "$work/missing" ]; then
    fail "$(wc -l <"$work/missing" | tr -d ' ') files of the repository are in no list signed by the signer's key, $(head -n 1 "$work/missing") first: sign them on the machine that wrote them (--sign-key), or --unsigned"
  fi
  if [ -s "$work/sums" ]; then
    (cd "$repository" && sha256sum -c "$work/sums" >"$work/checked" 2>&1) ||
      fail "files of the repository were changed after they were signed: $(grep -v ': OK$' "$work/checked" | head -n 3 | tr '\n' ' ')"
  fi
fi
(cd "$base" && sha256sum -c SHA256SUMS >/dev/null 2>&1) || fail "the base backup $(basename "$base") is damaged"

segments=$(grep -cE '/[0-9A-F]{24}\.zst\.age$' "$work/needed") || segments=0
echo "pitr-restore: from the base backup $system/base/$(basename "$base") (ended $(field ended_at "$base"), $(field bytes "$base") bytes), then $segments files of the log, up to $([ -n "$target" ] && echo "$target" || echo "the end of the log")"
if [ -z "$yes" ]; then
  echo "pitr-restore: nothing was changed. This REPLACES the database, which is kept beside it. Run again with --yes to do it." >&2
  exit 2
fi

# 5. The recovery, in a container of PostgreSQL with the same mounts, in a folder beside the data in
# use. Only when it ends at the time asked for, its counters moved, does it take the place.
[ -z "$alive" ] || compose stop postgres >/dev/null 2>&1 || fail "PostgreSQL does not stop: nothing was changed"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
recover=$(
  cat <<'RECOVER'
set -euo pipefail
export LC_ALL=C
umask 077
system=$1 base=$2 start=$3 target=$4 timeline=$5 stamp=$6 numbering=$7
fail() { echo "pitr-restore: $*" >&2; exit 1; }
# The private key, in memory: /tmp is a tmpfs. Then the counters to keep.
IFS= read -r line
base64 -d <<<"$line" >/tmp/pitr-identity
cat >/tmp/counters
repository="/var/lib/libredi/pitr/$system"
[[ -d $repository/wal ]] || fail "the container does not see $repository"
# Two servers on one folder would destroy it.
[[ ! -e $PGDATA/postmaster.pid ]] || ! pg_isready --quiet || fail "PostgreSQL still runs"

new="$PGDATA.pitr-$stamp"
finish() {
  status=$?
  [[ -z ${server:-} ]] || { kill -QUIT "$server" 2>/dev/null && wait "$server"; } || true
  ((status == 0)) || rm -rf "$new"
  rm -f /tmp/pitr-identity
}
trap finish EXIT
rm -rf "$PGDATA".pitr-*
mkdir -p "$(dirname "$new")"
mkdir -m 700 "$new"

bytes=$(sed -n 's/^bytes=//p' "$repository/base/$base/base.txt")
free=$(df -Pk "$(dirname "$new")" | awk 'NR == 2 { print $4 }')
((free > bytes / 1024 + 262144)) ||
  fail "the volume of the database has $((free / 1024)) MiB free, and the recovery needs $((bytes / 1048576 + 256)) MiB beside the data in use"
echo "pitr-restore: unpacking the base backup..."
age --decrypt --identity /tmp/pitr-identity "$repository/base/$base/base.tar.zst.age" |
  zstd --quiet --decompress --stdout | tar -x -C "$new" -f - ||
  fail "the base backup cannot be read: the wrong private key?"
pg_verifybackup --quiet --exit-on-error --no-parse-wal "$new" || fail "the base backup is not whole"

# What the data in use still has of its log and the repository has not (docs of PostgreSQL, "Recovering
# Using a Continuous Archive Backup", steps 2 and 7): the end of it, when its disk survived.
number() { echo $((16#${1:8:8} * 256 + 16#${1:16:8})); }
saved=0
if [[ -d $PGDATA/pg_wal && $(pg_controldata "$PGDATA" 2>/dev/null | sed -n 's/^Database system identifier: *//p') == "$system" ]]; then
  for path in "$PGDATA"/pg_wal/*; do
    name=${path##*/}
    [[ $name =~ ^[0-9A-F]{24}$ || $name =~ ^[0-9A-F]{8}\.history$ ]] || continue
    [[ ! -e $repository/wal/$name.zst.age ]] || continue
    [[ $name == *.history || ! ${name:8} < ${start:8} ]] || continue
    cp "$path" "$new/pg_wal/$name"
    saved=$((saved + 1))
  done
  ((saved == 0)) || echo "pitr-restore: $saved files of the log are taken from the disk of the database"
fi
# A hole in the log ends a recovery there. PostgreSQL says so when it is asked for a time past it;
# asked for the end of the log, it would stop at the hole as if it were the end.
expected=$(number "$start")
last=""
while read -r name; do
  n=$(number "$name")
  ((n <= expected)) || break
  ((n < expected)) || { expected=$((expected + 1)); last=$name; }
done < <({ ls "$repository/wal"; ls "$new/pg_wal"; } | grep -oE '^[0-9A-F]{24}(\.zst\.age)?$' | cut -c1-24 | sort -k1.9 | uniq)
[[ -n $last ]] || fail "the log does not hold $start, where the base backup starts"
hole=$(ls "$repository/wal" | grep -oE '^[0-9A-F]{24}\.zst\.age$' | cut -c9-24 | sort | tail -n 1)
if [[ $target == - && ${last:8} < $hole ]]; then
  fail "the log has a hole after $last, archived $(stat -c %y "$repository/wal/$last.zst.age" 2>/dev/null | cut -c1-19) UTC: a recovery cannot go past it. Give a time before it with --to"
fi

echo "pitr-restore: replaying the log..."
touch "$new/recovery.signal"
settings=(-c listen_addresses= -c hot_standby=off -c logging_collector=off
  -c "max_connections=${LIBREDI_MAX_CONNECTIONS:-200}"
  # The history of the timeline that starts here goes to the repository, for the next recovery.
  -c archive_mode=on -c "archive_command=bash /usr/local/lib/libredi/pitr-wal.sh archive %p %f"
  -c "restore_command=bash /usr/local/lib/libredi/pitr-wal.sh fetch %f %p"
  -c "recovery_target_timeline=$timeline" -c recovery_target_action=promote)
[[ $target == - ]] || settings+=(-c "recovery_target_time=$target")
log=/tmp/recovery.log
postgres -D "$new" "${settings[@]}" >"$log" 2>&1 &
server=$!
# It answers once the log is replayed (no hot standby), or exits.
until pg_isready --quiet --username=libredi; do
  if ! kill -0 "$server" 2>/dev/null; then
    server=""
    if grep -q "recovery ended before configured recovery target was reached" "$log"; then
      fail "the log ends before $target: $(grep -oE "last completed transaction was at log time .*" "$log" | tail -n 1). Give that time, or --latest"
    fi
    grep -vE "restored log file|LOG:  (starting|listening)" "$log" | tail -n 15 >&2
    fail "the recovery failed"
  fi
  sleep 0.5
done
sql() { psql --username=libredi --dbname=libredi --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 "$@"; }
[[ $(sql --command="SELECT pg_is_in_recovery()") == f ]] || fail "the recovery did not end"

# The numbering, before anything can number. All in one transaction, and before the change of place.
case "$numbering" in
  keep)
    { echo "CREATE TEMPORARY TABLE kept (environment_id smallint, partner_id bigint, kind text, next_value bigint, prefix text, width smallint);"
      echo "COPY kept FROM STDIN;"; cat /tmp/counters; echo '\.'
      cat <<'SQL'
INSERT INTO api.reference_counters AS c (environment_id, partner_id, kind, next_value, prefix, width)
SELECT k.* FROM kept k JOIN api.partners p ON p.id = k.partner_id AND p.environment_id = k.environment_id
ON CONFLICT (environment_id, partner_id, kind)
DO UPDATE SET next_value = greatest(c.next_value, excluded.next_value), updated_at = now();
SQL
    } | sql --single-transaction || fail "the counters could not be kept" ;;
  none) ;;
  *) sql --set=n="$numbering" <<<"UPDATE api.reference_counters SET next_value = next_value + :n, updated_at = now();" ||
    fail "the counters could not be moved" ;;
esac
sql --command="CHECKPOINT"
for _ in $(seq 30); do
  [[ -n $(find "$new/pg_wal/archive_status" -name '*.history.ready') ]] || break
  sleep 1
done
kill -INT "$server"
wait "$server" || true
server=""
[[ $(pg_controldata "$new" | sed -n 's/^Database cluster state: *//p') == "shut down" ]] || fail "the recovered database did not stop cleanly"

kept=""
if [[ -e $PGDATA ]]; then
  kept="$PGDATA.before-pitr-$stamp"
  mv "$PGDATA" "$kept"
fi
mv "$new" "$PGDATA"
sync "$(dirname "$PGDATA")"
echo "pitr-restore: recovered on timeline $(pg_controldata "$PGDATA" | sed -n "s/^Latest checkpoint's TimeLineID: *//p"); $(grep -oE "last completed transaction was at log time .*" "$log" | tail -n 1)"
[[ -z $kept ]] || echo "pitr-restore: the database of before is kept in $kept ($(du -sh "$kept" | cut -f1))"
RECOVER
)
numbering=none
[ -z "$keep_numbering" ] || numbering=keep
[ -z "$advance" ] || numbering=$advance
{
  base64 -w 0 <"$identity"
  echo
  cat "$work/counters"
} | compose run --rm --no-deps --no-TTY \
  --env "LIBREDI_MAX_CONNECTIONS=${LIBREDI_POSTGRES_MAX_CONNECTIONS:-200}" --entrypoint bash postgres \
  -c "$recover" pitr-restore "$system" "$(basename "$base")" "$start" "${target:--}" "$timeline" "$stamp" "$numbering" ||
  fail "the database is as it was before: start it again with docker compose up --detach --wait"
compose up --detach --wait --no-deps postgres >/dev/null 2>&1 ||
  fail "the database is recovered and does not start: docker compose logs postgres"

# 6. The files the gateway archived after the last backup.
added=0
if [ -n "$archive" ]; then
  archive=$(absolute "$archive")
  image=$(compose config --images postgres)
  key=$(absolute "$identity")
  staging=$(mktemp -d "$archive/.restore.XXXXXX")
  for bundle in "$repository/files"/[0-9]*Z.tar.zst.age; do
    [ -e "$bundle" ] || continue
    docker run --rm --interactive --network none --read-only --cap-drop ALL \
      --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" --volume "$staging:/staging" \
      --volume "$key:/run/libredi/identity:ro" --entrypoint bash "$image" -c \
      'set -o pipefail; age --decrypt --identity /run/libredi/identity | zstd --quiet --decompress --stdout | tar -x -C /staging -f -' \
      <"$bundle" || fail "the database is recovered; the files of the archive are not: $(basename "$bundle") cannot be read"
  done
  # Objects at their place only, named by the SHA-256 of their bytes; those the archive has stay.
  if [ -d "$staging/objects" ]; then
    odd=$(find "$staging" -mindepth 1 ! -type d ! -type f | head -n 3)
    [ -z "$odd" ] || fail "the database is recovered; the files of the archive hold links or special files: $odd"
    (cd "$staging/objects" && find . -type f -exec sha256sum -- {} +) |
      awk '{ hash = $1 ""; if ($2 "" != "./" substr(hash, 1, 2) "/" substr(hash, 3, 2) "/" hash) print $2 }' >"$work/damaged"
    [ ! -s "$work/damaged" ] || fail "the database is recovered; the files of the archive are damaged: $(head -n 3 "$work/damaged" | tr '\n' ' ')"
    umask 027
    mkdir -p "$archive/objects"
    (cd "$staging/objects" && find . -type f) | while read -r file; do
      [ ! -e "$archive/objects/$file" ] || continue
      mkdir -p "$(dirname "$archive/objects/$file")"
      chmod 0440 "$staging/objects/$file"
      mv "$staging/objects/$file" "$archive/objects/$file"
      echo "$file"
    done >"$work/added" || fail "the database is recovered; the files of the archive are not all back: run again with --archive"
    added=$(wc -l <"$work/added" | tr -d ' ')
  fi
fi

echo "Recovered the database $system $([ -n "$target" ] && echo "to $target" || echo "to the end of its log")$([ -z "$archive" ] || echo ", and $added files of the archive")."
echo "Before you start the services, read what the recovery leaves to you (docs/point-in-time-recovery.md#after-a-recovery). Then: docker compose up --detach --wait, and a new base backup: scripts/pitr-base.sh"
