#!/bin/sh
# The dead letters of a queue: what they are, and how to send them again or remove them, by the
# thousand (docs/operations.md#the-dead-letter-queue). Run it in the folder of the stack.
#
#   scripts/dead-letters.sh list  <queue>
#   scripts/dead-letters.sh send  <queue> [--limit N] [--group NAME] [--per-minute N] [--yes]
#   scripts/dead-letters.sh send  <queue> --letter ID [--yes]
#   scripts/dead-letters.sh purge <queue> --older-than DAYS | --letter ID [--yes]
#
# list says how many letters there are by what may be done with them, whose they are, and why they
# were given up (the kind of the error, never its text, which can quote a partner's document).
#
# send puts letters back in their queue as new jobs: only those whose job is still to be done. A
# letter whose message was delivered or replayed stays: sending it would deliver the file twice. So
# does a mail that may have arrived (unsure): ask its recipient, then send that letter with --letter,
# or remove it with purge --letter. The worker sends alerts again by itself.
# Send one first (--limit 1) to see that the cause is fixed. It takes the letters there are when it
# starts, not those that fail again meanwhile. purge removes the letters that nobody needs any more,
# and never one whose job is still to be done, unless it is named. Both only show what they would take
# without --yes, and write what they did in the audit log.
#
# Exit status: 0 done, 1 the database refused or does not answer, 2 wrong use.
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
batch=1000

usage() {
  [ "$#" -eq 0 ] || echo "dead-letters: $*" >&2
  sed -n '5,8s/^# *//p' "$0" >&2
  exit 2
}

# A whole number from 1 to $3.
number() {
  case "$2" in
    '' | *[!0-9]* | 0*) usage "$1 takes a whole number from 1 to $3" ;;
  esac
  { [ "${#2}" -le 7 ] && [ "$2" -le "$3" ]; } || usage "$1 takes a whole number from 1 to $3"
}

# The id of a letter, a bigint.
letter_id() {
  case "$1" in
    '' | *[!0-9]* | 0*) usage "--letter takes the msg_id of a letter" ;;
  esac
  [ "${#1}" -le 18 ] || usage "--letter takes the msg_id of a letter"
}

[ "$#" -ge 2 ] || usage
action=$1
queue=$2
shift 2
case "$action" in list | send | purge) ;; *) usage "unknown action: $action" ;; esac
case "$queue" in '' | *[!a-z0-9_]* | *_dlq) usage "name the queue itself, such as connectors_deliver" ;; esac
limit='' group='' pace='' days='' letter='' yes=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes) yes=1 && shift && continue ;;
  esac
  [ "$#" -ge 2 ] || usage "$1 needs a value, or is not an option"
  case "$action $1" in
    "send --limit") number "$1" "$2" 9999999 && limit=$2 ;;
    "send --per-minute") number "$1" "$2" 9999999 && pace=$2 ;;
    "send --letter" | "purge --letter") letter_id "$2" && letter=$2 ;;
    "send --group")
      # Nothing would mean every group.
      [ -n "$2" ] || usage "--group takes a name of the column whose of list"
      group=$2
      ;;
    "purge --older-than") number "$1" "$2" 3650 && days=$2 ;;
    *) usage "$1 is not an option of $action" ;;
  esac
  shift 2
done
[ "$action" != purge ] || [ -n "$days$letter" ] || usage "purge needs --older-than DAYS, or --letter ID"
[ -z "$days" ] || [ -z "$letter" ] || usage "--older-than or --letter, not both"

# Every value goes to psql as a variable, quoted by psql: never into the text of a statement.
sql() {
  (cd "$repo" && docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --set=ON_ERROR_STOP=1 --quiet --no-psqlrc --pset=footer=off --set=queue="$queue" \
    --set=group="$group" --set=pace="$pace" --set=days="$days" --set=letter="$letter" "$@")
}
refused() {
  echo "dead-letters: the database refused, or does not answer" >&2
  exit 1
}

if [ "$action" = list ]; then
  sql <<'SQL' || refused
SELECT fate, whose, cause, letters, first::timestamptz(0), last::timestamptz(0)
  FROM api.dead_letters(:'queue');
SQL
  exit 0
fi

if [ "$yes" -eq 0 ]; then
  if [ "$action" = send ]; then
    sql <<'SQL' || refused
SELECT fate, whose, cause, letters, first::timestamptz(0), last::timestamptz(0)
  FROM api.dead_letters(:'queue', p_letter => nullif(:'letter', '')::bigint)
  WHERE (fate = 'waits' OR fate IN ('unsure', 'alert') AND :'letter' <> '')
    AND (:'group' = '' OR whose = :'group');
SQL
    echo "These would be sent again${limit:+, $limit of them at most}. Add --yes to do it."
  else
    sql <<'SQL' || refused
SELECT fate, whose, cause, letters, first::timestamptz(0), last::timestamptz(0)
  FROM api.dead_letters(:'queue', make_interval(days => nullif(:'days', '')::int),
    nullif(:'letter', '')::bigint)
  WHERE fate NOT IN ('waits', 'unsure', 'replay') OR :'letter' <> '';
SQL
    echo "These would be removed. Add --yes to do it."
  fi
  exit 0
fi

up_to=$(
  sql --tuples-only --no-align <<'SQL'
SELECT api.last_letter(:'queue');
SQL
) || refused

# A transaction for each batch: what stops half-way has done whole batches, and can be run again.
done_so_far=0
after=0
said() {
  if [ "$action" = send ]; then
    echo "$done_so_far letters of $queue sent again."
  else
    echo "$done_so_far letters of $queue removed."
  fi
}
stopped() {
  said >&2
  refused
}
while :; do
  size=$batch
  if [ -n "$limit" ]; then
    left=$((limit - done_so_far))
    [ "$left" -gt 0 ] || break
    [ "$left" -ge "$size" ] || size=$left
  fi
  if [ "$action" = send ]; then
    answer=$(
      sql --tuples-only --no-align --field-separator=' ' --set=size="$size" \
      --set=after="$after" --set=already="$done_so_far" --set=up_to="$up_to" <<'SQL'
SELECT moved, last_id FROM api.redrive_letters(:'queue', :'size'::int, :'after'::bigint,
  nullif(:'group', ''), nullif(:'pace', '')::int, :'already'::bigint, :'up_to'::bigint,
  nullif(:'letter', '')::bigint);
SQL
    ) || stopped
  else
    answer=$(
      sql --tuples-only --no-align --field-separator=' ' --set=size="$size" \
      --set=after="$after" <<'SQL'
SELECT removed, last_id FROM api.purge_letters(:'queue', make_interval(days => nullif(:'days', '')::int),
  :'size'::int, :'after'::bigint, nullif(:'letter', '')::bigint);
SQL
    ) || stopped
  fi
  count=${answer%% *}
  # Until a batch finds nothing: a shorter one may have left letters that another run held.
  [ "$count" -gt 0 ] || break
  done_so_far=$((done_so_far + count))
  after=${answer#* }
done
said
