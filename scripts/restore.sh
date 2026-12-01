#!/bin/sh
# Restores a backup of scripts/backup.sh: the PostgreSQL database of the Compose stack and, when
# given, the folder of a filesystem archive. The database is REPLACED by the one of the backup.
#
#   scripts/restore.sh <backup folder> [--archive <archive folder>] --yes
#
# Everything is checked before anything changes. The stack must be running (docker compose up);
# stop the services that write (api, worker, connectors) first. See docs/backup.md.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
backup=""
archive=""
yes=""

usage() {
  echo "Usage: scripts/restore.sh <backup folder> [--archive <archive folder>] --yes" >&2
  exit 2
}
fail() {
  echo "restore: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --archive) [ $# -ge 2 ] || usage; archive=$2; shift 2 ;;
    --yes) yes=1; shift ;;
    -h | --help) usage ;;
    -*) echo "restore: unknown option $1" >&2; usage ;;
    *) [ -z "$backup" ] || usage; backup=$1; shift ;;
  esac
done
[ -n "$backup" ] || usage

compose() {
  docker compose --file "$repo/compose.yaml" "$@"
}

# 1. Check the backup.
[ -f "$backup/database.dump" ] && [ -f "$backup/SHA256SUMS" ] ||
  fail "$backup is not a backup of scripts/backup.sh"
(cd "$backup" && sha256sum --check --quiet SHA256SUMS) || fail "the database dump is damaged"
if [ -n "$archive" ]; then
  [ -d "$backup/archive-objects" ] || fail "$backup holds no archive objects"
  bad=$(find "$backup/archive-objects" -type f | while read -r file; do
    name=$(basename "$file")
    sum=$(sha256sum <"$file" | cut -d' ' -f1)
    [ "$sum" = "$name" ] || echo "$name"
  done)
  [ -z "$bad" ] || fail "damaged objects in the backup: $bad"
fi

if [ -z "$yes" ]; then
  echo "The backup is sound. Restoring REPLACES the database of the stack$([ -n "$archive" ] && echo " and adds the missing objects of $archive")." >&2
  echo "Run again with --yes to do it." >&2
  exit 2
fi

# 2. The database, in one transaction: on an error nothing is changed.
compose exec -T postgres pg_restore --username=libredi --dbname=libredi --clean --if-exists \
  --no-owner --single-transaction --exit-on-error <"$backup/database.dump" ||
  fail "pg_restore failed: the database is as it was before"

# 3. The archive: objects never change, so only missing or damaged ones are written.
restored=0
if [ -n "$archive" ]; then
  mkdir -p "$archive/objects"
  archive=$(cd "$archive" && pwd)
  restored=$(cd "$backup/archive-objects" && find . -type f | while read -r file; do
    name=$(basename "$file")
    target="$archive/objects/$file"
    if [ -f "$target" ] && [ "$(sha256sum <"$target" | cut -d' ' -f1)" = "$name" ]; then
      continue
    fi
    mkdir -p "$(dirname "$target")"
    rm -f "$target"
    cp "$file" "$target"
    chmod 0440 "$target"
    echo "$name"
  done | wc -l | tr -d ' ')
fi

echo "Restored the database and $restored archive objects from $backup"
