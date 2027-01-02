#!/bin/sh
# Before an upgrade: lists what the version you upgrade to would refuse in the data of the one
# that runs. Run it with the stack of the current version running and the code of the new version
# checked out (docs/upgrades.md, "Running an upgrade"); install.sh --upgrade runs it for you. Each
# file of scripts/upgrade-checks/ is a query that reads only; a row it returns is something to fix
# before starting the new version, unless the file gives an advice (`-- Advice:`): then it is
# something to look at after it.
#
#   scripts/check-upgrade.sh
#
# Exit status: 0 when no check found anything to fix, 1 when one did, 2 when the database could not be
# read. COMPOSE_PROJECT_NAME selects another stack, as for scripts/backup.sh.
set -eu

case "${1:-}" in
  "") ;;
  -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
  *) echo "check-upgrade: it takes no argument, not $1" >&2; echo "Usage: scripts/check-upgrade.sh" >&2; exit 2 ;;
esac
repo=$(cd "$(dirname "$0")/.." && pwd)
# The folder of the running stack: this one, or the installation that install.sh --upgrade checks
# with the checks of the version it is about to install (LIBREDI_STACK_DIR).
stack=${LIBREDI_STACK_DIR:-$repo}

compose() {
  (cd "$stack" && docker compose "$@")
}

compose exec -T postgres pg_isready --username=libredi --dbname=libredi >/dev/null 2>&1 || {
  echo "check-upgrade: the database does not answer: is the stack running?" >&2
  exit 2
}

found=0
for check in "$repo"/scripts/upgrade-checks/*.sql; do
  name=$(basename "$check" .sql)
  # Read only, whatever the file says: a check never changes the database.
  rows=$(compose exec -T -e PGOPTIONS="-c default_transaction_read_only=on" postgres \
    psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 --quiet --tuples-only \
    --no-align --field-separator=" | " <"$check") || {
    echo "check-upgrade: the check $name failed" >&2
    exit 2
  }
  if [ -n "$rows" ]; then
    # A check that gives an advice lists what the new version leaves as it is: it stops nothing.
    advice=$(sed -n 's/^-- Advice: //p' "$check")
    [ -n "$advice" ] || found=1
    echo "$name: $(sed -n 's/^-- Title: //p' "$check")"
    sed -n 's/^-- Columns: \(.*\)\.$/  \1/p' "$check"
    # Values come from files (a sender of an interchange): no control character reaches the
    # terminal.
    printf '%s\n' "$rows" | tr -d '\000-\010\013-\037\177' | sed 's/^/  /'
    [ -z "$advice" ] || echo "  $advice"
  fi
done

if [ "$found" -eq 0 ]; then
  echo "check-upgrade: nothing to fix before the upgrade"
fi
exit "$found"
