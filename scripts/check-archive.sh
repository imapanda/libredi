#!/bin/sh
# Checks the archive against the database: every file the database refers to is there, with its size
# (and with the bytes it was stored with, with --read), and how many files nothing refers to. It
# changes nothing: the archive is mounted read-only, the database session is read-only.
#
#   scripts/check-archive.sh [options]
#
#   --read              read every file too, and check that its bytes are those it was stored with
#   --rate <MiB/s>      with --read: the most to read in a second (default 20; 0 for no limit)
#   --part <k>/<n>      check one part of n only: with --read, a night for each part
#   --after <address>   go on after this address, which an interrupted check gives
#   --orphans           list the files that nothing refers to, not only their number
#   --database <name>   check against another database of the same server (a restored copy)
#   --json              one JSON object per line: each finding, then the summary
#
# Exit codes: 0, every file the database refers to is there (and intact, with --read); 1, some are
# missing or damaged, whether or not the check went to its end; 2, it could not be made to its end, and
# found nothing wrong before. docs/operations.md, "The check of the archive", says what to do.
#
# Run it as the user that runs the stack, after a restore and from cron. One at a time.
set -eu

for option in "$@"; do
  case "$option" in
    -h | --help) sed -n '2,/^set /p' "$0" | sed -e '/^set /d' -e 's/^# \{0,1\}//'; exit 0 ;;
  esac
done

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
if [ -z "$uid" ] || [ -z "$gid" ]; then
  echo "check-archive: LIBREDI_UID and LIBREDI_GID are not in .env: run scripts/init-env.sh first." >&2
  exit 2
fi
# Docker would make a folder that is not there, and the check find it empty.
if [ ! -d "$archive" ]; then
  echo "check-archive: $archive is not there, or $(id -un) may not see it." >&2
  exit 2
fi
# Its parent is enough: the folder itself may be closed to the user of the stack.
archive="$(cd "$(dirname "$archive")" && pwd)/$(basename "$archive")"

# The container of `migrate` has what it takes: the image of the api, the database's network and its
# owner's connection, without the passwords it sets for the services. Nothing of it is started again.
# Its name lets one check run at a time.
status=0
docker compose run --rm --no-deps --no-TTY --name "${COMPOSE_PROJECT_NAME:-libredi}-check-archive" \
  --user "$uid:$gid" --volume "$archive:/var/lib/libredi/archive:ro" \
  --env LIBREDI_API_DB_PASSWORD= --env LIBREDI_WORKER_DB_PASSWORD= \
  --env LIBREDI_CONNECTORS_DB_PASSWORD= \
  migrate node dist/check-archive.js "$@" || status=$?
case "$status" in
  0 | 2) exit "$status" ;;
  # Not sound. Its own code, since 1 is also what docker compose gives for a failure of its own.
  3) exit 1 ;;
  *) echo "check-archive: the check did not run (exit code $status)" >&2; exit 2 ;;
esac
