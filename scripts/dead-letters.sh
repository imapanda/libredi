#!/bin/sh
# The dead letters of a queue: what they are, and how to send them again or remove them, by the
# thousand (docs/operations.md#the-dead-letter-queue). Run it in the folder of the stack.
#
#   scripts/dead-letters.sh list  <queue>
#   scripts/dead-letters.sh send  <queue> [--limit N] [--group NAME] [--per-minute N] [--yes]
#   scripts/dead-letters.sh purge <queue> --older-than DAYS [--yes]
#
# list says how many letters there are by what may be done with them, whose they are, and why they
# were given up (the kind of the error, never its text, which can quote a partner's document).
#
# send puts letters back in their queue as new jobs: only those whose job is still to be done. A
# letter whose message was delivered or replayed stays: sending it would deliver the file twice.
# Send one first (--limit 1) to see that the cause is fixed. purge removes the letters that nobody
# needs any more, and never one whose job is still to be done. Both only say what they would do
# without --yes.
#
# Exit status: 0 done, 1 the database refused or does not answer, 2 wrong use.
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
batch=1000

usage() {
  [ "$#" -eq 0 ] || echo "dead-letters: $*" >&2
  sed -n '5,7s/^# *//p' "$0" >&2
  exit 2
}

number() {
  case "$2" in
    '' | *[!0-9]* | 0*) usage "$1 takes a whole number from 1" ;;
  esac
  [ "${#2}" -le 7 ] || usage "$1 is too large"
}

[ "$#" -ge 2 ] || usage
action=$1
queue=$2
shift 2
case "$action" in list | send | purge) ;; *) usage "unknown action: $action" ;; esac
case "$queue" in '' | *[!a-z0-9_]* | *_dlq) usage "name the queue itself, such as connectors_deliver" ;; esac
limit='' group='' pace='' days='' yes=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes) yes=1 && shift && continue ;;
  esac
  [ "$#" -ge 2 ] || usage "$1 needs a value, or is not an option"
  case "$action $1" in
    "send --limit") number "$1" "$2" && limit=$2 ;;
    "send --per-minute") number "$1" "$2" && pace=$2 ;;
    "send --group") group=$2 ;;
    "purge --older-than") number "$1" "$2" && days=$2 ;;
    *) usage "$1 is not an option of $action" ;;
  esac
  shift 2
done
[ "$action" != purge ] || [ -n "$days" ] || usage "purge needs --older-than DAYS"

# Every value goes to psql as a variable, quoted by psql: never into the text of a statement.
sql() {
  (cd "$repo" && docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --set=ON_ERROR_STOP=1 --quiet --no-psqlrc --set=queue="$queue" --set=group="$group" \
    --set=pace="$pace" --set=days="$days" "$@") || {
    echo "dead-letters: the database refused, or does not answer" >&2
    exit 1
  }
}

if [ "$action" = list ]; then
  sql --pset=footer=off <<'SQL'
SELECT fate, whose, cause, letters, first::timestamptz(0), last::timestamptz(0)
  FROM api.dead_letters(:'queue');
SQL
  exit 0
fi

if [ "$yes" -eq 0 ]; then
  if [ "$action" = send ]; then
    count=$(sql --tuples-only --no-align <<'SQL'
SELECT coalesce(sum(letters), 0) FROM api.dead_letters(:'queue')
  WHERE fate IN ('waits', 'alert') AND (:'group' = '' OR whose = :'group');
SQL
    )
    [ "$queue" != messages ] || count=0
    [ -z "$limit" ] || [ "$count" -le "$limit" ] || count=$limit
    echo "$count letters of $queue would be sent again. Add --yes to do it."
  else
    count=$(sql --tuples-only --no-align <<'SQL'
SELECT coalesce(sum(letters), 0) FROM api.dead_letters(:'queue')
  WHERE fate NOT IN ('waits', 'replay') AND first < now() - make_interval(days => :'days'::int);
SQL
    )
    echo "Up to $count letters of $queue would be removed. Add --yes to do it."
  fi
  exit 0
fi

# A transaction for each batch: what stops half-way has done whole batches, and can be run again.
done_so_far=0
after=0
while :; do
  size=$batch
  if [ -n "$limit" ]; then
    left=$((limit - done_so_far))
    [ "$left" -gt 0 ] || break
    [ "$left" -ge "$size" ] || size=$left
  fi
  if [ "$action" = send ]; then
    answer=$(sql --tuples-only --no-align --field-separator=' ' --set=size="$size" \
      --set=after="$after" --set=already="$done_so_far" <<'SQL'
SELECT moved, last_id FROM api.redrive_letters(:'queue', :'size'::int, :'after'::bigint,
  nullif(:'group', ''), nullif(:'pace', '')::int, :'already'::bigint);
SQL
    )
  else
    answer=$(sql --tuples-only --no-align --field-separator=' ' --set=size="$size" \
      --set=after="$after" <<'SQL'
SELECT removed, last_id FROM api.purge_letters(:'queue', make_interval(days => :'days'::int),
  :'size'::int, :'after'::bigint);
SQL
    )
  fi
  count=${answer%% *}
  done_so_far=$((done_so_far + count))
  [ "$count" -eq "$size" ] || break
  after=${answer#* }
done
if [ "$action" = send ]; then
  echo "$done_so_far letters of $queue sent again."
else
  echo "$done_so_far letters of $queue removed."
fi
