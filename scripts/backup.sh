#!/bin/sh
# Backs up what Libredi keeps: the PostgreSQL database of the Compose stack and, when given, the
# folder of a filesystem archive. Writes a new folder; never overwrites one.
#
#   scripts/backup.sh [--out <folder>] [--archive <archive folder>]
#
# The stack must be running (docker compose up). COMPOSE_PROJECT_NAME selects another project.
# Restore with scripts/restore.sh. See docs/backup.md.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
out="libredi-backup-$(date -u +%Y%m%dT%H%M%SZ)"
archive=""

usage() {
  echo "Usage: scripts/backup.sh [--out <folder>] [--archive <archive folder>]" >&2
  exit 2
}
fail() {
  echo "backup: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage; out=$2; shift 2 ;;
    --archive) [ $# -ge 2 ] || usage; archive=$2; shift 2 ;;
    -h | --help) usage ;;
    *) echo "backup: unknown argument $1" >&2; usage ;;
  esac
done

compose() {
  docker compose --file "$repo/compose.yaml" "$@"
}

[ ! -e "$out" ] || fail "$out already exists: give another --out"
if [ -n "$archive" ]; then
  [ -d "$archive/objects" ] || fail "$archive is not an archive folder (it has no objects/)"
fi

umask 077
mkdir -p "$out"

# The database, in the custom format of pg_dump: compressed, and restored object by object.
compose exec -T postgres pg_dump --username=libredi --dbname=libredi --format=custom --no-owner \
  >"$out/database.dump" || fail "pg_dump failed: is the stack running?"
[ -s "$out/database.dump" ] || fail "pg_dump wrote nothing"
compose exec -T postgres pg_restore --list <"$out/database.dump" >/dev/null ||
  fail "the dump cannot be read back"
version=$(compose exec -T postgres postgres --version | tr -d '\r')

# The archive: a file per object, named by the SHA-256 of its bytes, so each copy checks itself.
objects=0
if [ -n "$archive" ]; then
  cp -R "$archive/objects" "$out/archive-objects"
  bad=$(find "$out/archive-objects" -type f | while read -r file; do
    name=$(basename "$file")
    sum=$(sha256sum <"$file" | cut -d' ' -f1)
    [ "$sum" = "$name" ] || echo "$name"
  done)
  [ -z "$bad" ] || fail "damaged objects in the archive (restore them from an older backup): $bad"
  objects=$(find "$out/archive-objects" -type f | wc -l | tr -d ' ')
fi

(cd "$out" && sha256sum database.dump >SHA256SUMS)
cat >"$out/backup.txt" <<EOF
Libredi backup
created: $(date -u +%Y-%m-%dT%H:%M:%SZ)
database: $version
archive objects: $objects
EOF

echo "Backed up the database ($(wc -c <"$out/database.dump" | tr -d ' ') bytes) and $objects archive objects to $out"
