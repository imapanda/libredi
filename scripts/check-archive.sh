#!/bin/sh
# Checks the archive against the database: every file the database refers to is there, with its size
# (and with the bytes it was stored with, with --read), and how many files nothing refers to. It
# changes nothing: the archive is mounted read-only, the database session is read-only.
#
#   scripts/check-archive.sh                     a few minutes for a million files
#   scripts/check-archive.sh --read --part 3/30  reads a thirtieth of the archive, slowly
#   scripts/check-archive.sh --help
#
# Run it after a restore, and from cron (docs/operations.md, "The check of the archive"). Exit codes:
# 0, every file the database refers to is there; 1, some are missing or damaged; 2, the check could
# not be made to its end.
set -eu

cd "$(dirname "$0")/.."

# A setting: of the environment, or else of .env, without its quotes; the last one wins there, as for
# Compose.
setting() {
  eval "found=\${$1:-}"
  if [ -z "$found" ] && [ -e .env ]; then
    found=$(sed -n "s/^$1=//p" .env | tail -n 1 | sed -e "s/^[\"']//" -e "s/[\"']\$//")
  fi
  printf '%s' "$found"
}
archive=$(setting LIBREDI_ARCHIVE_PATH)
archive=${archive:-./data/archive}
uid=$(setting LIBREDI_UID)
gid=$(setting LIBREDI_GID)
if [ ! -d "$archive/objects" ]; then
  echo "check-archive: $archive holds no archive (no objects folder): is its volume mounted?" >&2
  exit 2
fi
archive=$(cd "$archive" && pwd)

# The container of `migrate` has what it takes and nothing more: the image of the api, the database's
# network and its owner's connection. Nothing of it is started again.
status=0
docker compose run --rm --no-deps --no-TTY --user "${uid:-$(id -u)}:${gid:-$(id -g)}" \
  --volume "$archive:/var/lib/libredi/archive:ro" \
  migrate node dist/check-archive.js "$@" || status=$?
case "$status" in
  0 | 2) exit "$status" ;;
  # Not sound. Its own code, since 1 is also what docker compose gives for a failure of its own.
  3) exit 1 ;;
  *) echo "check-archive: the check did not run (exit code $status)" >&2; exit 2 ;;
esac
