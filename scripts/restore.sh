#!/bin/sh
# Restores a backup of scripts/backup.sh: the PostgreSQL database of the Compose stack, its roles,
# the SFTP gateway's database and host keys when the backup has them, the configuration folder when
# the backup has it and, when given, the folder of a filesystem archive. The databases and the host
# keys are REPLACED by those of the backup; the files of the configuration that the backup has
# replace those of the folder, and the others (its secrets/, kept apart) are left as they are.
#
#   scripts/restore.sh <backup folder> (--signer <file> | --unsigned) [--identity <file>]
#                      [--archive <archive folder>] [--allow-missing-objects]
#                      [--config <folder> | --no-config]
#                      [--advance-numbering <n> | --no-advance] --yes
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
# --advance-numbering  moves every counter of interchange and message references (UNB 0020, UNH
#             0062) <n> past where the backup left it, before any service numbers again: what was
#             sent to partners after the backup is never numbered twice (docs/disaster-recovery.md).
#             An installation waiting for the restore of a lost machine needs it, or --no-advance.
#
# Everything is checked, decrypted and unpacked before anything changes. PostgreSQL must be running
# (docker compose up), and the services that write stopped: the restore refuses while the api, the
# worker or the connectors run, or the sftp-gateway when the backup has its state.
# See docs/backup.md.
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

usage() {
  echo "Usage: scripts/restore.sh <backup folder> (--signer <file> | --unsigned) [--identity <file>] [--archive <archive folder>] [--allow-missing-objects] [--config <folder> | --no-config] [--advance-numbering <n> | --no-advance] --yes" >&2
  exit 2
}
fail() {
  echo "restore: $*" >&2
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
    --identity) [ $# -ge 2 ] || usage; identity=$2; shift 2 ;;
    --signer) [ $# -ge 2 ] || usage; signer=$2; shift 2 ;;
    --unsigned) unsigned=1; shift ;;
    --yes) yes=1; shift ;;
    -h | --help) usage ;;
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
[ -z "$advance" ] || [ -z "$no_advance" ] || fail "give --advance-numbering or --no-advance, not both"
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
staging=""
cleanup() {
  status=$?
  rm -rf "$work"
  if [ -n "$staging" ]; then
    # Its folders only: its files are linked into the archive, and share their modes with it.
    find "$staging" -type d -exec chmod u+w {} + 2>/dev/null || true
    rm -rf "$staging"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 1. Check the backup: where it comes from, then the checksums of its files, without the key.
[ -f "$backup/SHA256SUMS" ] || fail "$backup is not a backup of scripts/backup.sh"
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
unlisted=$(cd "$backup" && sed -E 's/^[0-9a-f]{64} [ *]//' SHA256SUMS >"$work/listed" &&
  find . -mindepth 1 -maxdepth 1 ! -name SHA256SUMS ! -name SHA256SUMS.sig \
    ! \( -name archive-objects -type d \) | sed 's|^\./||' | while IFS= read -r name; do
    grep -qxF -e "$name" "$work/listed" || echo "$name"
  done) || fail "cannot list the files of $backup"
[ -z "$unlisted" ] ||
  fail "the backup holds files its checksums do not list, so nothing shows where they come from: $(echo "$unlisted" | head -n 5 | tr '\n' ' ')"
if [ -n "$archive" ]; then
  [ -f "$backup/archive.tar.age" ] || [ -d "$backup/archive-objects" ] ||
    fail "$backup holds no archive objects"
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
  for file in roles.sql sftpgo.dump sftpgo-keys.tar sftpgo-folders.tar config.tar; do
    if has "$file"; then open_file "$file" >/dev/null; fi
  done
fi
# The dump is read to its end too, for the objects of the archive that its database refers to: the
# column sha256 of its COPY, in hexadecimal. A dump cut before them stops here; one that is cut or
# damaged after them stops pg_restore below, whose transaction changes nothing. A database where no
# migration ran has none.
{
  {
    open_file database.dump | contained --entrypoint sh "$image" -c \
      'pg_restore --data-only --schema=api --table=archive_objects --file=-
       status=$?; cat >/dev/null; exit "$status"' ||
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
    objects=$(cd "$backup/archive-objects" && pwd)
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
      (cd "$archive/objects" && xargs sha256sum -- <"$work/there") >"$work/there-sums" ||
        fail "cannot read the objects of $archive: nothing was changed"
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
  fail "$backup holds no configuration folder (a backup made before it was backed up, or with --no-config)"
fi

# The SFTP gateway's host keys and folders go back into the volumes of this stack (found by the
# labels Compose gives them), which must exist and not be in use.
keys=""
data=""
project=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' \
  "$(compose ps --quiet postgres)") || fail "the database does not run: start the stack first"
runs() {
  [ -n "$(docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1")" ]
}
if has sftpgo.dump || has sftpgo-keys.tar || has sftpgo-folders.tar; then
  volume() {
    found=$(docker volume ls --quiet --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.volume=$1")
    [ -n "$found" ] ||
      fail "the backup has the SFTP gateway's $1, and this stack has no volume for it: start the gateway once (COMPOSE_PROFILES=sftp docker compose up --wait), stop it, then restore"
    echo "$found"
  }
  if has sftpgo-keys.tar; then keys=$(volume sftpgo-keys); fi
  if has sftpgo-folders.tar; then data=$(volume sftpgo-data); fi
  ! runs sftp-gateway || fail "the SFTP gateway runs: stop it first (docker compose stop sftp-gateway)"
fi

if [ -z "$yes" ]; then
  echo "The backup is sound. Restoring REPLACES the database of the stack$([ -n "$config_files" ] && echo ", the $config_files files of the configuration in $config,")$([ -n "$archive" ] && echo " and adds the missing objects of $archive")." >&2
  echo "Stop the services that write (docker compose stop api worker connectors sftp-gateway), then run again with --yes to do it." >&2
  exit 2
fi
# What they write during the restore would be lost, or stay beside the restored rows.
running=""
for service in api worker connectors; do
  if runs "$service"; then running="$running $service"; fi
done
[ -z "$running" ] ||
  fail "these services run, and would write during the restore:$running. Nothing was changed: stop them first (docker compose stop$running)"

# 3. The roles, each created only when it is missing (a backup older than the roles file has none).
if has roles.sql; then
  { quiet_sql && open_file roles.sql; } | compose exec -T postgres psql --username=libredi \
    --dbname=libredi --set=ON_ERROR_STOP=1 --single-transaction --quiet >/dev/null ||
    echo "creating the roles" >>"$work/failed"
  check_failed "the data is as it was before"
fi

# 4. The database, in one transaction: on an error no data is changed. Objects get back their owner.
open_file database.dump | compose exec -T postgres pg_restore --username=libredi --dbname=libredi \
  --clean --if-exists --single-transaction --exit-on-error ||
  echo "pg_restore" >>"$work/failed"
check_failed "the data is as it was before (roles that were missing were created)"
# The numbering, past what may have been sent after the backup, before any service numbers again.
if [ -n "$advance" ]; then
  compose exec -T postgres psql --username=libredi --dbname=libredi --quiet --set ON_ERROR_STOP=1 \
    --command="UPDATE api.reference_counters SET next_value = next_value + $advance, updated_at = now()" \
    >/dev/null || echo "advancing the numbering" >>"$work/failed"
  check_failed "the database is restored but its numbering is not advanced, and the rest is not restored yet: run this command again, which replaces the database and goes on"
  # A counter now past its width refuses to number, rather than repeat: say which, to widen them.
  full=$(compose exec -T postgres psql --username=libredi --dbname=libredi --quiet --tuples-only \
    --no-align --command="SELECT environment_id || ' ' || partner_id || ' ' || kind FROM api.reference_counters WHERE (width > 0 AND length(next_value::text) > width) OR length(prefix) + length(next_value::text) > 14" |
    tr '\n' ',' | sed 's/,$//') || full="(they could not be listed)"
  [ -z "$full" ] ||
    echo "restore: these counters (environment partner kind) are past their width and will refuse to number until widened: $full" >&2
  # A partner with outbound flows and no counter of interchanges at the backup starts again at 1:
  # what it was sent since, the advance cannot move past.
  bare=$(compose exec -T postgres psql --username=libredi --dbname=libredi --quiet --tuples-only \
    --no-align --command="SELECT p.environment_id || ' ' || p.id FROM api.partners p WHERE EXISTS (SELECT 1 FROM api.flows f WHERE f.partner_id = p.id AND f.direction = 'outbound') AND NOT EXISTS (SELECT 1 FROM api.reference_counters c WHERE c.partner_id = p.id AND c.kind = 'interchange') ORDER BY 1" |
    tr '\n' ',' | sed 's/,$//') || bare="(they could not be listed)"
  [ -z "$bare" ] ||
    echo "restore: these partners (environment partner) send interchanges but had no counter at the backup: their numbering starts again at 1; give each a counter past what it was sent (docs/disaster-recovery.md, step 5): $bare" >&2
fi

# 5. The SFTP gateway: its database, created when missing (its role comes from roles.sql), then
# restored like the other; its host keys replace those of the volume, with their owner.
sftpgo=""
if has sftpgo.dump; then
  psql_stack() {
    compose exec -T postgres psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 \
      --quiet --tuples-only --no-align "$@"
  }
  if [ "$(psql_stack --command="SELECT count(*) FROM pg_catalog.pg_database WHERE datname = 'sftpgo'")" = 0 ]; then
    owner=$(psql_stack --command="SELECT CASE WHEN EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'sftpgo') THEN 'sftpgo' ELSE 'libredi' END")
    psql_stack --command="CREATE DATABASE sftpgo OWNER $owner" >/dev/null ||
      fail "the database of the SFTP gateway could not be created"
  fi
  open_file sftpgo.dump | compose exec -T postgres pg_restore --username=libredi --dbname=sftpgo \
    --clean --if-exists --single-transaction --exit-on-error ||
    echo "pg_restore of sftpgo" >>"$work/failed"
  check_failed "Libredi's database is restored, the SFTP gateway's is as it was before"
  sftpgo="database"
fi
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
  # Every name has been checked above: <2 hex>/<2 hex>/<64 hex>, nothing to quote.
  (cd "$objects" && find . -type f | sed 's|^\./||' | sort) >"$work/wanted"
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
echo "Restored the database$([ -n "$sftpgo" ] && echo ", the SFTP gateway's $sftpgo")$([ -n "$config_files" ] && echo ", $config_files files of the configuration") and $restored archive objects from $backup$([ -n "$advance" ] && echo ", every counter of references advanced by $advance")"
