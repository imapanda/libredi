#!/bin/sh
# Says when the storage of Libredi fills up: the volume of the database, the folder of the archive,
# the folder the backups are written to, and the disk of the system when it is another one (a full one
# stops Docker, cron and the logs). Space and files are both measured (inodes: the
# archive is one file per object). Quiet while all is well, so that it runs from cron, which mails
# what it prints (docs/backup.md#alerts):
#
#   scripts/check-storage.sh [--archive <folder>] [--backups <folder>] [--warn <percent>]
#                            [--critical <percent>] [--metrics <folder>] [--verbose]
#
# --warn, --critical  how full a volume may be, in percent (default 80 and 90).
# --metrics           a folder read by the textfile collector of node_exporter: the figures are
#                     written there, for the alerts of infra/observability.
# --verbose           also prints the volumes that are fine.
#
# Exits 1 when a volume is past --warn, else 2 when a volume cannot be measured (the stack is down,
# a folder is missing): the time of the check is then not written to --metrics, so that the alert
# LibrediStorageNotChecked says storage is not watched. The database is measured from inside its
# container, so the stack must run.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
archive=""
backups=""
warn=80
critical=90
metrics=""
verbose=""

usage() {
  echo "Usage: scripts/check-storage.sh [--archive <folder>] [--backups <folder>] [--warn <percent>] [--critical <percent>] [--metrics <folder>] [--verbose]" >&2
  exit 2
}
percent() {
  case "$2" in
    '' | *[!0-9]*) echo "check-storage: $1 expects a whole percentage, not $2" >&2; exit 2 ;;
  esac
  [ "$2" -ge 1 ] && [ "$2" -le 99 ] || { echo "check-storage: $1 must be between 1 and 99" >&2; exit 2; }
}

while [ $# -gt 0 ]; do
  case "$1" in
    --archive) [ $# -ge 2 ] || usage; archive=$2; shift 2 ;;
    --backups) [ $# -ge 2 ] || usage; backups=$2; shift 2 ;;
    --warn) [ $# -ge 2 ] || usage; percent "$1" "$2"; warn=$2; shift 2 ;;
    --critical) [ $# -ge 2 ] || usage; percent "$1" "$2"; critical=$2; shift 2 ;;
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    --verbose) verbose=1; shift ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) echo "check-storage: unknown argument $1" >&2; usage ;;
  esac
done
[ "$warn" -lt "$critical" ] || { echo "check-storage: --warn must be below --critical" >&2; exit 2; }
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || { echo "check-storage: cannot write in $metrics" >&2; exit 2; }
fi

status=0
unmeasured=""
samples=""
disks=""
# Records the df lines (space, then files) of a volume, and says what is wrong with it. df -P gives
# the size, used and available in KiB, or in files with -i; "full" is used / (used + available), as
# df counts it: the blocks reserved for root are not for the services.
measure() {
  volume=$1
  space=$2
  files=$3
  # The file system, which two volumes can share.
  disks="$disks ${space%% *} "
  # shellcheck disable=SC2086 # the fields of the df line
  set -- $space
  used_kib=$3
  free_kib=$4
  # shellcheck disable=SC2086
  set -- $files
  used_files=$3
  free_files=$4
  samples="$samples$volume $used_kib $free_kib $used_files $free_files
"
  full=0
  if [ $((used_kib + free_kib)) -gt 0 ]; then
    full=$(((used_kib * 100 + used_kib + free_kib - 1) / (used_kib + free_kib)))
  fi
  full_files=0
  if [ $((used_files + free_files)) -gt 0 ]; then
    full_files=$(((used_files * 100 + used_files + free_files - 1) / (used_files + free_files)))
  fi
  what="$full% full, $((free_kib / 1024)) MiB free"
  [ "$full_files" -le "$full" ] || { what="$full_files% of its files used, $free_files left"; full=$full_files; }
  if [ "$full" -ge "$critical" ]; then
    echo "check-storage: CRITICAL: the $volume volume is $what (alert at $critical%)" >&2
    status=1
  elif [ "$full" -ge "$warn" ]; then
    echo "check-storage: WARNING: the $volume volume is $what (alert at $warn%)" >&2
    status=1
  elif [ -n "$verbose" ]; then
    echo "check-storage: the $volume volume is $what"
  fi
}
unmeasured() {
  echo "check-storage: cannot measure the $1 volume: $2" >&2
  unmeasured=1
  [ "$status" -ne 0 ] || status=2
}
# The last line of `df -P`, when it has the numbers it should: the file system, its size, used and
# available, then the rest.
df_line() {
  "$@" >"$work" 2>/dev/null || return 1
  line=$(tail -n 1 "$work")
  # shellcheck disable=SC2086 # the fields of the df line
  set -- $line
  [ $# -ge 4 ] && [ "$2" -ge 0 ] 2>/dev/null && [ "$3" -ge 0 ] 2>/dev/null && [ "$4" -ge 0 ] 2>/dev/null ||
    return 1
  echo "$line"
}
work=$(mktemp)
trap 'rm -f "$work"' EXIT

# The database: its data folder, as its container sees it.
# shellcheck disable=SC2329 # called through df_line
# From the folder of the stack, as its operator runs Compose (.env gives it its files and project).
in_postgres() { (cd "$repo" && docker compose exec -T postgres "$@"); }
if space=$(df_line in_postgres df -P -k /var/lib/postgresql) &&
  files=$(df_line in_postgres df -P -i /var/lib/postgresql); then
  measure database "$space" "$files"
else
  unmeasured database "is the stack running?"
fi
for pair in "archive:$archive" "backups:$backups"; do
  volume=${pair%%:*}
  folder=${pair#*:}
  [ -n "$folder" ] || continue
  if [ -d "$folder" ] && space=$(df_line df -P -k "$folder") && files=$(df_line df -P -i "$folder"); then
    measure "$volume" "$space" "$files"
  else
    unmeasured "$volume" "$folder is not a folder, or df cannot read it"
  fi
done

# The system, unless it is measured already under another name: one full disk is said once.
if space=$(df_line df -P -k /) && files=$(df_line df -P -i /); then
  case "$disks" in *" ${space%% *} "*) ;; *) measure system "$space" "$files" ;; esac
else
  unmeasured system "df cannot read /"
fi

if [ -n "$metrics" ]; then
  temporary=$(mktemp "$metrics/.libredi_storage.prom.XXXXXX")
  # One family after the other, as the text format of Prometheus wants them.
  family() {
    echo "# HELP libredi_storage_$1 $3"
    echo "# TYPE libredi_storage_$1 gauge"
    printf '%s' "$samples" | while read -r volume used_kib free_kib used_files free_files; do
      case "$2" in
        used_kib) value=$((used_kib * 1024)) ;;
        free_kib) value=$((free_kib * 1024)) ;;
        used_files) value=$used_files ;;
        free_files) value=$free_files ;;
      esac
      echo "libredi_storage_$1{volume=\"$volume\"} $value"
    done
  }
  {
    family used_bytes used_kib "Space used on the file system of a volume of Libredi."
    family free_bytes free_kib "Space left for the services on the file system of a volume of Libredi."
    family used_files used_files "Files (inodes) used on the file system of a volume of Libredi."
    family free_files free_files "Files (inodes) left on the file system of a volume of Libredi."
    if [ -z "$unmeasured" ]; then
      echo "# HELP libredi_storage_check_timestamp_seconds When scripts/check-storage.sh last measured every volume."
      echo "# TYPE libredi_storage_check_timestamp_seconds gauge"
      echo "libredi_storage_check_timestamp_seconds $(date +%s)"
    fi
  } >"$temporary"
  chmod 0644 "$temporary"
  mv "$temporary" "$metrics/libredi_storage.prom"
fi
exit "$status"
