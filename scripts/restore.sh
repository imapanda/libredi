#!/bin/sh
# Restores a backup of scripts/backup.sh: the PostgreSQL database of the Compose stack, its roles,
# the SFTP gateway's database and host keys when the backup has them, the configuration folder when
# the backup has it and, when given, the folder of a filesystem archive. The databases and the host
# keys are REPLACED by those of the backup; the files of the configuration that the backup has
# replace those of the folder, and the others (its secrets/, kept apart) are left as they are.
# Each database is restored into an empty one, then takes the place of the one in use, which is set
# aside under the name <database>_before_<time>: what came in since the backup can still be read
# there, and a backup of an earlier version restores as well (docs/upgrades.md, "Rolling back").
#
#   scripts/restore.sh <backup folder> (--signer <file> | --unsigned) [--identity <file>]
#                      [--archive <archive folder>] [--allow-missing-objects]
#                      [--config <folder> | --no-config]
#                      (--keep-numbering | --advance-numbering <n> | --no-advance)
#                      [--skip-room-check] --yes
#
# --signer    the SSH public key of the machine that made the backup (backup.sh --sign-key), default
#             $LIBREDI_BACKUP_SIGNER: a backup it did not sign is refused. A restore runs the SQL of
#             the backup as the superuser, so it must come from your server; age proves nothing
#             about who wrote a file.
# --unsigned  restore a backup without checking where it comes from (an old or unsigned backup).
# --identity  the age private key of an encrypted backup; default $LIBREDI_BACKUP_IDENTITY.
# --archive   the folder of the archive: it gets back the objects it lacks. Every object that the
#             database of the backup refers to must be in the backup or there already; without
#             --archive, nothing checks them.
# --allow-missing-objects  restore although some are in neither: the files of their messages are
#             lost, and the rest is not.
# --config    where the configuration folder of the backup goes; default LIBREDI_CONFIG_PATH (of
#             .env), or ./config, beside compose.yaml, which scripts/init-env.sh creates. Restored
#             as root, its files are given to the owner of the folder (LIBREDI_UID).
# --no-config leave the configuration folder as it is.
#
# The backup takes the numbering of the interchanges and messages (UNB 0020, UNH 0062) back to when
# it was made: what partners were sent since would be numbered again, and a partner takes a reference
# used twice for a duplicate. So one of these is asked for, and applied before any service numbers:
# --keep-numbering  each counter goes on from the database in use, when that is the one that numbered
#             what was sent since the backup: a rollback, or data deleted by mistake.
# --advance-numbering  moves every counter <n> past where the backup left it, when that database is
#             lost: <n> is more than any partner was sent since (docs/disaster-recovery.md).
# --no-advance  nothing was sent to a partner since the backup.
#
# --skip-room-check  go on although the disk of the database seems too small for the restored
#             databases beside those in use (an estimate, from their size and the dumps').
#
# Everything is checked, decrypted and unpacked before anything changes. PostgreSQL must be running;
# stop the services that use it first (api, worker, connectors, sftp-gateway). See docs/backup.md.
set -eu
# sort and comm must agree on the order, whatever the language of the host.
LC_ALL=C
export LC_ALL

repo=$(cd "$(dirname "$0")/.." && pwd)
backup=""
archive=""
config=""
no_config=""
identity="${LIBREDI_BACKUP_IDENTITY:-}"
signer="${LIBREDI_BACKUP_SIGNER:-}"
unsigned=""
yes=""
advance=""
no_advance=""
allow_missing=""
keep_numbering=""
skip_room=""

usage() {
  echo "Usage: scripts/restore.sh <backup folder> (--signer <file> | --unsigned) [--identity <file>] [--archive <archive folder>] [--allow-missing-objects] [--config <folder> | --no-config] (--keep-numbering | --advance-numbering <n> | --no-advance) [--skip-room-check] --yes" >&2
  exit 2
}
aside=""
fail() {
  echo "restore: $*" >&2
  # Once the restored databases are in place, nobody must lose sight of the ones they replaced.
  [ -z "$aside" ] ||
    echo "restore: what was in use before, with what came in since the backup, is in:$aside. The same command again goes on after the databases." >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --archive) [ $# -ge 2 ] || usage; archive=$2; shift 2 ;;
    --config) [ $# -ge 2 ] || usage; config=$2; shift 2 ;;
    --no-config) no_config=1; shift ;;
    --advance-numbering) [ $# -ge 2 ] || usage; advance=$2; shift 2 ;;
    --no-advance) no_advance=1; shift ;;
    --allow-missing-objects) allow_missing=1; shift ;;
    --keep-numbering) keep_numbering=1; shift ;;
    --skip-room-check) skip_room=1; shift ;;
    --identity) [ $# -ge 2 ] || usage; identity=$2; shift 2 ;;
    --signer) [ $# -ge 2 ] || usage; signer=$2; shift 2 ;;
    --unsigned) unsigned=1; shift ;;
    --yes) yes=1; shift ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    -*) echo "restore: unknown option $1" >&2; usage ;;
    *) [ -z "$backup" ] || usage; backup=$1; shift ;;
  esac
done
[ -n "$backup" ] || usage
[ -z "$config" ] || [ -z "$no_config" ] || fail "give --config or --no-config, not both"
case "$advance" in
  "") ;;
  *[!0-9]* | 0*) fail "--advance-numbering takes a whole number above 0" ;;
esac
case "${keep_numbering:+1}${advance:+1}${no_advance:+1}" in
  "" | 1) ;;
  *) fail "give one of --keep-numbering, --advance-numbering and --no-advance" ;;
esac
[ -n "$signer" ] || [ -n "$unsigned" ] ||
  fail "give the public key of the server that signed the backup (--signer), or --unsigned to restore it without checking where it comes from"
# An installation that install.sh made from the kept settings of a lost machine: what was sent
# after the backup must not be numbered again (docs/disaster-recovery.md, step 4).
recovering=""
if [ -f "$repo/.libredi-install" ] && grep -q '^state=awaiting-restore$' "$repo/.libredi-install"; then
  recovering=1
  [ -n "$advance" ] || [ -n "$no_advance" ] ||
    fail "this installation waits for the restore of a lost machine: give --advance-numbering <n>, past what partners were sent since the backup (docs/disaster-recovery.md), or --no-advance if nothing was sent since"
fi
[ -n "$keep_numbering$advance$no_advance" ] ||
  fail "the backup takes the numbering of interchanges back to when it was made, and a partner drops a reference it has seen: give --keep-numbering to go on from the database in use (a rollback, data deleted by mistake), --advance-numbering <n> when that database is lost, past what partners were sent since (docs/disaster-recovery.md), or --no-advance if nothing was sent since"

# Compose as the operator runs it, from the folder of the stack: .env gives it its files (the
# published images of an installation, compose.override.yaml...) and its project.
compose() {
  (cd "$repo" && docker compose "$@")
}
# A file mounted into a container: --volume splits on ':'.
absolute() {
  path=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
  case "$path" in *:* | *,*) fail "the path $path may not hold ':' or ','" ;; esac
  echo "$path"
}

umask 077
work=$(mktemp -d)
copy=""
staging=""
restoring=""
cleanup() {
  status=$?
  rm -rf "$work" "${copy:-$work}"
  if [ -n "$restoring" ]; then
    # Half restored, and never in use: the next run would drop them too.
    # shellcheck disable=SC2086 # a list of databases
    for database in $restoring; do
      compose exec -T postgres dropdb --username=libredi --if-exists --force "$database" \
        >/dev/null 2>&1 </dev/null ||
        echo "restore: $database, half restored, may take room on the disk until the next restore drops it" >&2
    done
  fi
  if [ -n "$staging" ]; then
    # Its folders only: its files are linked into the archive, and share their modes with it.
    find "$staging" -type d -exec chmod u+w {} + 2>/dev/null || true
    rm -rf "$staging"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# One restore of this stack at a time: a second one would drop the database that the first fills.
if command -v flock >/dev/null 2>&1; then
  exec 9<"$repo/compose.yaml"
  flock -n 9 || fail "another restore of this stack is running"
fi

# A rotation that stopped can have left .env with passwords that PostgreSQL does not have yet, or the
# other way round: the services would not start.
rotation=$(find "$repo/.rotation" -mindepth 1 -maxdepth 1 -type f ! -name lock ! -name replicas ! -name '*.new' 2>/dev/null | sed 's|.*/||' | sort | head -n 1)
again=$(sed -n 's/^COMMAND=//p' "$repo/.rotation/$rotation" 2>/dev/null | head -n 1)
[ -z "$rotation" ] ||
  fail "a rotation of the secrets did not end: run scripts/rotate.sh ${again:-$rotation} again first. With a database that is lost, it cannot end: move .rotation/$rotation to a place that only you read, then restore (docs/security-operations.md#a-rotation-that-cannot-end)"

# 1. Check the backup: where it comes from, then the checksums of its files, without the key. All on a
# copy that only the caller can write, so that what is restored, as the superuser, is what was checked,
# whoever can write where the backup is kept. Not the archive, whose objects are checked once they are
# out of reach too.
[ -f "$backup/SHA256SUMS" ] || fail "$backup is not a backup of scripts/backup.sh"
copy=$(mktemp -d "${TMPDIR:-/var/tmp}/libredi-backup.XXXXXX") || fail "cannot write in ${TMPDIR:-/var/tmp}"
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
fi
if [ -f "$backup/database.dump.age" ]; then
  encrypted=1
  [ -n "$identity" ] || fail "the backup is encrypted: give its private key with --identity"
  [ -f "$identity" ] && [ -r "$identity" ] || fail "cannot read the identity file $identity"
  identity=$(absolute "$identity")
elif [ -f "$backup/database.dump" ]; then
  encrypted=""
else
  fail "$backup is not a backup of scripts/backup.sh"
fi
# -c and no --quiet: the one form of GNU coreutils and of busybox (Alpine).
(cd "$backup" && sha256sum -c SHA256SUMS >/dev/null) || fail "the backup is damaged"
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
if [ -n "$archive" ]; then
  [ -f "$backup/archive.tar.age" ] || [ -d "$given/archive-objects" ] ||
    fail "$given holds no archive objects"
fi

image=$(compose config --images postgres)
# A container of the PostgreSQL image, as the caller, with no network, no capability and a
# read-only file system: for age, and to unpack what a backup holds away from the host.
contained() {
  docker run --rm --interactive --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" "$@"
}
# Writes a file of the backup on its output, decrypted with age when the backup is encrypted. The
# plain bytes only travel through a pipe. A step of a pipeline that fails is written to
# $work/failed: sh has no pipefail.
open_file() {
  if [ -n "$encrypted" ]; then
    contained --volume "$identity:/run/libredi/identity:ro" --entrypoint age "$image" \
      --decrypt --identity /run/libredi/identity <"$backup/$1.age"
  else
    cat "$backup/$1"
  fi || echo "decrypting $1" >>"$work/failed"
}
check_failed() {
  [ ! -s "$work/failed" ] || fail "$(tr '\n' ' ' <"$work/failed")failed: $1"
}
has() { [ -f "$backup/$1" ] || [ -f "$backup/$1.age" ]; }
# The statements of roles.sql must not reach the server's log: they hold password verifiers.
quiet_sql() {
  echo "SET client_min_messages = warning; SET log_min_error_statement = panic; SET log_statement = 'none';"
}

# 2. Decrypt everything once before changing anything: the wrong key, or a damaged file, stops here.
if [ -n "$encrypted" ]; then
  for file in roles.sql config.tar; do
    if has "$file"; then open_file "$file" >/dev/null; fi
  done
fi
# Reads a file of the backup to its end, through a command that fails when it is not what it should
# be: refused once Libredi's database is replaced, it would stop every new run at the same place.
readable() {
  if has "$1"; then
    open_file "$1" | contained --entrypoint sh "$image" -c \
      "$2 >/dev/null; status=\$?; cat >/dev/null; exit \$status" ||
      echo "reading $1" >>"$work/failed"
  fi
}
readable sftpgo.dump "pg_restore --list"
readable sftpgo-keys.tar "tar -t"
readable sftpgo-folders.tar "tar -t"
# The dump is read to its end too, for the objects of the archive that its database refers to: the
# column sha256 of its COPY, in hexadecimal. A dump cut before them stops here; one that is cut or
# damaged after them stops pg_restore below, whose transaction changes nothing. A database where no
# migration ran has none.
{
  {
    open_file database.dump | contained --entrypoint sh "$image" -c \
      'pg_restore --data-only --schema=api --table=archive_objects --file=-; status=$?
      cat >/dev/null; exit "$status"' ||
      echo "reading the dump of the database" >>"$work/failed"
  } | awk -F '\t' '
    /^COPY api\.archive_objects \(/ {
      columns = $0; sub(/^[^(]*\(/, "", columns); sub(/\).*/, "", columns)
      n = split(columns, name, ", ")
      for (i = 1; i <= n; i++) if (name[i] == "sha256") at = i
      reading = 1; next
    }
    $0 == "\\." { reading = 0 }
    reading { value = $at; sub(/^\\\\x/, "", value); print value }
  ' || echo "listing the objects of the database" >>"$work/failed"
} | sort >"$work/referenced" || echo "sorting the objects of the database" >>"$work/failed"
check_failed "nothing was changed"
strange=$(grep -c -v -E '^[0-9a-f]{64}$' "$work/referenced" || true)
[ "$strange" = 0 ] ||
  fail "cannot tell which objects of the archive the database of the backup refers to: nothing was changed"
if [ -n "$archive" ]; then
  [ -d "$archive" ] || fail "$archive does not exist"
  archive=$(absolute "$archive")
  if [ -n "$encrypted" ]; then
    # Unpacked by the tar of a container that sees nothing but the staging folder (beside the
    # archive, on its file system): a crafted file cannot write elsewhere.
    staging=$(mktemp -d "$archive/.restore.XXXXXX")
    open_file archive.tar | contained --volume "$staging:/staging" --entrypoint tar "$image" \
      -x -C /staging || echo "unpacking the archive" >>"$work/failed"
    check_failed "nothing was changed"
    objects="$staging/objects"
  else
    objects=$(cd "$given/archive-objects" && pwd)
  fi
  [ -d "$objects" ] || fail "the backup holds no objects/ folder"
  # Only folders and objects at their place: <2 hex>/<2 hex>/<64 hex>, named by their SHA-256.
  odd=$(find "$objects" ! -type f ! -type d | head -n 5)
  [ -z "$odd" ] || fail "the backup's archive holds links or special files: $odd"
  # One sha256sum for them all. A name that it has to escape starts its line with a backslash.
  bad=$(cd "$objects" && { find . -type f -exec sha256sum -- {} + || echo "unreadable"; } | awk '
    $0 == "unreadable" { print "(an object that cannot be read)"; next }
    { hash = $1 ""; file = substr($0, 67)
      if (file != "./" substr(hash, 1, 2) "/" substr(hash, 3, 2) "/" hash) print file }') ||
    fail "cannot check the objects of the backup: nothing was changed"
  [ -z "$bad" ] || fail "damaged or misplaced objects in the backup: $(echo "$bad" | head -n 5 | tr '\n' ' ')"
  # Every object the database refers to is in the backup, or intact in the archive already: a
  # message without its file can be neither read, sent again nor replayed, and nobody would know.
  (cd "$objects" && find . -type f) >"$work/files"
  sed 's|.*/||' "$work/files" >"$work/names"
  sort "$work/names" >"$work/held"
  comm -23 "$work/referenced" "$work/held" >"$work/not-held"
  sed 's|^\(..\)\(..\)|\1/\2/&|' "$work/not-held" >"$work/elsewhere"
  : >"$work/intact"
  if [ -s "$work/elsewhere" ] && [ -d "$archive/objects" ]; then
    # Those the archive has, then their hashes in one pass: no process for each of them.
    (cd "$archive/objects" && while read -r file; do
      if [ -f "$file" ]; then echo "$file"; fi
    done <"$work/elsewhere") >"$work/there"
    if [ -s "$work/there" ]; then
      # One that cannot be read is not there: sha256sum goes on with the others.
      (cd "$archive/objects" && xargs sha256sum -- <"$work/there") >"$work/there-sums" || true
      awk '{ n = split($2, part, "/"); if (($1 "") == (part[n] "")) print $2 }' \
        "$work/there-sums" >"$work/right"
      sort "$work/right" >"$work/intact"
    fi
  fi
  comm -23 "$work/elsewhere" "$work/intact" >"$work/nowhere"
  sed 's|.*/||' "$work/nowhere" >"$work/missing-objects"
  if [ -s "$work/missing-objects" ]; then
    missing="$(wc -l <"$work/missing-objects" | tr -d ' ') objects the database of the backup refers to are neither in the backup nor intact in $archive ($(head -n 5 "$work/missing-objects" | tr '\n' ' ' | sed 's/ $//'))"
    [ -n "$allow_missing" ] ||
      fail "$missing: nothing was changed. Put them back from another backup, or give --allow-missing-objects to restore without the files of their messages"
    echo "restore: $missing: the files of their messages are lost" >&2
  fi
elif [ -s "$work/referenced" ]; then
  echo "restore: --archive is not given: nothing checks that the archive has the $(wc -l <"$work/referenced" | tr -d ' ') objects the database refers to" >&2
fi

# The configuration folder: unpacked by the tar of a container that sees nothing but a staging
# folder, as the caller, then checked: files and folders only, nothing outside.
config_files=""
if has config.tar && [ -z "$no_config" ]; then
  if [ -z "$config" ]; then
    config=${LIBREDI_CONFIG_PATH:-$(sed -n 's/^LIBREDI_CONFIG_PATH=//p' "$repo/.env" 2>/dev/null |
      tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
    case "${config:=./config}" in /*) ;; *) config="$repo/$config" ;; esac
  fi
  [ -d "$config" ] ||
    fail "the configuration folder $config does not exist: run scripts/init-env.sh first, or give --config"
  config=$(absolute "$config")
  # Never the root or the folder of Libredi itself, and nothing a link could lead elsewhere: run as
  # root, the copy would write through a link, and the files go to the folder's owner.
  case "$config" in / | "$repo") fail "$config is not a configuration folder" ;; esac
  [ ! -f "$config/compose.yaml" ] || fail "$config is the folder of Libredi, not its configuration folder"
  links=$(find "$config" -type l | head -n 3 | tr '\n' ' ')
  [ -z "$links" ] || fail "the configuration folder holds symbolic links ($links): remove them, or restore with --no-config"
  mkdir "$work/config"
  open_file config.tar | contained --volume "$work/config:/staging" --entrypoint tar "$image" \
    -x -C /staging || echo "unpacking the configuration" >>"$work/failed"
  check_failed "nothing was changed"
  odd=$(find "$work/config" ! -type f ! -type d | head -n 5)
  [ -z "$odd" ] || fail "the backup's configuration holds links or special files: $odd"
  config_files=$(find "$work/config" -type f | wc -l | tr -d ' ')
elif [ -n "$config" ]; then
  fail "$given holds no configuration folder (a backup made before it was backed up, or with --no-config)"
fi

# The SFTP gateway's host keys and folders go back into the volumes of this stack (found by the
# labels Compose gives them), which must exist and not be in use.
keys=""
data=""
if has sftpgo.dump || has sftpgo-keys.tar || has sftpgo-folders.tar; then
  project=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' \
    "$(compose ps --quiet postgres)") || fail "the database does not run: start the stack first"
  volume() {
    found=$(docker volume ls --quiet --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.volume=$1")
    [ -n "$found" ] ||
      fail "the backup has the SFTP gateway's $1, and this stack has no volume for it: start the gateway once (COMPOSE_PROFILES=sftp docker compose up --wait), stop it, then restore"
    echo "$found"
  }
  if has sftpgo-keys.tar; then keys=$(volume sftpgo-keys); fi
  if has sftpgo-folders.tar; then data=$(volume sftpgo-data); fi
  [ -z "$(docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=sftp-gateway)" ] ||
    fail "the SFTP gateway runs: stop it first (docker compose stop sftp-gateway)"
fi

# psql on the maintenance database of the server, to create and rename the others.
admin_sql() {
  compose exec -T postgres psql --username=libredi --dbname=postgres --set=ON_ERROR_STOP=1 \
    --quiet --tuples-only --no-align "$@"
}
# A database in use cannot be renamed, and what a service writes during a restore would stay in the
# database that is set aside. Asked again just before the restored one takes its place.
# A few times: a check of cron that reads the database for a second is not a service that uses it.
nobody_connected() {
  tries=0
  while :; do
    connected=$(admin_sql --command="SELECT coalesce(string_agg(DISTINCT usename, ', '), '') FROM pg_catalog.pg_stat_activity
      WHERE datname IN ('libredi', 'sftpgo') AND usename IS NOT NULL AND pid <> pg_backend_pid()" </dev/null) ||
      fail "the database does not answer: start PostgreSQL first (docker compose up --detach --wait postgres)"
    [ -n "$connected" ] || return 0
    tries=$((tries + 1))
    [ "$tries" -lt 5 ] || break
    sleep 1
  done
  fail "the database is in use ($connected): stop the services first (docker compose stop api worker connectors sftp-gateway)${1:-}"
}
nobody_connected
# A run that stopped once the databases were in place (a volume, a folder it could not write) is
# taken up after them: restored again, they would set aside the ones of a moment ago, and hide the
# ones that hold the data. Until its end, a run leaves a mark on the database: the backup, and when.
digest=$(sha256sum <"$backup/SHA256SUMS" | cut -d ' ' -f 1)
stamp=$(date -u +%Y%m%d%H%M%S)
taken_up=""
mark=$(admin_sql --command="SELECT coalesce(shobj_description(oid, 'pg_database'), '')
  FROM pg_catalog.pg_database WHERE datname = 'libredi'" </dev/null) ||
  fail "cannot read the mark of an earlier restore"
numbering=${keep_numbering:+keep-numbering}${advance:+advance-numbering=$advance}${no_advance:+no-advance}
case "$mark" in
  "libredi-restore $digest "*" "[0-9]*)
    taken_up=1
    stamp=${mark##* }
    used=${mark#"libredi-restore $digest "}
    used=${used% *}
    # The counters are moved with the databases: another choice now would change nothing, while the
    # last message said that it did.
    [ "$used" = "$numbering" ] ||
      fail "a restore of this backup stopped after it had put the databases in place, with --$used: its numbering is done. Give the same option (written with a space) to finish it; to move the counters further, see docs/disaster-recovery.md, step 5"
    echo "A restore of this backup stopped after it had put the databases in place: going on after them."
    ;;
esac
# The restored databases are written beside those in use: the disk must hold both, or PostgreSQL
# stops on a full disk, with the database in use. An estimate: the size of those in use, or three
# times the dumps, which are compressed (the database in use of a new machine says nothing of the one
# to come), and 1 GiB for the journal (max_wal_size).
need=$(admin_sql --command="SELECT coalesce(sum(pg_database_size(datname)) / 1024, 0)::bigint
  FROM pg_catalog.pg_database WHERE datname IN ('libredi', 'sftpgo')") ||
  fail "cannot read the size of the databases"
room=$(compose exec -T postgres df -Pk /var/lib/postgresql </dev/null | awk 'NR == 2 { print $4 }')
case "$room" in '' | *[!0-9]*) fail "cannot read the room left on the disk of the database" ;; esac
dump=$(du -ck "$backup"/*.dump* | awk 'END { print $1 * 3 }')
[ "$need" -ge "$dump" ] || need=$dump
need=$((need + 1024 * 1024))
[ "$room" -gt "$need" ] || [ -n "$skip_room$taken_up" ] ||
  fail "the disk of the database has $((room / 1024)) MiB left, and the restore needs about $((need / 1024)) beside the databases in use: make room first (docs/backup.md, \"When the disk has no room for both\"), or go on with --skip-room-check if you know better"
counters="environment_id, partner_id, kind, next_value, prefix, width"
if [ -n "$keep_numbering" ] && [ -z "$taken_up" ]; then
  compose exec -T postgres psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 --quiet \
    --command="COPY (SELECT $counters FROM api.reference_counters) TO STDOUT" >"$work/counters" ||
    fail "cannot read the numbering of the database in use: give --advance-numbering <n> instead (docs/disaster-recovery.md)"
fi

if [ -z "$yes" ]; then
  echo "The backup is sound. Restoring REPLACES the database of the stack$([ -n "$config_files" ] && echo ", the $config_files files of the configuration in $config,")$([ -n "$archive" ] && echo " and adds the missing objects of $archive")." >&2
  echo "Run again with --yes to do it." >&2
  exit 2
fi

# 3. The roles, each created only when it is missing (a backup older than the roles file has none).
if has roles.sql; then
  { quiet_sql && open_file roles.sql; } | compose exec -T postgres psql --username=libredi \
    --dbname=libredi --set=ON_ERROR_STOP=1 --single-transaction --quiet >/dev/null ||
    echo "creating the roles" >>"$work/failed"
  check_failed "the data is as it was before"
fi

databases=""
sftpgo=""
if [ -z "$taken_up" ]; then
  # 4. The databases, each restored into an empty one beside the one in use, with the owner of each
  # object, then put in its place: until then the data is as it was, and nothing of it is mixed with
  # the backup's (a table that a newer version added would stay, and the next upgrade would fail on
  # it).
  # Creates $1_restoring, empty, with the owner of $1 and the rights to connect to it, which a dump
  # does not hold: those of $1, and on libredi those of the services' groups, but everyone may not
  # connect (PUBLIC), as to a database just created: the role of the SFTP gateway has no business in
  # Libredi's, nor the services in the gateway's.
  beside() {
    restoring="$restoring $1_restoring"
    admin_sql --set=db="$1" --set=new="$1_restoring" <<'SQL' >/dev/null || echo "creating the database $1_restoring" >>"$work/failed"
SET client_min_messages = warning;
DROP DATABASE IF EXISTS :"new" WITH (FORCE);
SELECT format('CREATE DATABASE %I OWNER %I', :'new', pg_get_userbyid(datdba))
FROM pg_catalog.pg_database WHERE datname = :'db' \gexec
REVOKE ALL ON DATABASE :"new" FROM PUBLIC;
SELECT format('GRANT %s ON DATABASE %I TO %s', a.privilege_type, :'new',
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END)
FROM pg_catalog.pg_database d,
  aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) AS a
WHERE d.datname = :'db' AND a.grantee <> d.datdba
  AND NOT (a.grantee = 0 AND a.privilege_type = 'CONNECT') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'new', rolname)
FROM pg_catalog.pg_roles
WHERE :'db' = 'libredi'
  AND rolname IN ('libredi_owner', 'libredi_api', 'libredi_worker', 'libredi_connectors') \gexec
SQL
  }
  # Restores the file $1 of the backup into the database $2, in one transaction.
  restore_into() {
    open_file "$1" | compose exec -T postgres pg_restore --username=libredi --dbname="$2" \
      --clean --if-exists --single-transaction --exit-on-error ||
      echo "pg_restore of $1" >>"$work/failed"
  }
  as_before="the databases are as they were before (roles that were missing were created)"
  beside libredi
  check_failed "$as_before"
  restore_into database.dump libredi_restoring
  check_failed "$as_before"
  # The numbering, past what was sent after the backup, before any service numbers again.
  if [ -n "$keep_numbering" ]; then
    # Counters never go back: one that the backup has, and that the database in use lacks or has
    # lower, says that this database is not the one that numbered since (a new machine, say).
    compose exec -T postgres psql --username=libredi --dbname=libredi_restoring --set=ON_ERROR_STOP=1 --quiet \
      --command="COPY (SELECT $counters FROM api.reference_counters) TO STDOUT" </dev/null >"$work/counters-backup" ||
      echo "reading the numbering of the backup" >>"$work/failed"
    check_failed "$as_before"
    behind=$(awk -F '\t' 'FILENAME == ARGV[1] { kept[$1 " " $2 " " $3] = $4; next }
      !(($1 " " $2 " " $3) in kept) || kept[$1 " " $2 " " $3] + 0 < $4 + 0 { print $1, $2, $3 }' \
      "$work/counters" "$work/counters-backup" | tr '\n' ',' | sed 's/,$//')
    [ -z "$behind" ] ||
      fail "the database in use is behind the backup for these counters (environment partner kind): $behind. It is not the one that numbered what partners were sent since the backup: give --advance-numbering <n> instead (docs/disaster-recovery.md, step 4); $as_before"
    # Nothing tells a database that numbered nothing from one that is not the right one.
    [ -s "$work/counters" ] || [ -s "$work/counters-backup" ] ||
      echo "restore: neither the backup nor the database in use has numbered an interchange: there was nothing to keep. If partners were sent some since the backup, it was from another database: give them a numbering past it before the services start (docs/disaster-recovery.md, step 4)" >&2
    {
      echo "CREATE TEMPORARY TABLE kept (environment_id smallint, partner_id bigint, kind text, next_value bigint, prefix text, width smallint);"
      echo "COPY kept ($counters) FROM STDIN;"
      cat "$work/counters"
      echo '\.'
      cat <<SQL
INSERT INTO api.reference_counters AS c ($counters)
SELECT $counters FROM kept
WHERE EXISTS (SELECT FROM api.partners p WHERE p.id = kept.partner_id AND p.environment_id = kept.environment_id)
ON CONFLICT (environment_id, partner_id, kind)
DO UPDATE SET next_value = greatest(c.next_value, excluded.next_value), updated_at = now();
SELECT environment_id || ' ' || partner_id || ' ' || kind || ' ' || next_value FROM kept
WHERE NOT EXISTS (SELECT FROM api.partners p WHERE p.id = kept.partner_id AND p.environment_id = kept.environment_id)
ORDER BY 1;
SQL
    } | compose exec -T postgres psql --username=libredi --dbname=libredi_restoring --quiet \
      --tuples-only --no-align --set ON_ERROR_STOP=1 --single-transaction >"$work/lost" ||
      echo "keeping the numbering" >>"$work/failed"
    check_failed "$as_before"
    [ ! -s "$work/lost" ] ||
      echo "restore: these counters (environment partner kind next) are of partners added after the backup, which it does not have: once the partner is entered again, give it a counter that goes on from there: $(tr '\n' ',' <"$work/lost" | sed 's/,$//')" >&2
  fi
  if [ -n "$advance" ]; then
    compose exec -T postgres psql --username=libredi --dbname=libredi_restoring --quiet --set ON_ERROR_STOP=1 \
      --command="UPDATE api.reference_counters SET next_value = next_value + $advance, updated_at = now()" \
      >/dev/null || echo "advancing the numbering" >>"$work/failed"
    check_failed "$as_before"
    # What the operator has to do by hand, one line for each: an empty list and one that could not be
    # read must not look the same.
    listed() {
      if ! compose exec -T postgres psql --username=libredi --dbname=libredi_restoring --quiet \
        --tuples-only --no-align --set ON_ERROR_STOP=1 --command="$1" >"$work/listed-rows" </dev/null; then
        echo "(they could not be listed: the error is above)"
        return
      fi
      tr '\n' ',' <"$work/listed-rows" | sed 's/,$//'
    }
    # A counter now past its width refuses to number, rather than repeat: say which, to widen them.
    full=$(listed "SELECT environment_id || ' ' || partner_id || ' ' || kind FROM api.reference_counters WHERE (width > 0 AND length(next_value::text) > width) OR length(prefix) + length(next_value::text) > 14")
    [ -z "$full" ] ||
      echo "restore: these counters (environment partner kind) are past their width and will refuse to number until widened: $full" >&2
    # A partner with outbound flows and no counter of interchanges at the backup starts again at 1:
    # what it was sent since, the advance cannot move past.
    bare=$(listed "SELECT p.environment_id || ' ' || p.id FROM api.partners p WHERE EXISTS (SELECT 1 FROM api.flows f WHERE f.partner_id = p.id AND f.direction = 'outbound') AND NOT EXISTS (SELECT 1 FROM api.reference_counters c WHERE c.partner_id = p.id AND c.kind = 'interchange') ORDER BY 1")
    [ -z "$bare" ] ||
      echo "restore: these partners (environment partner) send interchanges but had no counter at the backup: their numbering starts again at 1; give each a counter past what it was sent (docs/disaster-recovery.md, step 5): $bare" >&2
  fi

  # 5. The SFTP gateway: its database, created when missing (its role comes from roles.sql), then
  # restored like the other.
  databases="libredi"
  if has sftpgo.dump; then
    if [ "$(admin_sql --command="SELECT count(*) FROM pg_catalog.pg_database WHERE datname = 'sftpgo'")" = 0 ]; then
      owner=$(admin_sql --command="SELECT CASE WHEN EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'sftpgo') THEN 'sftpgo' ELSE 'libredi' END")
      { admin_sql --command="CREATE DATABASE sftpgo OWNER $owner" &&
        admin_sql --command="REVOKE ALL ON DATABASE sftpgo FROM PUBLIC"; } >/dev/null ||
        fail "the database of the SFTP gateway could not be created: $as_before"
    fi
    beside sftpgo
    check_failed "$as_before"
    restore_into sftpgo.dump sftpgo_restoring
    check_failed "$as_before"
    databases="libredi sftpgo"
    sftpgo="database"
  fi
  # Both take their place at once: the renames are one transaction. Nothing may be connected then, a
  # health check included, hence the few attempts.
  exchange() {
    {
      for database in $databases; do
        echo "SELECT pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = '$database';"
      done
      echo "BEGIN;"
      for database in $databases; do
        echo "ALTER DATABASE $database RENAME TO ${database}_before_$stamp;"
        echo "ALTER DATABASE ${database}_restoring RENAME TO $database;"
      done
      echo "COMMENT ON DATABASE libredi IS 'libredi-restore $digest $numbering $stamp';"
      echo "COMMIT;"
    } | admin_sql >/dev/null 2>"$work/exchange"
  }
  # Done already, when only the answer was lost: the names say it.
  exchanged() {
    [ "$(admin_sql --command="SELECT count(*) FROM pg_catalog.pg_database WHERE datname = 'libredi_before_$stamp'" </dev/null 2>/dev/null)" = 1 ]
  }
  # The planner's statistics, which a dump does not hold: without them, the first queries on large
  # tables take bad plans until PostgreSQL makes them by itself.
  for database in $databases; do
    compose exec -T postgres vacuumdb --username=libredi --dbname="${database}_restoring" \
      --analyze-only --quiet </dev/null ||
      echo "restore: no statistics yet for $database: PostgreSQL makes them by itself, the first queries may be slow" >&2
  done
  nobody_connected ", then run this again: a service was started meanwhile, and $as_before"
  tries=0
  until exchange || exchanged; do
    tries=$((tries + 1))
    [ "$tries" -lt 5 ] ||
      fail "the restored database cannot take the place of the one in use, which is as it was: $(head -n 3 "$work/exchange" | tr '\n' ' ')"
    sleep 1
  done
  restoring=""
fi
# What was in use, by its name; the database of a new installation holds nothing: it is not kept.
replaced=$(admin_sql --command="SELECT datname FROM pg_catalog.pg_database
  WHERE datname IN ('libredi_before_$stamp', 'sftpgo_before_$stamp') ORDER BY 1" </dev/null) ||
  fail "the restored databases are in place, but the names of those they replaced cannot be read (libredi_before_$stamp, sftpgo_before_$stamp): run this again"
for database in $replaced; do
  tables=$(compose exec -T postgres psql --username=libredi --dbname="$database" \
    --quiet --tuples-only --no-align --command="SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema', 'pgmq')" </dev/null) ||
    tables=unknown
  if [ "$tables" = 0 ]; then
    admin_sql --command="DROP DATABASE $database" </dev/null >/dev/null && continue
  fi
  aside="$aside $database"
done
[ -z "$aside" ] ||
  echo "The restored databases are in place. What was in use, with what came in since the backup, is set aside in:$aside"
# Unpacks a tar of the backup into a volume, as root with the rights to give files their owner:
# $3 runs before, the tar goes into the folder $4, then the rest of $4 runs.
into_volume() {
  open_file "$1" | docker run --rm --interactive --network none --read-only \
    --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER \
    --security-opt no-new-privileges:true --user 0:0 --volume "$2:/volume" --entrypoint sh "$image" \
    -c "$3 tar -x --numeric-owner -C $4" || echo "restoring $1" >>"$work/failed"
}
if [ -n "$keys" ]; then
  # Unpacked aside first, then put in place of the old keys: a cut stream leaves them as they were.
  into_volume sftpgo-keys.tar "$keys" "rm -rf /volume/.restoring && mkdir /volume/.restoring &&" \
    "/volume/.restoring && find /volume -mindepth 1 -maxdepth 1 ! -name .restoring -exec rm -rf {} + &&
    cd /volume/.restoring && find . -mindepth 1 -maxdepth 1 -exec mv {} /volume/ \\; &&
    cd / && rmdir /volume/.restoring"
  check_failed "the databases are restored, the SFTP gateway's host keys may be incomplete: run again"
  sftpgo="${sftpgo:+$sftpgo, }host keys"
fi
# The folders of the partners: created when missing, and the files that are there left alone.
if [ -n "$data" ]; then
  into_volume sftpgo-folders.tar "$data" "" /volume
  check_failed "the databases and host keys are restored, the SFTP gateway's folders may be incomplete: run again"
  sftpgo="${sftpgo:+$sftpgo, }folders"
fi

# The configuration: the files of the backup replace those of the folder, the others stay (the
# secrets/ that were kept apart). Restored as root, everything is given to the folder's owner, so
# that the services, which run as that user, can read it.
if [ -n "$config_files" ]; then
  # What the folder held, kept beside it (readable by the caller only: it holds the secrets too).
  before=""
  if [ -n "$(find "$config" -mindepth 1 -print -quit)" ]; then
    before="$config.before-restore-$(date -u +%Y%m%dT%H%M%SZ).tar"
    tar -C "$config" -cf "$before" . || echo "keeping the configuration as it was" >>"$work/failed"
    check_failed "the databases are restored, the configuration is as it was"
  fi
  # The folder keeps its own owner and mode: copying the staging folder's "." would give it theirs.
  root_owner=$(stat -c '%u:%g' "$config")
  root_mode=$(stat -c '%a' "$config")
  # With the modes of the backup (a file of secrets/ stays 600, a flow 644).
  cp -R -p "$work/config/." "$config/" || echo "copying the configuration" >>"$work/failed"
  if [ "$(id -u)" = 0 ]; then
    chown "$root_owner" "$config" || echo "giving $config back to $root_owner" >>"$work/failed"
    (cd "$work/config" && find . -mindepth 1) | while read -r path; do
      chown -h "$root_owner" "$config/$path" || echo "giving $path to $root_owner" >>"$work/failed"
    done
  fi
  chmod "$root_mode" "$config" || echo "giving $config back its mode" >>"$work/failed"
  check_failed "the databases are restored, the configuration may be incomplete: run again"
fi

# 6. The archive: objects never change, so only missing or damaged ones are written, a few
# processes for all of them (#503). Each is linked into place from a staging folder beside the
# archive, on its file system: a link appears whole, so no service ever reads half an object.
restored=0
if [ -n "$archive" ]; then
  # Folders and files as the archive makes them: readable by the group of the services.
  umask 027
  mkdir -p "$archive/objects"
  # Every name is <2 hex>/<2 hex>/<64 hex>, nothing to quote: looked at again, as the folder of a
  # backup that is not encrypted can have changed since.
  (cd "$objects" && find . -type f | sed 's|^\./||' | sort) >"$work/wanted"
  ! grep -qvxE '[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}' "$work/wanted" ||
    fail "the objects of the backup changed while it was restored: the database is restored, the archive is as it was"
  # Whose it is (contracts/archive): the database that it was of is replaced. One that still uses it
  # leaves its id again at its next sweep of retention.
  rm -rf "$archive/databases"
  # Those the archive has, and among them those whose bytes match their name, in one pass.
  (cd "$archive/objects" && while read -r file; do
    if [ -f "$file" ]; then echo "$file"; fi
  done <"$work/wanted") >"$work/present"
  : >"$work/good"
  if [ -s "$work/present" ]; then
    (cd "$archive/objects" && xargs sha256sum -- <"$work/present" >"$work/sums") ||
      echo "checking the objects of the archive" >>"$work/failed"
    check_failed "the database is restored, the archive is as it was: run again"
    awk '{ n = split($2, part, "/"); if (($1 "") == (part[n] "")) print $2 }' "$work/sums" |
      sort >"$work/good"
  fi
  comm -23 "$work/wanted" "$work/good" >"$work/write"
  if [ -s "$work/write" ]; then
    source=$objects
    case "$objects" in
      "$archive"/.restore.*) ;;
      *)
        # Not beside the archive (the folder of a backup that is not encrypted): its objects are
        # copied there first, so that they can be linked, and so that the backup is left as it is.
        staging=$(mktemp -d "$archive/.restore.XXXXXX")
        (cd "$objects" && xargs cp --parents -t "$staging" -- <"$work/write") ||
          echo "copying the objects beside the archive" >>"$work/failed"
        source=$staging
        # As they are now that nobody else can write them: the folder of the backup is another's.
        (cd "$source" && xargs sha256sum -- <"$work/write") >"$work/copied" ||
          echo "checking the objects that were copied" >>"$work/failed"
        check_failed "the database is restored, the archive is as it was: run again"
        changed=$(awk '{ n = split($2, part, "/"); if (($1 "") != (part[n] "")) print $2 }' "$work/copied" | head -n 5 | tr '\n' ' ')
        [ -z "$changed" ] ||
          fail "these objects of the backup changed while it was restored: $changed- the database is restored, the archive is as it was"
        ;;
    esac
    (cd "$source" && xargs chmod 0440 -- <"$work/write") || echo "the modes of the objects" >>"$work/failed"
    # Their folders, made under the archive's umask: cp --parents would copy those of the source,
    # which a plaintext backup keeps readable by its owner only.
    sed 's|/[^/]*$||' "$work/write" | sort -u | (cd "$archive/objects" && xargs mkdir -p --) ||
      echo "the folders of the objects" >>"$work/failed"
    check_failed "the database is restored, the archive is as it was: run again"
    # A link cannot cross file systems: when objects/ is one of its own, each object is copied under
    # a temporary name and renamed instead.
    linked=""
    if [ "$(stat -c %d "$source")" = "$(stat -c %d "$archive/objects")" ]; then linked=1; fi
    # A damaged one (rare) is replaced under a temporary name, then renamed over it.
    comm -12 "$work/present" "$work/write" >"$work/damaged"
    while read -r file; do
      target="$archive/objects/$file"
      { rm -f "$target.restoring" && if [ -n "$linked" ]; then
        ln "$source/$file" "$target.restoring"
      else
        cp "$source/$file" "$target.restoring"
      fi && mv -f "$target.restoring" "$target"; } ||
        { echo "replacing the object $file" >>"$work/failed"; break; }
    done <"$work/damaged"
    # The missing ones, linked in one pass.
    comm -23 "$work/write" "$work/damaged" >"$work/missing"
    if [ ! -s "$work/failed" ] && [ -s "$work/missing" ]; then
      if [ -n "$linked" ]; then
        (cd "$source" && xargs cp -l --parents -t "$archive/objects" -- <"$work/missing") ||
          echo "linking the objects into the archive" >>"$work/failed"
      else
        while read -r file; do
          target="$archive/objects/$file"
          { rm -f "$target.restoring" &&
            cp "$source/$file" "$target.restoring" && mv -f "$target.restoring" "$target"; } ||
            { echo "writing the object $file" >>"$work/failed"; break; }
        done <"$work/missing"
      fi
    fi
    restored=$(wc -l <"$work/write" | tr -d ' ')
  fi
  check_failed "the database is restored, the archive is not complete: fix the cause and run again"
fi

# The secret files that the endpoints name, which a backup does not hold by default: put them back.
if [ -n "$config_files" ] && [ -f "$config/connectors/connectors.json" ]; then
  missing=$(grep -o '"/etc/libredi/secrets/[^"]*"' "$config/connectors/connectors.json" | tr -d '"' |
    sed 's|^/etc/libredi/secrets/||' | sort -u | while read -r name; do
      [ -e "$config/secrets/$name" ] || printf '%s ' "$name"
    done)
  [ -z "$missing" ] ||
    echo "restore: connectors.json names secret files that are not in $config/secrets: $missing- put them back from where you keep them, or the connectors will not start" >&2
fi
[ -z "${before:-}" ] || echo "The configuration as it was before is in $before"
# An installation that install.sh made from the kept settings of a lost machine waited for this
# restore, with PostgreSQL only: it may start now (docs/disaster-recovery.md).
if [ -n "$recovering" ]; then
  # A new file of a name of its own, then renamed: never one a link already names.
  if ! { marker=$(mktemp "$repo/.libredi-install.XXXXXX") &&
    sed 's/^state=awaiting-restore$/state=complete/' "$repo/.libredi-install" >"$marker" &&
    mv -f "$marker" "$repo/.libredi-install"; }; then
    fail "the backup is restored, but $repo/.libredi-install still says awaiting-restore: set state=complete in it before running install.sh again"
  fi
fi
# The end of this run: the same backup given again restores the databases again.
admin_sql --command="COMMENT ON DATABASE libredi IS NULL" </dev/null >/dev/null ||
  fail "all is restored, but the mark of this run stays on the database: run this again, or the next restore of this backup would leave the databases out"
# What the backup brings back that was taken away since it was made: an api token that was revoked, a
# partner's key that was replaced, a secret stored again because the one before had leaked. A restore
# cannot tell which of them matter: it names them, for a person to see to before the services start.
#
# active <file> <database> <query>: writes `key|state|label` for each thing that gives access.
active() {
  compose exec -T postgres psql --username=libredi --dbname="$2" --quiet --tuples-only --no-align \
    --field-separator='|' --set ON_ERROR_STOP=1 --command="$3" >"$1" 2>/dev/null </dev/null
}
# came_back <what> <database> <query> <what to do>
came_back() {
  all=""
  if ! active "$work/restored-rows" "$2" "$3"; then
    echo "  $1: could not be read. $4" >>"$work/back"
    return
  fi
  case " $aside " in
    *" $2_before_$stamp "*)
      if ! active "$work/replaced-rows" "$2_before_$stamp" "$3"; then
        echo "  $1: the ones of $2_before_$stamp could not be read, so nothing is compared. $4" >>"$work/back"
        return
      fi
      awk -F '|' 'FILENAME == ARGV[1] { state[$1] = $2; next }
        !($1 in state) { print $3; next } state[$1] != $2 { print $3 " (changed)" }' \
        "$work/replaced-rows" "$work/restored-rows" >"$work/names"
      ;;
    *)
      all=", all of them: there is nothing to compare with"
      cut -d '|' -f 3- "$work/restored-rows" >"$work/names"
      ;;
  esac
  count=$(grep -c . "$work/names" || true)
  [ "$count" -gt 0 ] || return 0
  more=""
  [ "$count" -le 20 ] || more=", and $((count - 20)) more"
  echo "  $1 ($count$all): $(head -n 20 "$work/names" | visible |
    awk '{ printf "%s%s", (NR > 1 ? ", " : ""), $0 }')$more. $4" >>"$work/back"
}
# A text of the database without what would rewrite the terminal or show nothing: controls (C0, C1),
# and the characters that change the direction of the text, as in check-go-live.sh.
c1=$(printf '\302[\200-\237]')
bidi=$(printf '\342\200[\213-\217\250-\256]|\342\201[\240-\257]|\330\234|\357\273\277')
visible() {
  LC_ALL=C tr -d '\000-\011\013-\037\177' |
    LC_ALL=C awk -v c1="$c1" -v bidi="$bidi" '{ gsub(c1, ""); gsub(bidi, ""); print }'
}
: >"$work/back"
# A name is shown as one field: without what separates them, or ends the line.
name_of() { printf '%s' "translate($1, E'|,\\n\\r', '    ')"; }
# One that is being retired works until the end it was given: it is listed with it, as another end set
# since is a change too.
came_back "API tokens" libredi "SELECT id, coalesce(revoked_at::text, 'active'), $(name_of name) || ' (' || role || ', ' || $(name_of id)
    || coalesce(', retired, and works until ' || to_char(revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC', '') || ')' FROM api.tokens
  WHERE (revoked_at IS NULL OR revoked_at > now()) AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at" \
  "Revoke again those you had revoked (console, API tokens), or before the api starts: docker compose exec postgres psql --username=libredi --dbname=libredi --command=\"UPDATE api.tokens SET revoked_at = now() WHERE id = '<id>'\""
came_back "secrets of endpoints" libredi "SELECT s.endpoint_id || '/' || s.field, s.updated_at, e.key || '/' || $(name_of p.name) || ' ' || s.field
  FROM api.endpoint_secrets s JOIN api.endpoints p ON p.id = s.endpoint_id JOIN api.environments e ON e.id = p.environment_id ORDER BY 1" \
  "Store again the value in use (console, Endpoints)"
if has sftpgo.dump; then
  # All that a row says but what the gateway counts by itself: a user narrowed since is one that changed.
  counted="ARRAY['id', 'created_at', 'updated_at', 'last_login', 'last_use_at', 'last_quota_update', 'used_quota_size', 'used_quota_files', 'used_upload_data_transfer', 'used_download_data_transfer', 'first_download', 'first_upload']"
  came_back "users of the SFTP gateway" sftpgo "SELECT $(name_of username), md5((to_jsonb(u) - $counted)::text), $(name_of username) FROM users u WHERE status = 1 ORDER BY 1" \
    "Give each the key and the addresses it has now, or disable it (scripts/sftp-gateway.sh user <name>)"
  came_back "administrators of the SFTP gateway" sftpgo "SELECT $(name_of username), md5((to_jsonb(a) - $counted)::text), $(name_of username) FROM admins a WHERE status = 1 ORDER BY 1" \
    "Disable those you had closed (docs/install.md#first-partner-over-sftp)"
  came_back "API keys of the SFTP gateway" sftpgo "SELECT $(name_of key_id), md5((to_jsonb(k) - $counted)::text), $(name_of name) FROM api_keys k
    WHERE expires_at = 0 OR expires_at > extract(epoch FROM now()) * 1000 ORDER BY 1" \
    "scripts/sftp-gateway.sh sweeper --new-key makes a new one and deletes the others"
fi
if [ -s "$work/back" ]; then
  made=$(sed -n 's/^created: //p' "$backup/backup.txt" | head -n 1 | LC_ALL=C tr -cd '0-9TZ:-')
  case " $aside " in
    *" libredi_before_$stamp "*)
      echo "These give access again, as when the backup was made${made:+ ($made)}, and were revoked, replaced or changed since:" ;;
    *)
      echo "These give access, as when the backup was made${made:+ ($made)}. Look for those you revoked, replaced or changed since:" ;;
  esac
  cat "$work/back"
fi
earlier=$(admin_sql --command="SELECT datname FROM pg_catalog.pg_database
  WHERE datname ~ '^(libredi|sftpgo)_before_[0-9]{14}\$' AND right(datname, 14) <> '$stamp' ORDER BY 1" </dev/null) ||
  earlier="(they could not be listed)"
[ -z "$earlier" ] ||
  echo "Set aside by earlier restores, and still on the disk: $(echo "$earlier" | tr '\n' ' ')"
if [ -n "$aside" ]; then
  echo "What was in use is set aside, as databases of the same server:$aside"
  echo "They hold what came in since the backup, and take its room on the disk. Once you no longer need them:"
  for database in $aside; do
    echo "  docker compose exec postgres dropdb --username=libredi $database"
  done
fi
echo "Restored the database$([ -n "$sftpgo" ] && echo ", the SFTP gateway's $sftpgo")$([ -n "$config_files" ] && echo ", $config_files files of the configuration") and $restored archive objects from $given$([ -n "$advance" ] && echo ", every counter of references advanced by $advance")"
