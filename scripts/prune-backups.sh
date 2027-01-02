#!/bin/sh
# Removes old backups of scripts/backup.sh from a folder, and never the ones you would need: nothing goes
# unless the newest backup is recent and whole. A backup holds the whole archive of files, so a folder
# that nothing empties fills its disk, and the night after that there is no backup at all.
#
#   scripts/prune-backups.sh --backups <folder> [--keep-days <n>] [--keep-months <n>] [--keep-last <n>]
#                            [--max-age <days>] [--yes]
#
# --backups      the folder that holds the backups, each in a folder of its own (backup.sh --out)
# --keep-days    keeps every backup of the last n days (default 30)
# --keep-months  keeps the last backup of each of the last n months too (default 0)
# --keep-last    keeps the n newest whatever their age (default 7)
# --max-age      how old the newest may be, in days (default 2): past it, backups have stopped, and the
#                old ones are all there is
# --yes          removes. Without it, says what it would remove, and changes nothing
#
# It also keeps the newest backup that has something the newer ones lack: the archive, when a later
# backup was made without it, or the partners' accounts of the SFTP gateway.
#
# The age of a backup is the one it gives (`created` of its backup.txt), not that of its folder, which a
# copy changes. Only folders that backup.sh made and ended are looked at: a backup that is being made, or
# that stopped, is said and left, and so is anything else. Run it once the copies off this machine are
# made: it knows nothing of them (docs/backup.md#schedule).
#
# Exits 0 when it is done, 1 when it refused or could not remove one, 2 on a wrong use.
set -eu
LC_ALL=C
export LC_ALL

folder=""
keep_days=30
keep_months=0
keep_last=7
max_age=2
yes=""

usage() {
  echo "Usage: scripts/prune-backups.sh --backups <folder> [--keep-days <n>] [--keep-months <n>] [--keep-last <n>] [--max-age <days>] [--yes]" >&2
}
wrong() {
  echo "prune-backups: $*" >&2
  usage
  exit 2
}
fail() {
  echo "prune-backups: $*" >&2
  exit 1
}
# number <option> <value> <least>
number() {
  # Not 030, which a shell reads as 24.
  case "$2" in '' | *[!0-9]* | ?????* | 0?*) wrong "$1 takes a whole number, not $2" ;; esac
  [ "$2" -ge "$3" ] || wrong "$1 must be $3 or more"
}
while [ $# -gt 0 ]; do
  case "$1" in
    --backups | --keep-days | --keep-months | --keep-last | --max-age)
      [ $# -ge 2 ] || wrong "$1 needs a value"
      case "$1" in
        --backups) folder=$2 ;;
        --keep-days) number "$1" "$2" 1; keep_days=$2 ;;
        --keep-months) number "$1" "$2" 0; keep_months=$2 ;;
        --keep-last) number "$1" "$2" 1; keep_last=$2 ;;
        --max-age) number "$1" "$2" 1; max_age=$2 ;;
      esac
      shift 2
      ;;
    --yes) yes=1; shift ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) wrong "unknown argument $1" ;;
  esac
done
[ -n "$folder" ] || wrong "give the folder of the backups with --backups"
[ -d "$folder" ] || wrong "no folder $folder"
# The folder itself, where it is given as a link to another disk.
folder=$(cd "$folder" && pwd -P)
for tool in flock sha256sum comm; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"
done
[ -z "$yes" ] || [ -w "$folder" ] || fail "cannot write in $folder"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
now=$(date +%s)

# Two at once, the one of cron and one by hand, would each count on what the other removes.
exec 9<"$folder"
held=0
flock -n 9 || held=$?
case "$held" in
  0) ;;
  1) fail "another run is at work in $folder" ;;
  *) fail "cannot lock $folder (flock: $held)" ;;
esac

# What a run that was stopped had begun to remove: renamed first, so that no half of a backup is ever
# taken for one.
find "$folder" -mindepth 1 -maxdepth 1 -type d -name '.libredi-removing-*' >"$work/begun"

# 1. The backups, the newest first: `<created, in seconds> <month> <name>`. Never a link.
: >"$work/all"
find "$folder" -mindepth 1 -maxdepth 1 -type d ! -name '.*' ! -name lost+found | sed 's|.*/||' | sort >"$work/folders"
left() { echo "prune-backups: $1: it is left" >&2; }
unfinished() {
  size=$(du -sk "$folder/$1" 2>/dev/null | cut -f1)
  left "$1 is being made, or did not end ($((${size:-0} / 1024)) MiB; once no backup runs, remove it by hand)"
}
while IFS= read -r name; do
  case "$name" in
    *[!A-Za-z0-9._+@:-]*)
      [ ! -f "$folder/$name/backup.txt" ] || left "\"$name\" has a name with more than letters, digits and . _ + @ : -"
      continue
      ;;
  esac
  if [ ! -r "$folder/$name" ] || [ ! -x "$folder/$name" ]; then
    left "$name cannot be read"
    continue
  fi
  if [ ! -f "$folder/$name/backup.txt" ]; then
    # What backup.sh has begun has its dump before the rest.
    if [ -f "$folder/$name/database.dump" ] || [ -f "$folder/$name/database.dump.age" ]; then unfinished "$name"; fi
    continue
  fi
  [ "$(head -n 1 "$folder/$name/backup.txt" 2>/dev/null)" = "Libredi backup" ] || continue
  if [ ! -f "$folder/$name/SHA256SUMS" ]; then
    unfinished "$name"
    continue
  fi
  created=$(sed -n 's/^created: //p' "$folder/$name/backup.txt" | head -n 1)
  # Without a date, `date` would say today.
  at=""
  # As every `date` reads it, that of busybox included.
  [ -z "$created" ] || at=$(date -u -d "$(echo "$created" | sed -e 's/T/ /' -e 's/Z$//')" +%s 2>/dev/null) || at=""
  if [ -z "$at" ] || [ "$at" -gt $((now + 86400)) ]; then
    left "$name does not say when it was made${created:+ (\"$created\")}"
    continue
  fi
  printf '%s %s %s\n' "$at" "$(date -u -d "@$at" +%Y%m)" "$name" >>"$work/all"
done <"$work/folders"
sort -k1,1nr -k3,3 "$work/all" >"$work/backups"
count=$(wc -l <"$work/backups" | tr -d ' ')
[ "$count" -gt 0 ] || fail "no backup of scripts/backup.sh in $folder"

# 2. The newest: recent, and whole. Everything that goes, goes because of it.
newest=$(head -n 1 "$work/backups")
newest_at=${newest%% *}
newest_name=${newest#* * }
days=$(((now - newest_at) / 86400))
[ $((now - newest_at)) -le $((max_age * 86400)) ] ||
  fail "the newest backup, $newest_name, is $days days old: backups have stopped, so nothing is removed. See to that first (scripts/check-stack.sh --backups $folder)"
(cd "$folder/$newest_name" && sha256sum -c SHA256SUMS) >"$work/sums" 2>&1 ||
  fail "the newest backup, $newest_name, is not whole ($(grep -v -e ': OK$' -e 'WARNING' "$work/sums" | head -n 1)): nothing is removed. Make one that is (scripts/backup.sh), and look at the disk"
grep -q '  database\.dump' "$folder/$newest_name/SHA256SUMS" ||
  fail "the newest backup, $newest_name, has no database: nothing is removed"
# The objects of an archive that is not encrypted are beside the list: they are counted.
objects_of() { sed -n 's/^archive objects: \([0-9][0-9]*\)$/\1/p' "$folder/$1/backup.txt" | head -n 1; }
counted=$(objects_of "$newest_name")
if [ "${counted:-0}" -gt 0 ] && ! grep -q '  archive\.tar' "$folder/$newest_name/SHA256SUMS"; then
  has=0
  [ ! -d "$folder/$newest_name/archive-objects" ] || has=$(find "$folder/$newest_name/archive-objects" -type f | wc -l)
  [ "$has" -ge "$counted" ] ||
    fail "the newest backup, $newest_name, has $has of the $counted objects of the archive that it counts: nothing is removed"
fi

# An archive that lost more than half of its files since the backup before: a folder that was mounted
# empty, or emptied, and not only a retention that removed the old ones. Said the night it happens, while
# the backups that have them are still there.
before=$(sed -n '2s/^[^ ]* [^ ]* //p' "$work/backups")
if [ -n "$before" ]; then
  had=$(objects_of "$before")
  [ "${had:-0}" -lt 10 ] || [ $((${counted:-0} * 2)) -ge "$had" ] ||
    echo "prune-backups: WARNING: the newest backup, $newest_name, has ${counted:-0} files of the archive, and the one before, $before, has $had. Unless the retention removed them, look at the folder of the archive now: the backups that have them go after $keep_days days" >&2
fi

# 3. Why each one stays. The kinds of files are those of backup.sh, encrypted or not.
# An archive without an object, such as one whose disk was not there, is none.
kinds() {
  objects=archive.tar
  ! grep -qx 'archive objects: 0' "$folder/$1/backup.txt" || objects=none
  sed -E -e 's/^[0-9a-f]{64} [ *]//' -e 's/\.age$//' "$folder/$1/SHA256SUMS" | grep -vx -e 'backup\.txt' -e 'archive\.tar' || true
  if [ "$objects" != none ] && { [ -d "$folder/$1/archive-objects" ] || grep -q '  archive\.tar' "$folder/$1/SHA256SUMS"; }; then
    echo "$objects"
  fi
}
: >"$work/had"
: >"$work/months"
first_month=$(date -u -d "@$now" +%Y%m)
n=0
while read -r at month name; do
  n=$((n + 1))
  why=""
  kinds "$name" | sort -u >"$work/kinds"
  lacking=$(sort -u "$work/had" | comm -13 - "$work/kinds" | tr '\n' ' ')
  if [ "$n" -le "$keep_last" ]; then
    why="one of the $keep_last newest"
  elif [ $((now - at)) -le $((keep_days * 86400)) ]; then
    why="of the last $keep_days days"
  elif [ -n "$lacking" ]; then
    why="the newest with ${lacking% }"
  elif ! grep -qx "$month" "$work/months"; then
    # How many months ago, by the calendar.
    ago=$((($(echo "$first_month" | cut -c1-4) - $(echo "$month" | cut -c1-4)) * 12 + $(echo "$first_month" | cut -c5-6 | sed 's/^0//') - $(echo "$month" | cut -c5-6 | sed 's/^0//')))
    [ "$ago" -ge "$keep_months" ] || why="the last of its month"
  fi
  echo "$month" >>"$work/months"
  if [ -n "$why" ]; then
    cat "$work/kinds" >>"$work/had"
    echo "keep $name: $why" >>"$work/plan"
  else
    echo "remove $name $(((now - at) / 86400))" >>"$work/plan"
  fi
done <"$work/backups"

# 4. What goes.
kept=$(grep -c '^keep ' "$work/plan" || true)
removed=0
freed=0
failed=""
gone() {
  # The folders of an archive, copied as they are, may not be writable.
  find "$1" -type d ! -perm -u+w -exec chmod u+w {} + 2>/dev/null
  rm -rf -- "$1" && [ ! -e "$1" ]
}
if [ -n "$yes" ]; then
  while IFS= read -r path; do
    gone "$path" || failed="$failed ${path##*/}"
  done <"$work/begun"
fi
grep '^remove ' "$work/plan" >"$work/old" || true
while read -r _ rest; do
  age=${rest##* }
  name=${rest% *}
  size=$(du -sk "$folder/$name" 2>/dev/null | cut -f1)
  if [ -z "$yes" ]; then
    echo "would remove $name, $age days old ($((${size:-0} / 1024)) MiB)"
  elif mv "$folder/$name" "$folder/.libredi-removing-$name" && gone "$folder/.libredi-removing-$name"; then
    echo "removed $name, $age days old ($((${size:-0} / 1024)) MiB)"
  else
    failed="$failed $name"
    continue
  fi
  removed=$((removed + 1))
  freed=$((freed + ${size:-0}))
done <"$work/old"
[ -z "$failed" ] || fail "cannot remove$failed: are they yours? ($removed others removed)"
if [ -n "$yes" ]; then
  echo "$removed removed ($((freed / 1024)) MiB), $kept kept, the newest whole and $days days old"
else
  sed -n 's/^keep /would keep /p' "$work/plan"
  echo "Nothing was changed: $removed would go ($((freed / 1024)) MiB) and $kept stay. Run it again with --yes to remove them."
fi
