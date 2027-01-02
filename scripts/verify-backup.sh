#!/bin/sh
# Proves that a backup of scripts/backup.sh restores: restores it into a throwaway PostgreSQL, with
# no network and removed afterwards, and checks what came back. Nothing of the stack is touched,
# and the stack does not need to run: this can run on another machine than the one backed up.
#
#   scripts/verify-backup.sh <backup folder> [--signer <file>] [--identity <file>]
#                            [--max-age <days>] [--no-archive] [--metrics <folder>]
#
# --signer    the SSH public key of the machine that made the backup (backup.sh --sign-key), default
#             $LIBREDI_BACKUP_SIGNER: the backup must carry its signature. Without it, where the
#             backup comes from is not checked (it says so).
# --identity  the age private key of an encrypted backup; default $LIBREDI_BACKUP_IDENTITY.
# --max-age   fail when the backup was made more than this many days ago: for the check of every week,
#             which would otherwise check the same one for ever once the copies stop arriving. Without
#             it, a backup older than 8 days is said.
# --no-archive  the archive is kept another way (an S3 bucket, a copy of its own): without it, a
#             backup that lacks the objects its database refers to fails.
# --metrics   a folder read by the textfile collector of node_exporter: the time of the last
#             successful check is written there, and when the backup checked was made, for the alerts
#             of infra/observability.
#
# The files of the backup, but the archive, are first copied to a folder that only you can write in
# (in $TMPDIR, /var/tmp by default: it needs their size), and that copy is checked and restored.
#
# It checks the signature and the checksums of the files, decrypts them (age refuses a cut file, or
# one changed by someone without the public key), creates the roles, restores the databases
# (Libredi's and the SFTP gateway's) in one transaction each, stopping at the first error, checks
# the hash of every archive object, and that every object the database refers to is in the backup,
# and that the configuration folder, when the backup has it, unpacks with files and folders only.
# Then it prints what the backup holds. Exits 1 when a check fails. See docs/backup.md.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
backup=""
identity="${LIBREDI_BACKUP_IDENTITY:-}"
signer="${LIBREDI_BACKUP_SIGNER:-}"
metrics=""
max_age=""
no_archive=""

usage() {
  [ $# -eq 0 ] || echo "verify-backup: $*" >&2
  echo "Usage: scripts/verify-backup.sh <backup folder> [--signer <file>] [--identity <file>] [--max-age <days>] [--no-archive] [--metrics <folder>]" >&2
  exit 2
}
fail() {
  echo "verify-backup: FAILED: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --identity) [ $# -ge 2 ] || usage "$1 needs a value"; identity=$2; shift 2 ;;
    --signer) [ $# -ge 2 ] || usage "$1 needs a value"; signer=$2; shift 2 ;;
    --metrics) [ $# -ge 2 ] || usage "$1 needs a value"; metrics=$2; shift 2 ;;
    --max-age)
      [ $# -ge 2 ] || usage "$1 needs a value"
      case "$2" in '' | *[!0-9]* | 0* | ?????*) usage "--max-age needs a number of days, and not $2" ;; esac
      max_age=$2
      shift 2
      ;;
    --no-archive) no_archive=1; shift ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    -*) usage "unknown option $1" ;;
    *) [ -z "$backup" ] || usage "one backup at a time: $backup, then $1"; backup=$1; shift ;;
  esac
done
[ -n "$backup" ] || usage "give the folder of a backup"
[ -d "$backup" ] || fail "$backup is not a folder"
backup=$(cd "$backup" && pwd)
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || fail "cannot write in the metrics folder $metrics"
fi


umask 077
work=$(mktemp -d)
copy=""
container="libredi-verify-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
cleanup() {
  status=$?
  docker rm --force --volumes "$container" >/dev/null 2>&1 || true
  rm -rf "$work" "${copy:-$work}"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
copy=$(mktemp -d "${TMPDIR:-/var/tmp}/libredi-backup.XXXXXX") || fail "cannot write in ${TMPDIR:-/var/tmp}"

# 1. Where the backup comes from, then the checksums of the files, without the key: all on a copy, so
# that what is restored is what was checked, whoever can write where the backup is kept. Not the
# archive: each of its objects is checked against the database at the end.
[ -f "$backup/SHA256SUMS" ] || fail "$backup is not a backup of scripts/backup.sh"
given=$(cd "$backup" && pwd)
need=$(find "$given" -maxdepth 1 -type f ! -name 'archive.tar*' -exec du -k {} + | awk '{ n += $1 } END { print n + 0 }')
room=$(df -P -k "$copy" | awk 'NR == 2 { print $4 }')
[ "${room:-0}" -gt "$need" ] ||
  fail "$(dirname "$copy") has $((${room:-0} / 1024)) MiB free, and the copy of the backup takes $((need / 1024 + 1)): set TMPDIR to a folder with more"
backup=$copy
find "$given" -maxdepth 1 -type f ! -name 'archive.tar*' -exec cp -t "$backup" -- {} + ||
  fail "cannot copy the files of $given: run this as a user who reads them"
# What is left where it was, read from there.
for name in archive.tar archive.tar.age; do
  [ ! -f "$given/$name" ] || ln -s "$given/$name" "$backup/$name"
done
if [ -n "$signer" ]; then
  [ -f "$signer" ] && [ -r "$signer" ] || fail "cannot read the signer's public key $signer"
  ! grep -q 'PRIVATE KEY' "$signer" || fail "$signer is a private key: give the public one (.pub)"
  command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen is needed to check the signature: install openssh-client"
  [ -f "$backup/SHA256SUMS.sig" ] || fail "the backup is not signed: it cannot be shown to come from the signer"
  grep -v -E '^[[:space:]]*(#|$)' "$signer" | head -n 1 | awk '{ print "libredi-backup " $1 " " $2 }' \
    >"$work/allowed_signers"
  ssh-keygen -Y verify -f "$work/allowed_signers" -I libredi-backup -n libredi-backup \
    -s "$backup/SHA256SUMS.sig" <"$backup/SHA256SUMS" >/dev/null 2>&1 ||
    fail "the signature does not match the signer's key: the backup was not made by that server, or it was changed"
  origin="signed by the signer's key"
else
  echo "verify-backup: where the backup comes from is not checked: give --signer" >&2
  origin="not checked (no --signer)"
fi
if [ -f "$backup/database.dump.age" ]; then
  encrypted=1
  [ -n "$identity" ] || fail "the backup is encrypted: give its private key with --identity"
  [ -f "$identity" ] && [ -r "$identity" ] || fail "cannot read the identity file $identity"
  identity=$(cd "$(dirname "$identity")" && pwd)/$(basename "$identity")
  # It is mounted into a container: --volume splits on ':'.
  case "$identity" in *:* | *,*) fail "the path of the identity file may not hold ':' or ','" ;; esac
elif [ -f "$backup/database.dump" ]; then
  encrypted=""
else
  fail "$backup is not a backup of scripts/backup.sh"
fi
# -c and no --quiet: the one form of GNU coreutils and of busybox (Alpine).
(cd "$backup" && sha256sum -c SHA256SUMS >/dev/null) || fail "the checksums do not match: the backup is damaged"
# Only the files the checksums list belong to the backup: the signature covers that list, not the
# folder. A file added beside them, such as a dump of the SFTP gateway in a backup that has none
# (encrypted to the public keys backup.txt names), would otherwise be restored as the superuser
# with nothing to show where it comes from.
beside() {
  (cd "$1" && find . -mindepth 1 -maxdepth 1 ! -name SHA256SUMS ! -name SHA256SUMS.sig \
    ! \( -name archive-objects -type d \) | sed 's|^\./||')
}
unlisted=$(sed -E 's/^[0-9a-f]{64} [ *]//' "$backup/SHA256SUMS" >"$work/listed" &&
  { beside "$backup" && beside "$given"; } | sort -u | while IFS= read -r name; do
    grep -qxF -e "$name" "$work/listed" || echo "$name"
  done) || fail "cannot list the files of $given"
[ -z "$unlisted" ] ||
  fail "the backup holds files its checksums do not list, so nothing shows where they come from: $(echo "$unlisted" | head -n 5 | tr '\n' ' ')"

# When it was made, as its signed file says: a check that always passes on a backup of last year says
# nothing of the one of last night.
created=$(sed -n 's/^created: //p' "$backup/backup.txt" 2>/dev/null | head -n 1)
made=$(date -u -d "$created" +%s 2>/dev/null || date -u -D '%Y-%m-%dT%H:%M:%SZ' -d "$created" +%s 2>/dev/null || echo "")
if [ -z "$created" ] || [ -z "$made" ]; then
  [ -z "$max_age" ] || fail "the backup does not say when it was made (created, in backup.txt)"
  echo "verify-backup: the backup does not say when it was made" >&2
  made=""
else
  now=$(date +%s)
  days=$(((now - made) / 86400))
  if [ "$made" -gt $((now + 3600)) ]; then
    future="the backup was made in the future ($created): is the time of this machine right, and of the one that made it?"
    [ -z "$max_age" ] || fail "$future"
    echo "verify-backup: $future" >&2
    # Its age says nothing, and would hide for months that no other backup comes.
    made=""
  fi
  if [ -n "$max_age" ] && [ "$days" -ge "$max_age" ]; then
    fail "the backup was made $days days ago ($created), and --max-age is $max_age: does a newer one still arrive here?"
  elif [ -z "$max_age" ] && [ "$days" -ge 8 ]; then
    echo "verify-backup: the backup was made $days days ago ($created): does a newer one still arrive here?" >&2
  fi
fi
# Objects that the backup counts and does not have were lost on the way here.
counted=$(sed -n 's/^archive objects: \([0-9][0-9]*\)$/\1/p' "$backup/backup.txt" 2>/dev/null | head -n 1)
archived=""
if [ -e "$backup/archive.tar" ] || [ -e "$backup/archive.tar.age" ] || [ -d "$given/archive-objects" ]; then archived=1; fi
[ -n "$archived" ] || [ "${counted:-0}" -eq 0 ] ||
  fail "backup.txt counts $counted objects of the archive, and they are not in the backup: it was not copied whole"

# The image of the stack's PostgreSQL when this machine runs the stack; elsewhere (no .env, no
# stack), the same image built from infra/postgres.
if ! image=$( (cd "$repo" && docker compose config --images postgres) 2>/dev/null) ||
  ! docker image inspect "$image" >/dev/null 2>&1; then
  image=libredi-postgres:verify-backup
  docker build --quiet --tag "$image" "$repo/infra/postgres" >/dev/null
fi

# Writes a file of the backup on its output, decrypted with age when the backup is encrypted (as in
# scripts/restore.sh). A step of a pipeline that fails is written to $work/failed.
open_file() {
  if [ -n "$encrypted" ]; then
    docker run --rm --interactive --network none --read-only --cap-drop ALL \
      --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" \
      --volume "$identity:/run/libredi/identity:ro" --entrypoint age "$image" \
      --decrypt --identity /run/libredi/identity <"$backup/$1.age"
  else
    cat "$backup/$1"
  fi || echo "decrypting $1" >>"$work/failed"
}
check_failed() {
  [ ! -s "$work/failed" ] || fail "$(tr '\n' ' ' <"$work/failed")failed"
}
has() { [ -f "$backup/$1" ] || [ -f "$backup/$1.age" ]; }

# 2. A throwaway PostgreSQL of the same image, as its own user, with no network and no capability,
# and the limits of the stack's. Its data is in the container, removed at the end (a run killed
# before that leaves it: `docker rm -f $(docker ps -aq --filter label=org.libredi.verify-backup)`);
# the password is of this run only.
docker run --detach --rm --name "$container" --label org.libredi.verify-backup=1 --network none \
  --cap-drop ALL --security-opt no-new-privileges:true --user postgres --pids-limit 512 \
  --memory 1g --memory-swap 1g --cpus 2 \
  --env POSTGRES_USER=libredi --env POSTGRES_DB=libredi \
  --env POSTGRES_PASSWORD="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')" \
  "$image" >/dev/null
# During its first start the image runs a server on its socket only: it listens on TCP (the
# loopback, in a container with no network) once it is ready.
tries=0
until docker exec "$container" pg_isready --host=127.0.0.1 --username=libredi >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 120 ] || { docker logs --tail 20 "$container" >&2; fail "the throwaway PostgreSQL did not start"; }
  sleep 1
done
psql_verify() {
  docker exec --interactive "$container" psql --username=libredi --dbname=libredi \
    --set=ON_ERROR_STOP=1 --quiet --tuples-only --no-align "$@"
}

# 3. The roles, then the database in one transaction, stopping at the first error.
if has roles.sql; then
  # Its statements hold password verifiers: they must not reach the log of the container.
  { echo "SET client_min_messages = warning; SET log_min_error_statement = panic; SET log_statement = 'none';" &&
    open_file roles.sql; } | psql_verify --single-transaction >/dev/null || echo "creating the roles" >>"$work/failed"
  check_failed
fi
open_file database.dump | docker exec --interactive "$container" pg_restore --username=libredi \
  --dbname=libredi --clean --if-exists --single-transaction --exit-on-error ||
  echo "pg_restore" >>"$work/failed"
check_failed

# The SFTP gateway, when the backup has it: its database restored the same way, its host keys
# decrypted and listed.
sftpgo_line="none in this backup"
if has sftpgo.dump; then
  owner=$(psql_verify --command="SELECT CASE WHEN EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'sftpgo') THEN 'sftpgo' ELSE 'libredi' END")
  psql_verify --command="CREATE DATABASE sftpgo OWNER $owner" >/dev/null
  open_file sftpgo.dump | docker exec --interactive "$container" pg_restore --username=libredi \
    --dbname=sftpgo --clean --if-exists --single-transaction --exit-on-error ||
    echo "pg_restore of sftpgo" >>"$work/failed"
  check_failed
  users=$(docker exec "$container" psql --username=libredi --dbname=sftpgo --tuples-only --no-align \
    --command="SELECT count(*) FROM users" 2>/dev/null || echo "an unknown number of")
  sftpgo_line="its database ($users users)"
fi
# Partners pin them: a server restored without them is refused by every one.
case "${users:-0}" in
  0) ;;
  *) has sftpgo-keys.tar || fail "the backup has the users of the SFTP gateway ($users), and not its host keys: partners would refuse the restored server (docs/backup.md#back-up)" ;;
esac
if has sftpgo-keys.tar; then
  open_file sftpgo-keys.tar | docker exec --interactive "$container" tar -tv -f - >"$work/keys" ||
    echo "listing the SFTP gateway's host keys" >>"$work/failed"
  check_failed
  files=$(grep -c '^-' "$work/keys" || true)
  [ "$files" -gt 0 ] || fail "the SFTP gateway's host keys are empty in the backup"
  sftpgo_line="${sftpgo_line#none in this backup}"
  sftpgo_line="${sftpgo_line:+$sftpgo_line, }its host keys ($files files)"
fi
if has sftpgo-folders.tar; then
  open_file sftpgo-folders.tar | docker exec --interactive "$container" tar -t -f - >"$work/folders" ||
    echo "listing the SFTP gateway's folders" >>"$work/failed"
  check_failed
  sftpgo_line="${sftpgo_line#none in this backup}"
  sftpgo_line="${sftpgo_line:+$sftpgo_line, }its folders ($(wc -l <"$work/folders" | tr -d ' '))"
fi

# The configuration folder: files and folders only, and what the worker and the connectors need.
config_line="none in this backup: put back the configuration folder by hand"
if has config.tar; then
  open_file config.tar | docker exec --interactive "$container" tar -tv -f - >"$work/config" ||
    echo "listing the configuration" >>"$work/failed"
  check_failed
  odd=$(grep -v -E '^[-d]' "$work/config" | head -n 3 | tr '\n' ' ')
  [ -z "$odd" ] || fail "the configuration of the backup holds links or special files: $odd"
  files=$(grep -c '^-' "$work/config" || true)
  flows=$(awk '{ print $NF }' "$work/config" | sed -n 's|^\./flows/\([^/]*\)/.*|\1|p' | sort -u | wc -l | tr -d ' ')
  endpoints=$(awk '{ print $NF }' "$work/config" | grep -c '^\./connectors/connectors\.json$' || true)
  if [ "$endpoints" = 1 ]; then
    config_line="$files files: $flows flow folders, connectors/connectors.json"
  else
    config_line="$files files: $flows flow folders, no connectors/connectors.json"
  fi
  if awk '{ print $NF }' "$work/config" | grep -q -E '^\./(secrets|alertmanager)/.'; then
    config_line="$config_line, its secrets"
  else
    config_line="$config_line; secrets/ kept apart"
  fi
fi

# 4. The archive: every object has the hash it is named by, and every object the database refers
# to is there. The objects are unpacked in the throwaway container, and go with it.
# A database where no migration ran (a stack only started) has no table of Libredi.
schema=$(psql_verify --command="SELECT to_regclass('api.archive_objects') IS NOT NULL AND to_regclass('libredi_migrations.applied') IS NOT NULL")
referenced=0
if [ "$schema" = t ]; then
  referenced=$(psql_verify --command="SELECT count(*) FROM api.archive_objects")
fi
if [ -n "$archived" ]; then
  if [ -n "$encrypted" ]; then
    open_file archive.tar | docker exec --interactive "$container" sh -c \
      'mkdir -p /tmp/verify && tar -x -C /tmp/verify' || echo "unpacking the archive" >>"$work/failed"
  else
    tar -C "$given" -cf - archive-objects | docker exec --interactive "$container" sh -c \
      'mkdir -p /tmp/verify && tar -x -C /tmp/verify && mv /tmp/verify/archive-objects /tmp/verify/objects' ||
      echo "copying the archive" >>"$work/failed"
  fi
  check_failed
  # Prints the damaged objects, then the missing ones, then the number of objects and of the
  # objects the database refers to. Each step writes a file, so that set -e sees it fail.
  docker exec --env SCHEMA="$schema" "$container" sh -c '
    set -eu
    cd /tmp/verify
    find objects -type f -exec sha256sum {} + >sums
    awk "{ n = split(\$2, part, \"/\"); if ((\$1 \"\") != (part[n] \"\")) print \"damaged \" part[n] }" sums
    find objects -type f >files
    sed "s|.*/||" files | sort >have
    : >need.raw
    if [ "$SCHEMA" = t ]; then
      psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 --tuples-only --no-align \
        --command="SELECT encode(sha256, '\''hex'\'') FROM api.archive_objects" >need.raw
    fi
    sort need.raw >need
    comm -13 have need | sed "s/^/missing /"
    echo "objects $(wc -l <have)"
    echo "referenced $(wc -l <need)"
  ' >"$work/archive" || fail "the archive could not be checked"
  damaged=$(grep -c '^damaged ' "$work/archive" || true)
  missing=$(grep -c '^missing ' "$work/archive" || true)
  objects=$(sed -n 's/^objects //p' "$work/archive")
  [ "$(sed -n 's/^referenced //p' "$work/archive")" = "$referenced" ] ||
    fail "the objects the database refers to could not all be listed"
  [ "$damaged" -eq 0 ] || fail "$damaged damaged archive objects: $(sed -n 's/^damaged //p' "$work/archive" | head -5 | tr '\n' ' ')"
  [ "$missing" -eq 0 ] || fail "$missing objects the database refers to are not in the backup: $(sed -n 's/^missing //p' "$work/archive" | head -5 | tr '\n' ' ')"
  # More is well: what was archived between the count and the copy.
  [ "$objects" -ge "${counted:-0}" ] ||
    fail "backup.txt counts $counted objects of the archive, and the backup has $objects: it was not copied whole"
  archive_line="$objects objects, every one intact, and all $referenced the database refers to"
  verdict="the backup restores, and its archive matches its database"
  # Right before the first message, whose file is archived before the api takes it, and once the retention
  # has removed every one; wrong when the database was emptied, or is another one's. Nothing here tells
  # which: it is said, and a person knows.
  if [ "$objects" -gt 0 ] && [ "$referenced" -eq 0 ]; then
    archive_line="$objects objects, every one intact, and the database refers to NONE of them"
    verdict="the backup restores, with an archive that its database knows nothing of"
    echo "verify-backup: WARNING: the backup has $objects objects of the archive, and its database refers to none of them. This is expected on an installation that has recorded no message yet, or has removed them all; otherwise, the database was emptied, or is not the one of this archive" >&2
  fi
elif [ "$referenced" -eq 0 ]; then
  archive_line="none in this backup, and the database refers to none"
  verdict="the backup restores, and it has no archive to check"
elif [ -n "$no_archive" ]; then
  archive_line="NOT CHECKED: the $referenced objects the database refers to are not in this backup (--no-archive)"
  verdict="the backup restores, without its archive, which was not checked (--no-archive)"
else
  fail "the database refers to $referenced objects of the archive, and none is in the backup: give backup.sh --archive or, when the archive is kept another way, give --no-archive here (docs/backup.md#verify)"
fi

# 5. What the backup holds.
if [ "$schema" = t ]; then
  migration=$(psql_verify --command="SELECT max(version) || ' (' || count(*) || ' applied)' FROM libredi_migrations.applied")
  messages=$(psql_verify --command="SELECT coalesce(sum(n), 0) || ' (' || coalesce(string_agg(state || ' ' || n, ', ' ORDER BY state), 'none') || ')' FROM (SELECT state, count(*) AS n FROM api.messages GROUP BY state) s")
else
  migration="none: no migration had run on this database"
  messages="none"
fi
queues=$(psql_verify --command="SELECT coalesce(string_agg(queue_name || ' ' || queue_length, ', ' ORDER BY queue_name), 'none') FROM pgmq.metrics_all()")
echo "Backup $given"
echo "  origin:             $origin"
sed -n 's/^created: /  created:            /p' "$backup/backup.txt" 2>/dev/null || true
echo "  latest migration:   $migration"
echo "  messages:           $messages"
echo "  archive:            $archive_line"
echo "  jobs in the queues: $queues"
echo "  SFTP gateway:       $sftpgo_line"
echo "  configuration:      $config_line"

if [ -n "$metrics" ]; then
  temporary=$(mktemp "$metrics/.libredi_backup_verify.prom.XXXXXX")
  cat >"$temporary" <<EOF
# HELP libredi_backup_last_verified_timestamp_seconds When scripts/verify-backup.sh last restored a backup successfully.
# TYPE libredi_backup_last_verified_timestamp_seconds gauge
libredi_backup_last_verified_timestamp_seconds $(date +%s)
EOF
  [ -z "$made" ] || cat >>"$temporary" <<EOF
# HELP libredi_backup_last_verified_created_timestamp_seconds When the backup that scripts/verify-backup.sh last restored successfully was made.
# TYPE libredi_backup_last_verified_created_timestamp_seconds gauge
libredi_backup_last_verified_created_timestamp_seconds $made
EOF
  chmod 0644 "$temporary"
  mv "$temporary" "$metrics/libredi_backup_verify.prom"
fi
echo "OK: $verdict"
