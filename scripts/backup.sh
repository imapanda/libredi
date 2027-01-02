#!/bin/sh
# Backs up what Libredi keeps: the PostgreSQL database of the Compose stack, its roles, the state of
# the SFTP gateway when the stack has one (its database and its host keys), the configuration folder
# that the connectors and the worker run on (endpoints, registries, alert settings) and, when
# given, the folder of a filesystem archive. Everything is encrypted with age
# (https://age-encryption.org) to public keys: the machine that backs up cannot read its backups,
# only the holder of a private key can. Writes a new folder; never overwrites one.
#
#   scripts/backup.sh --recipients <file> [--sign-key <file>] [--out <folder>]
#                     [--archive <archive folder>] [--config <folder> | --no-config]
#                     [--config-secrets] [--metrics <folder>]
#   scripts/backup.sh --plaintext [--sign-key <file>] [--out <folder>] [--archive <archive folder>]
#                     [--config <folder> | --no-config] [--metrics <folder>]
#
# --recipients  age public keys (age1...), one per line, as `age-keygen -y` prints them; default
#               $LIBREDI_BACKUP_RECIPIENTS. The private key must not be on this machine.
# --sign-key    an SSH private key of this machine (ssh-keygen -t ed25519), default
#               $LIBREDI_BACKUP_SIGNING_KEY: the checksums are signed with it, so that a restore
#               can prove the backup was made here and not by whoever can write where it is kept
#               (age encrypts to public keys: anyone can make a file they decrypt).
# --plaintext   no encryption: for a test, or a target that is encrypted by other means.
# --config      the configuration folder; default LIBREDI_CONFIG_PATH (of .env), or ./config, beside
#               compose.yaml, when it exists. Its secrets/ and alertmanager/ folders, which hold
#               passwords and keys, are left out: keep them apart, with .env (docs/backup.md).
# --no-config   leave the configuration folder out.
# --config-secrets  keep secrets/ and alertmanager/ in the backup too (encrypted backups only).
# --metrics     a folder read by the textfile collector of node_exporter: the time and size of the
#               backup are written there, for the alerts of infra/observability.
#
# age runs from the image of the stack's PostgreSQL, in a container with no network: nothing to
# install. The stack must be running (docker compose up). COMPOSE_PROJECT_NAME selects another
# project. Check a backup with scripts/verify-backup.sh, restore it with scripts/restore.sh.
# See docs/backup.md.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
out="libredi-backup-$(date -u +%Y%m%dT%H%M%SZ)"
archive=""
config=""
no_config=""
config_secrets=""
recipients="${LIBREDI_BACKUP_RECIPIENTS:-}"
sign_key="${LIBREDI_BACKUP_SIGNING_KEY:-}"
plaintext=""
metrics=""

usage() {
  [ $# -eq 0 ] || echo "backup: $*" >&2
  echo "Usage: scripts/backup.sh (--recipients <file> | --plaintext) [--sign-key <file>] [--out <folder>] [--archive <archive folder>] [--config <folder> | --no-config] [--config-secrets] [--metrics <folder>]" >&2
  exit 2
}
fail() {
  echo "backup: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage "$1 needs a value"; out=$2; shift 2 ;;
    --archive) [ $# -ge 2 ] || usage "$1 needs a value"; archive=$2; shift 2 ;;
    --config) [ $# -ge 2 ] || usage "$1 needs a value"; config=$2; shift 2 ;;
    --no-config) no_config=1; shift ;;
    --config-secrets) config_secrets=1; shift ;;
    --recipients) [ $# -ge 2 ] || usage "$1 needs a value"; recipients=$2; shift 2 ;;
    --sign-key) [ $# -ge 2 ] || usage "$1 needs a value"; sign_key=$2; shift 2 ;;
    --plaintext) plaintext=1; shift ;;
    --metrics) [ $# -ge 2 ] || usage "$1 needs a value"; metrics=$2; shift 2 ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) usage "unknown argument $1" ;;
  esac
done

# Compose as the operator runs it, from the folder of the stack: .env gives it its files (the
# published images of an installation, compose.override.yaml...) and its project.
compose() {
  (cd "$repo" && docker compose "$@")
}

if [ -n "$plaintext" ]; then
  [ -z "$recipients" ] || fail "give --recipients or --plaintext, not both"
else
  [ -n "$recipients" ] ||
    fail "give the public keys to encrypt to (--recipients or LIBREDI_BACKUP_RECIPIENTS), or --plaintext"
  [ -f "$recipients" ] && [ -r "$recipients" ] || fail "cannot read the recipients file $recipients"
  ! grep -q 'AGE-SECRET-KEY-' "$recipients" ||
    fail "$recipients holds a private key: give the public keys only (age-keygen -y), and keep the private key off this machine"
  grep -q -v -E '^[[:space:]]*(#|$)' "$recipients" || fail "$recipients names no public key"
  recipients=$(cd "$(dirname "$recipients")" && pwd)/$(basename "$recipients")
  # It is mounted into a container: --volume splits on ':'.
  case "$recipients" in *:* | *,*) fail "the path of the recipients file may not hold ':' or ','" ;; esac
fi
if [ -n "$sign_key" ]; then
  [ -f "$sign_key" ] && [ -r "$sign_key" ] || fail "cannot read the signing key $sign_key"
  command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen is needed to sign: install openssh-client"
  # A key with a passphrase asks for it, which nobody answers at night: after the whole backup.
  ssh-keygen -y -P '' -f "$sign_key" >/dev/null 2>&1 ||
    fail "$sign_key is not a private key without a passphrase, which is what signs a backup with nobody there (docs/backup.md#the-keys)"
fi
[ ! -e "$out" ] || fail "$out already exists: give another --out"
parent=$(dirname "$out")
[ -d "$parent" ] && [ -w "$parent" ] || fail "cannot write in $parent: create it, or give another --out"
if [ -n "$archive" ]; then
  [ -d "$archive/objects" ] || fail "$archive is not an archive folder (it has no objects/)"
fi
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || fail "cannot write in the metrics folder $metrics"
fi
if [ -n "$no_config" ]; then
  [ -z "$config" ] && [ -z "$config_secrets" ] || fail "give --config or --no-config, not both"
elif [ -n "$config" ]; then
  [ -d "$config" ] || fail "the configuration folder $config does not exist"
else
  # The folder that Compose mounts: LIBREDI_CONFIG_PATH of the environment, or of .env, relative to
  # compose.yaml.
  config=${LIBREDI_CONFIG_PATH:-$(sed -n 's/^LIBREDI_CONFIG_PATH=//p' "$repo/.env" 2>/dev/null |
    tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
  if [ -n "$config" ]; then
    # Set, but not there (a typo, a disk not mounted): the loss #455 is about, so it stops here.
    case "$config" in /*) ;; *) config="$repo/$config" ;; esac
    [ -d "$config" ] ||
      fail "LIBREDI_CONFIG_PATH names $config, which does not exist: fix it, or give --config or --no-config"
  else
    config="$repo/config"
    [ -d "$config" ] || config=""
  fi
fi
# The folder of Libredi holds .env (the password of the database, the private sealing keys) and the
# archive: taken for the configuration, they would go into the backup.
[ -z "$config" ] || [ ! -f "$config/compose.yaml" ] ||
  fail "$config is the folder of Libredi, not its configuration folder"
# A backup inside what it backs up would hold a part of itself, and each one all those before it.
here=$(cd "$parent" && pwd)/
for folder in "${archive:+$archive/objects}" "$config"; do
  [ -n "$folder" ] || continue
  case "$here" in "$(cd "$folder" && pwd)"/*) fail "$out is inside $folder, which is backed up: give another --out" ;; esac
done
if [ -n "$config_secrets" ]; then
  [ -z "$plaintext" ] || fail "--config-secrets needs an encrypted backup: passwords and keys never go unencrypted"
  [ -n "$config" ] || fail "--config-secrets: there is no configuration folder to back up"
fi

umask 077
work=$(mktemp -d)
created=""
cleanup() {
  status=$?
  rm -rf "$work"
  # A backup that failed half-way is removed, so that nothing mistakes it for a good one.
  if [ "$status" -ne 0 ] && [ -n "$created" ]; then
    chmod -R u+w "$out" 2>/dev/null || true
    rm -rf "$out"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Not a reason to go without a backup, but the one who reads cron's mail must know.
rotation=$(find "$repo/.rotation" -mindepth 1 -maxdepth 1 -type f ! -name lock ! -name replicas ! -name '*.new' 2>/dev/null | sed 's|.*/||' | sort | head -n 1)
again=$(sed -n 's/^COMMAND=//p' "$repo/.rotation/$rotation" 2>/dev/null | head -n 1)
[ -z "$rotation" ] ||
  echo "backup: a rotation of the secrets did not end: run scripts/rotate.sh ${again:-$rotation} again (docs/security-operations.md#rotations)" >&2

image=$(compose config --images postgres)
# age, from the image of PostgreSQL, as the caller, with no network, no capability and a read-only
# file system: it reads the bytes on its input and writes them encrypted on its output.
seal() {
  docker run --rm --interactive --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" \
    --volume "$recipients:/run/libredi/recipients:ro" --entrypoint age "$image" \
    --encrypt --recipients-file /run/libredi/recipients
}
# Writes its input to a file of the backup, encrypted unless --plaintext. A step of a pipeline that
# fails is written to $work/failed: sh has no pipefail.
store() {
  if [ -n "$plaintext" ]; then cat >"$out/$1"; else seal >"$out/$1.age"; fi || echo "age ($1)" >>"$work/failed"
}
psql_stack() {
  compose exec -T postgres psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 \
    --quiet --tuples-only --no-align "$@"
}

compose exec -T postgres pg_isready --username=libredi --dbname=libredi >/dev/null 2>&1 ||
  fail "the database does not answer: is the stack running?"
mkdir "$out"
created=1

# The roles the objects belong to and are granted to, which pg_dump leaves out (they belong to the
# cluster), so that a backup restores into a new PostgreSQL. Each role is created only when it is
# missing, with its password verifier: a restore never changes a role that exists. `libredi`, the
# superuser of the stack, is left out: its password is the one of .env. Every name and verifier is
# a quoted literal, which psql's \gexec turns into the statement at restore: nothing in a name can
# end a quote and run as SQL of its own.
{
  psql_stack <<'SQL' || echo "the query of the roles" >>"$work/failed"
SELECT format(
  'SELECT format(%L, %L, %L) WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = %L) \gexec',
  'CREATE ROLE %I WITH ' || CASE WHEN rolcanlogin THEN 'LOGIN' ELSE 'NOLOGIN' END
    || CASE WHEN rolinherit THEN ' INHERIT' ELSE ' NOINHERIT' END
    || ' CONNECTION LIMIT ' || rolconnlimit || ' PASSWORD %L',
  rolname, rolpassword, rolname)
FROM pg_catalog.pg_authid
WHERE rolname !~ '^pg_' AND rolname <> current_user AND NOT rolsuper
ORDER BY rolname;
SELECT format('GRANT %I TO %I;', g.rolname, m.rolname)
FROM pg_catalog.pg_auth_members a
JOIN pg_catalog.pg_roles g ON g.oid = a.roleid
JOIN pg_catalog.pg_roles m ON m.oid = a.member
WHERE g.rolname !~ '^pg_' AND m.rolname !~ '^pg_' AND NOT g.rolsuper
ORDER BY 1;
SQL
} | store roles.sql

# Lets a dump through, and fails the backup when it is not one: an empty one would look like the
# others once encrypted. A dump in the custom format starts with PGDMP (dd reads no byte more).
dump() {
  magic=$(dd bs=1 count=5 2>/dev/null)
  [ "$magic" = PGDMP ] || echo "pg_dump of $1 (it wrote no dump)" >>"$work/failed"
  printf '%s' "$magic"
  cat
}
# The database, in the custom format of pg_dump (compressed, restored object by object), with the
# owner of each object: the functions that services call run with the rights of libredi_owner.
{
  compose exec -T postgres pg_dump --username=libredi --dbname=libredi --format=custom ||
    echo "pg_dump" >>"$work/failed"
} | dump libredi | store database.dump
[ ! -s "$work/failed" ] || fail "$(tr '\n' ' ' <"$work/failed")failed"
if [ -n "$plaintext" ]; then
  compose exec -T postgres pg_restore --list <"$out/database.dump" >/dev/null ||
    fail "the dump cannot be read back"
fi
version=$(compose exec -T postgres postgres --version | tr -d '\r')
migration=$(psql_stack --command="SELECT coalesce(max(version)::text, 'none') FROM libredi_migrations.applied" 2>/dev/null || echo none)

# The archive: a file per object, named by the SHA-256 of its bytes, so each copy checks itself.
# A damaged object stops the backup: restore it from an older one first.
objects=0
if [ -n "$archive" ]; then
  # A link or a special file would make a backup that restore.sh refuses.
  odd=$(find "$archive/objects" ! -type f ! -type d) || fail "cannot list the objects of the archive"
  odd=$(printf '%s\n' "$odd" | head -n 5)
  [ -z "$odd" ] || fail "the archive holds links or special files, which a restore refuses: $odd"
  # One sha256sum for them all, not a few processes per object, which take hours for the archive
  # of a year. A name that sha256sum has to escape starts its line with a backslash; an object it
  # cannot read fails the check. Compared as strings, never as numbers.
  bad=$(cd "$archive/objects" && { find . -type f -exec sha256sum -- {} + || echo "unreadable"; } |
    awk '$0 == "unreadable" { print "(an object that cannot be read)"; next }
      { hash = $1 ""; name = substr($0, 67); sub(/.*\//, "", name)
        if (substr($0, 1, 1) == "\\" || hash != (name "")) print name }') ||
    fail "cannot check the objects of the archive"
  [ -z "$bad" ] || fail "damaged objects in the archive (restore them from an older backup): $bad"
  objects=$(find "$archive/objects" -type f | wc -l | tr -d ' ')
  if [ -n "$plaintext" ]; then
    cp -R "$archive/objects" "$out/archive-objects"
  else
    { tar -C "$archive" -cf - objects || echo "tar" >>"$work/failed"; } | store archive.tar
    [ ! -s "$work/failed" ] || fail "$(tr '\n' ' ' <"$work/failed")failed"
  fi
fi

# The configuration folder, as files: the connectors run the endpoints of connectors/, the worker
# reads the registries of registries/ and the alert settings of alerts/ (the database does not have
# them). secrets/ and alertmanager/ hold
# passwords and keys: kept apart with .env unless --config-secrets. Every file must be readable, or
# the backup stops: run it as LIBREDI_UID, who owns the folder, or as root.
config_line="none"
if [ -n "$config" ]; then
  if [ -n "$config_secrets" ]; then
    set --
    files=$(cd "$config" && find . -type f | wc -l | tr -d ' ')
  else
    set -- --exclude=./secrets --exclude=./alertmanager
    files=$(cd "$config" && find . \( -path ./secrets -o -path ./alertmanager \) -prune -o -type f -print |
      wc -l | tr -d ' ')
  fi
  { tar -C "$config" "$@" -cf - . || echo "tar of the configuration (run as its owner or as root)" >>"$work/failed"; } |
    store config.tar
  [ ! -s "$work/failed" ] || fail "$(tr '\n' ' ' <"$work/failed")failed"
  if [ -n "$config_secrets" ]; then
    config_line="$files files, its secrets included"
  else
    config_line="$files files, without secrets/ and alertmanager/ (kept apart)"
  fi
fi

# The SFTP gateway (profile sftp), when this stack has one: its database (the partners' users,
# their keys and the upload rule), its host keys, which partners pin (a server restored with new
# host keys would be refused by every partner), and the folders of its files, without the files:
# SFTPGo refuses a partner whose home folder is missing, and the files it keeps are copies of what
# is in the archive. The volumes are found by the labels Compose gives them, and read by root with
# no other right than reading.
sftpgo=""
# The answer first: a query that fails is not a stack without a gateway.
gateway=$(psql_stack --command="SELECT count(*) FROM pg_catalog.pg_database WHERE datname = 'sftpgo'" | tr -d '\r') || gateway=""
case "$gateway" in 0 | 1) ;; *) fail "cannot tell whether this stack has an SFTP gateway: PostgreSQL did not answer" ;; esac
if [ "$gateway" = 1 ]; then
  {
    compose exec -T postgres pg_dump --username=libredi --dbname=sftpgo --format=custom ||
      echo "pg_dump of sftpgo" >>"$work/failed"
  } | dump sftpgo | store sftpgo.dump
  sftpgo="its database"
fi
project=$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' \
  "$(compose ps --quiet postgres)") || fail "cannot find the Compose project of the database"
volume() {
  docker volume ls --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.volume=$1"
}
# Writes the tar of a volume (all of it, or its folders only) on the output. The list is written
# first, so that a failing find fails the step.
volume_tar() {
  docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL --cap-add DAC_READ_SEARCH \
    --security-opt no-new-privileges:true --user 0:0 --volume "$1:/volume:ro" --entrypoint sh \
    "$image" -c "cd /volume && $2 >/tmp/list && tar --numeric-owner --no-recursion -T /tmp/list -cf -"
}
keys=$(volume sftpgo-keys) || fail "cannot list the volumes of Docker"
data=$(volume sftpgo-data) || fail "cannot list the volumes of Docker"
# The database is there from the first start of PostgreSQL, its tables from the first one of the gateway.
# A gateway that lacks a volume does not stop the backup of all the rest: it is said, here and in
# backup.txt, and verify-backup.sh refuses the backup when partners' accounts need what is not there.
lacks=""
if [ "$gateway" = 1 ] && { [ -z "$keys" ] || [ -z "$data" ]; }; then
  started=$(compose exec -T postgres psql --username=libredi --dbname=sftpgo --quiet --tuples-only --no-align \
    --command="SELECT to_regclass('public.users') IS NOT NULL" | tr -d '\r') || started=""
  if [ "$started" != f ]; then
    [ -n "$keys" ] || lacks="its host keys (sftpgo-keys)"
    [ -n "$data" ] || lacks="${lacks:+$lacks, }its folders (sftpgo-data)"
  fi
fi
if [ -n "$keys" ]; then
  { volume_tar "$keys" "find ." || echo "tar of the SFTP gateway's host keys" >>"$work/failed"; } |
    store sftpgo-keys.tar
  sftpgo="${sftpgo:+$sftpgo, }its host keys"
fi
if [ -n "$data" ]; then
  { volume_tar "$data" "find . -type d" || echo "tar of the SFTP gateway's folders" >>"$work/failed"; } |
    store sftpgo-folders.tar
  sftpgo="${sftpgo:+$sftpgo, }its folders"
fi
[ ! -s "$work/failed" ] || fail "$(tr '\n' ' ' <"$work/failed")failed"

{
  echo "Libredi backup"
  echo "created: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "database: $version"
  echo "latest migration: $migration"
  echo "archive objects: $objects"
  echo "configuration: $config_line"
  echo "SFTP gateway: ${sftpgo:-none}${lacks:+; NO VOLUME FOUND for $lacks}"
  if [ -n "$plaintext" ]; then
    echo "encryption: none"
  else
    echo "encryption: age, to the public keys:"
    grep -v -E '^[[:space:]]*(#|$)' "$recipients" | sed 's/^/  /'
  fi
  if [ -n "$sign_key" ]; then
    echo "signed by: $(ssh-keygen -l -f "$sign_key" 2>/dev/null | cut -d' ' -f2 || echo "the key of --sign-key")"
  else
    echo "signed by: nobody"
  fi
} >"$out/backup.txt"

# The checksums of the files as they are on disk (encrypted or not), so that a backup is checked
# without its key; the objects of a plaintext archive are named by their SHA-256 already. Signed,
# they prove where the backup comes from.
(cd "$out" && find . -maxdepth 1 -type f | sed 's|^\./||' | sort | xargs sha256sum -- >"$work/sums" &&
  mv "$work/sums" SHA256SUMS)
if [ -n "$sign_key" ]; then
  ssh-keygen -Y sign -f "$sign_key" -n libredi-backup "$out/SHA256SUMS" 2>"$work/sign" ||
    fail "signing failed: $(cat "$work/sign")"
fi

bytes=$(($(du -sk "$out" | cut -f1) * 1024))
# The backup is whole: nothing that fails from here on takes it away.
created=""
[ -z "$lacks" ] ||
  echo "backup: WARNING: the SFTP gateway has a database, and this project has no volume for $lacks: partners would refuse a gateway restored without its host keys. If you do not run the gateway any more, drop its database, which docs/backup.md#back-up explains" >&2
echo "Backed up the database and $objects archive objects to $out ($bytes bytes$([ -n "$plaintext" ] && echo ", not encrypted"))"
if [ -n "$metrics" ]; then
  unsaid() { rm -f "${temporary:-}"; fail "the backup is in $out, whole; its time could not be written in $metrics, so the alert LibrediBackupMissing will say that there is none"; }
  temporary=""
  # Written aside and renamed, so that node_exporter never reads half a file.
  temporary=$(mktemp "$metrics/.libredi_backup.prom.XXXXXX" 2>/dev/null) || unsaid
  cat >"$temporary" <<EOF || unsaid
# HELP libredi_backup_last_success_timestamp_seconds When the last backup of scripts/backup.sh ended.
# TYPE libredi_backup_last_success_timestamp_seconds gauge
libredi_backup_last_success_timestamp_seconds $(date +%s)
# HELP libredi_backup_last_size_bytes The size of the last backup of scripts/backup.sh.
# TYPE libredi_backup_last_size_bytes gauge
libredi_backup_last_size_bytes $bytes
EOF
  { chmod 0644 "$temporary" && mv "$temporary" "$metrics/libredi_backup.prom"; } || unsaid
fi
