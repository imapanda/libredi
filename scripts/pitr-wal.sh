#!/usr/bin/env bash
# Point-in-time recovery, the part that runs inside the container of PostgreSQL (compose.pitr.yaml
# mounts it there): archives one file of the write-ahead log, and gives it back during a recovery.
# PostgreSQL runs it, not a person: see docs/point-in-time-recovery.md.
#
#   pitr-wal.sh archive <path> <name>   archive_command: compresses the file, encrypts it with age to
#                                       the public keys, and writes it to the repository, whole and
#                                       on disk before it answers 0.
#   pitr-wal.sh fetch <name> <path>     restore_command: answers 1 when the repository has no such
#                                       file, which PostgreSQL takes for the end of the log, and 200
#                                       when it has one that cannot be read: the recovery then stops
#                                       instead of ending early with what it had.
#
# The repository is a folder of the host: <system identifier>/wal/<name>.zst.age, one folder per
# database cluster, so that a new one never mixes its log with that of another. Beside each file,
# <name>.sha256 is the hash of what it holds: age never writes the same bytes twice, and a file that
# PostgreSQL archives again (it stopped before it noted the first time) must be known as the same.
#
# When the repository is full or gone, PostgreSQL keeps its log and tries again, and goes on taking
# orders. Below LIBREDI_PITR_MIN_FREE_PERCENT (10) of free space on the volume of the database, the
# log is given up instead of filling it, which would stop the gateway: each file given up is a line
# of /var/lib/postgresql/pitr-gap, which scripts/pitr-check.sh reports until the next base backup.
# 0 never gives up: PostgreSQL stops when its disk is full.
set -euo pipefail
export LC_ALL=C
umask 027

repository=${LIBREDI_PITR_REPOSITORY:-/var/lib/libredi/pitr}
recipients=${LIBREDI_PITR_RECIPIENTS_FILE:-/etc/libredi/pitr-recipients.txt}
identity=${LIBREDI_PITR_IDENTITY_FILE:-/tmp/pitr-identity}
gap=${LIBREDI_PITR_GAP_FILE:-/var/lib/postgresql/pitr-gap}
min_free=${LIBREDI_PITR_MIN_FREE_PERCENT:-10}
# What is not a percentage is the default, not "never".
[[ $min_free =~ ^(0|[1-9][0-9]?)$ ]] || min_free=10
seconds=${LIBREDI_PITR_TIMEOUT_SECONDS:-120}

# To the log of PostgreSQL.
say() { echo "libredi pitr: $*" >&2; }

# PostgreSQL runs both commands from its data directory.
system_identifier() {
  local system
  system=$(pg_controldata . | sed -n 's/^Database system identifier: *//p')
  [[ $system =~ ^[0-9]+$ ]] || { say "cannot read the system identifier of $PWD"; return 1; }
  echo "$system"
}

# A name of PostgreSQL: a segment, its .partial, a .backup or a .history. Nothing else is a file
# name here.
check_name() {
  [[ $1 =~ ^[0-9A-F]{8}([0-9A-F]{16}(\.partial|\.[0-9A-F]{8}\.backup)?|\.history)$ ]] ||
    { say "'$1' is not the name of a file of the write-ahead log"; return 1; }
}

# Writes the file to the repository, then says `stored`. Run by `archive` under a time limit: a
# network folder that hangs must not stop the archiver for ever without a word.
store() {
  local path=$1 name=$2 system folder plain target temporary sidecar
  system=$(system_identifier)
  folder="$repository/$system/wal"
  # The folders are shared with the group of the host's user, who removes what is no longer needed.
  (umask 007 && mkdir -p "$folder")
  plain=$(sha256sum <"$path")
  plain=${plain%% *}
  target="$folder/$name.zst.age"
  if [[ -e $target ]]; then
    if [[ $(cut -d' ' -f1 "$folder/$name.sha256" 2>/dev/null) == "$plain" ]]; then
      sync "$target" "$folder/$name.sha256" "$folder"
      echo stored
      return 0
    fi
    say "$name is in the repository already, with other contents: two databases write to $folder, or this one was put back from a copy of its files. It is not replaced."
    return 1
  fi
  # Names of this attempt: a process of the last one, cut short by its time limit, may still write.
  rm -f "$folder/.$name".*.tmp
  temporary="$folder/.$name.$$.tmp"
  sidecar="$folder/.$name.$$.sha256.tmp"
  # Expanded now: the variables are gone when the shell exits.
  # shellcheck disable=SC2064
  trap "rm -f '$temporary' '$sidecar'" EXIT
  zstd --quiet --stdout -- "$path" | age --encrypt --recipients-file "$recipients" >"$temporary"
  printf '%s  %s\n' "$plain" "$name" >"$sidecar"
  # On disk before they have their names, and the names on disk before PostgreSQL removes its copy.
  sync "$temporary" "$sidecar"
  mv -f "$sidecar" "$folder/$name.sha256"
  mv -f "$temporary" "$target"
  sync "$folder"
  echo stored
}

# Whether the volume of the database is short of space.
short_of_space() {
  ((min_free > 0)) || return 1
  local free
  free=$(df -Pk . | awk 'NR == 2 && $3 + $4 > 0 { printf "%d", 100 * $4 / ($3 + $4) }')
  [[ -n $free ]] && ((free < min_free))
}

# Gives up a file of the log. Only once the gap is written down: a gap nobody can see would make
# every later recovery a surprise.
give_up() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >>"$gap" || return 1
  sync "$gap" || return 1
  say "GAVE UP $1: it cannot be archived and the volume of the database has less than $min_free % free. Point-in-time recovery stops before it, until the next base backup (scripts/pitr-base.sh)."
}

archive() {
  local path=$1 name=$2
  check_name "$name" || return 1
  # After a gap, no file of the log is of use before a new base backup: with the disk still short,
  # no time is spent trying each one.
  if [[ -s $gap ]] && short_of_space; then
    give_up "$name"
    return
  fi
  # The time limit is that of `read`: the `timeout` of busybox leaves a process of its own behind,
  # which PostgreSQL, the first process of the container, reports each time.
  local answer="" worker
  exec 3< <(exec bash "$0" store "$path" "$name")
  worker=$!
  IFS= read -r -t "$seconds" -u 3 answer || true
  exec 3<&-
  if [[ $answer == stored ]]; then
    wait "$worker" 2>/dev/null || true
    return 0
  fi
  # It failed and is gone, or it hangs: what it still writes has a name that no later try reads.
  kill -KILL "$worker" 2>/dev/null || true
  if short_of_space; then
    give_up "$name"
    return
  fi
  # 1, whatever it was: above 125, or stopped by a signal, PostgreSQL restarts its archiver and does
  # not count the failure in pg_stat_archiver.
  say "$name is not archived: PostgreSQL keeps it and tries again"
  return 1
}

fetch() {
  local name=$1 path=$2 system file expected actual
  check_name "$name" || return 1
  system=$(system_identifier) || return 200
  file="$repository/$system/wal/$name.zst.age"
  [[ -e $file ]] || return 1
  if ! age --decrypt --identity "$identity" "$file" | zstd --quiet --decompress --stdout >"$path"; then
    rm -f "$path"
    say "$name is in the repository and cannot be read: the wrong private key, or a damaged file"
    return 200
  fi
  expected=$(cut -d' ' -f1 "$repository/$system/wal/$name.sha256" 2>/dev/null) || expected=""
  actual=$(sha256sum <"$path")
  if [[ $expected != "${actual%% *}" ]]; then
    rm -f "$path"
    say "$name does not have the contents its .sha256 tells"
    return 200
  fi
}

usage() {
  echo "Usage: pitr-wal.sh archive <path> <name> | fetch <name> <path>" >&2
  exit 2
}
[[ $# -eq 3 ]] || usage
case "$1" in
  # Not in a condition, which would turn off `set -e` inside it.
  store) store "$2" "$3" ;;
  archive) archive "$2" "$3" || exit 1 ;;
  fetch) status=0; fetch "$2" "$3" || status=$?; exit "$status" ;;
  *) usage ;;
esac
