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
#   --metrics <folder>  write the result for the textfile collector of node_exporter, one file for
#                       each part: a file found damaged stays told until its part is read again,
#                       and a check that stopped until one of the same part goes to its end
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

# --metrics is the script's, the rest the check's.
metrics=""
left=$#
while [ "$left" -gt 0 ]; do
  option=$1
  shift
  left=$((left - 1))
  case "$option" in
    --metrics | --metrics=*)
      if [ "$option" != --metrics ]; then
        metrics=${option#*=}
      elif [ "$left" -gt 0 ]; then
        metrics=$1
        shift
        left=$((left - 1))
      fi
      [ -n "$metrics" ] || { echo "check-archive: --metrics takes a folder." >&2; exit 2; }
      ;;
    *) set -- "$@" "$option" ;;
  esac
done
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || {
    echo "check-archive: cannot write in the metrics folder $metrics" >&2
    exit 2
  }
  metrics=$(cd "$metrics" && pwd)
fi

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
# Its name lets one check run at a time. It writes its result in a file of the metrics folder that
# node_exporter does not read, renamed once whole.
status=0
written=""
if [ -n "$metrics" ]; then
  written=$(mktemp "$metrics/.libredi_archive_check.XXXXXX") || exit 2
  trap 'rm -f "$written"' EXIT
  # Stopped with the check (Ctrl-C, the timeout of a cron job): what it found is still to tell.
  trap : INT TERM HUP
  # For the user of the services to write, and for everyone only when it cannot be given to them.
  chown "$uid:$gid" "$written" 2>/dev/null || chmod 0666 "$written"
fi
docker compose run --rm --no-deps --no-TTY --name "${COMPOSE_PROJECT_NAME:-libredi}-check-archive" \
  --user "$uid:$gid" --volume "$archive:/var/lib/libredi/archive:ro" \
  --env LIBREDI_API_DB_PASSWORD= --env LIBREDI_WORKER_DB_PASSWORD= \
  --env LIBREDI_CONNECTORS_DB_PASSWORD= \
  ${written:+--volume "$written:/tmp/check-archive.prom" --env CHECK_ARCHIVE_METRICS=/tmp/check-archive.prom} \
  migrate node dist/check-archive.js "$@" || status=$?

# Gives the result its name, which is that of its part and of its kind: each waits for the next check
# of the same. Fails when there is none, or half of one.
publish() {
  [ "$(tail -n 1 "$written")" = "# end" ] || return 1
  head -n 1 "$written" | grep -q '^# check [a-z0-9_]*$' || return 1
  name=$(sed -n '1s/^# check //p' "$written")
  file="$metrics/libredi_archive_check${name:+_$name}"
  grep -q '^libredi_archive_check_files{' "$written" || return 1
  case "$name" in
    # It stopped as the one before it, which may have found something: this one did not.
    *unfinished) if [ "$status" != 1 ] && [ -e "$file.prom" ]; then return 0; fi ;;
    *) grep -q '^libredi_archive_check_timestamp_seconds{' "$written" || return 1 ;;
  esac
  chmod 0644 "$written" && mv "$written" "$file.prom" || return 1
  case "$name" in
    *unfinished) ;;
    # Every file was read: nothing that another check had found is still to tell.
    read) find "$metrics" -maxdepth 1 -name 'libredi_archive_check*.prom' ! -name "${file##*/}.prom" -delete ;;
    *) rm -f "${file}_unfinished.prom" ;;
  esac || echo "check-archive: older results in $metrics could not be removed, and are still told" >&2
}
case "$status" in
  0 | 2) ;;
  # Not sound. Its own code, since 1 is also what docker compose gives for a failure of its own.
  3) status=1 ;;
  *) echo "check-archive: the check did not run (exit code $status)" >&2; status=2 ;;
esac
if [ -n "$metrics" ] && ! publish; then
  echo "check-archive: its result is not in $metrics" >&2
  [ "$status" = 1 ] || status=2
fi
exit "$status"
