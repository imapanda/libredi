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
# The other scripts ask it how the histories of a database follow each other (a recovery starts a new
# one, a timeline, and the old one stays):
#
#   pitr-wal.sh at <system> <time in seconds | latest>   the timeline in use at that time
#   pitr-wal.sh on <system> <timeline> <of> <position>   0 when what timeline <of> held at that
#                                                        position of the log is part of <timeline>
#   pitr-wal.sh chain <system> <timeline> <file>         the files of the log from that one to the end
#                                                        of the timeline; answers 3, and names it on
#                                                        the last line, when one is missing
#
# The repository is a folder of the host: <system identifier>/wal/<name>.zst.age, one folder per
# database cluster, so that a new one never mixes its log with that of another. Beside each file,
# <name>.sha256 is the hash of what it holds: age never writes the same bytes twice, and a file that
# PostgreSQL archives again (it stopped before it noted the first time) must be known as the same.
# The history of a timeline is in timelines/ too, readable: positions in the log, and when it began.
#
# When the repository is full or gone, PostgreSQL keeps its log and tries again, and goes on taking
# orders. A file that has waited for 5 minutes while the volume of the database has less than
# LIBREDI_PITR_MIN_FREE_PERCENT (10) free is given up, rather than left to fill it, which would stop
# the gateway; under a third of that, at once. Each is a line of /var/lib/postgresql/pitr-gap, which
# scripts/pitr-check.sh reports until the next base backup. 0 never gives up: PostgreSQL stops when
# its disk is full.
set -euo pipefail
export LC_ALL=C
umask 027

repository=${LIBREDI_PITR_REPOSITORY:-/var/lib/libredi/pitr}
recipients=${LIBREDI_PITR_RECIPIENTS_FILE:-/etc/libredi/pitr-recipients.txt}
identity=${LIBREDI_PITR_IDENTITY_FILE:-/tmp/pitr-identity}
# During a recovery that checks signatures: the SHA-256 of each file that the signer vouches for.
signed=${LIBREDI_PITR_SIGNED_FILE:-/tmp/pitr-signed}
gap=${LIBREDI_PITR_GAP_FILE:-/var/lib/postgresql/pitr-gap}
min_free=${LIBREDI_PITR_MIN_FREE_PERCENT:-10}
# What is not a percentage is the default, not "never".
[[ $min_free =~ ^(0|[1-9][0-9]?)$ ]] || min_free=10
seconds=${LIBREDI_PITR_TIMEOUT_SECONDS:-120}
patience=${LIBREDI_PITR_PATIENCE_SECONDS:-300}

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
  if [[ ! -d $folder ]]; then
    (umask 007 && mkdir -p "$folder" "$repository/$system/timelines")
    sync "$repository/$system" "$repository"
  fi
  plain=$(sha256sum <"$path")
  plain=${plain%% *}
  target="$folder/$name.zst.age"
  # Its hash is written first: without it, the file is not one of ours, or not whole.
  [[ -e $folder/$name.sha256 ]] || rm -f "$target"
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
  # Once: its time is when the timeline began, and it may be listed and signed already.
  if [[ $name == *.history && ! -s $repository/$system/timelines/$name ]]; then
    { cat "$path"; echo "# began $(date +%s)"; } >"$repository/$system/timelines/.$name.tmp"
    sync "$repository/$system/timelines/.$name.tmp"
    mv -f "$repository/$system/timelines/.$name.tmp" "$repository/$system/timelines/$name"
    sync "$repository/$system/timelines"
  fi
  mv -f "$temporary" "$target"
  sync "$folder"
  echo stored
}

# The free space of the volume of the database, in percent.
free_percent() { df -Pk . | awk 'NR == 2 && $3 + $4 > 0 { printf "%d", 100 * $4 / ($3 + $4) }'; }

# Whether a file that could not be archived must be given up.
must_give_up() {
  local free since
  ((min_free > 0)) || return 1
  free=$(free_percent)
  [[ -n $free ]] || return 1
  ((free < min_free)) || return 1
  ((free * 3 >= min_free)) || return 0
  # PostgreSQL made its mark when the file was ready.
  since=$(stat -c %Y "pg_wal/archive_status/$1.ready" 2>/dev/null) || return 1
  (($(date +%s) - since >= patience))
}

# Gives up a file of the log. Only once the gap is written down: a gap nobody can see would make
# every later recovery a surprise.
give_up() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >>"$gap" || return 1
  sync "$gap" || return 1
  say "GAVE UP $1: it cannot be archived and the volume of the database has less than $min_free % free. Point-in-time recovery stops before it, until the next base backup (scripts/pitr-base.sh)."
}

archive() {
  local path=$1 name=$2 answer="" worker limit=$seconds
  check_name "$name" || return 1
  # After a gap, the log is of no use before a new base backup: no long wait for each file, which
  # would let the disk fill.
  [[ ! -s $gap ]] || limit=20
  # The time limit is that of `read`: the `timeout` of busybox leaves a process of its own behind,
  # which PostgreSQL, the first process of the container, reports each time.
  exec 3< <(exec setsid bash "$0" store "$path" "$name")
  worker=$!
  IFS= read -r -t "$limit" -u 3 answer || true
  exec 3<&-
  if [[ $answer == stored ]]; then
    wait "$worker" 2>/dev/null || true
    return 0
  fi
  # It failed and is gone, or it hangs: it is stopped with what it runs, and what it may still write
  # has a name that no later try reads.
  kill -KILL -- "-$worker" 2>/dev/null || true
  if must_give_up "$name"; then
    give_up "$name"
    return
  fi
  # 1, whatever it was: above 125, or stopped by a signal, PostgreSQL restarts its archiver and does
  # not count the failure in pg_stat_archiver.
  say "$name is not archived: PostgreSQL keeps it and tries again"
  return 1
}

# The number of the file of the log that holds a position (`1/2A000028`), and a position as a number.
# Files of 16 MB, as initdb makes them: scripts/pitr-base.sh checks it.
file_of() { local high=${1%/*} low=${1#*/}; echo $((16#$high * 256 + (16#$low >> 24))); }
position() { local high=${1%/*} low=${1#*/}; echo $(((16#$high << 32) + 16#$low)); }

# The timelines that lead to one, oldest first, in `line_ids`, and where each begins, in `line_from`
# (positions). The first one begins with the log.
line_ids=()
line_from=()
lineage() {
  local system=$1 timeline=$2 history id position rest from=0/0
  line_ids=()
  line_from=()
  if ((timeline > 1)); then
    history="$repository/$system/timelines/$(printf '%08X' "$timeline").history"
    [[ -s $history ]] || { say "the repository does not have the history of timeline $timeline"; return 1; }
    while read -r id position rest; do
      [[ $id =~ ^[0-9]+$ && $position =~ ^[0-9A-F]+/[0-9A-F]+$ ]] || continue
      line_ids+=("$id")
      line_from+=("$from")
      from=$position
    done <"$history"
  fi
  line_ids+=("$timeline")
  line_from+=("$from")
}

at() {
  local system=$1 when=$2 history began found=1 id
  for history in "$repository/$system/timelines"/*.history; do
    [[ -e $history ]] || continue
    id=$((16#$(basename "$history" .history)))
    began=$(sed -n 's/^# began \([0-9]\{1,12\}\)$/\1/p' "$history" | tail -n 1)
    if [[ -n $began ]] && { [[ $when == latest ]] || ((began <= when)); } && ((id > found)); then found=$id; fi
  done
  echo "$found"
}

on() {
  local system=$1 timeline=$2 of=$3 where=$4 i
  lineage "$system" "$timeline" || return 1
  for i in "${!line_ids[@]}"; do
    ((line_ids[i] == of)) || continue
    # The timeline itself, or one it left after that position.
    ((i + 1 == ${#line_ids[@]})) || (($(position "$where") <= $(position "${line_from[i + 1]}"))) || return 1
    return 0
  done
  return 1
}

chain() {
  local system=$1 timeline=$2 number last="" i n name parent
  local -a begins=()
  local -A there=()
  lineage "$system" "$timeline" || return 1
  for i in "${!line_from[@]}"; do begins+=("$(file_of "${line_from[i]}")"); done
  # Each with its hash, without which it is not taken back.
  while read -r name; do there[$name]=1; done < <(find "$repository/$system/wal" -maxdepth 1 -type f |
    sed -nE 's,.*/([0-9A-F]{24})\.(zst\.age|sha256)$,\1,p' | sort | uniq -d)
  number=$((16#${3:8:8} * 256 + 16#${3:16:8}))
  # The last file of the timeline itself; none yet: the one it begins in.
  printf -v parent '%08X' "$timeline"
  for name in "${!there[@]}"; do
    [[ ${name:0:8} != "$parent" || ! ${name:8} > $last ]] || last=${name:8}
  done
  if [[ -n $last ]]; then last=$((16#${last:0:8} * 256 + 16#${last:8:8})); else last=${begins[-1]}; fi
  # Nothing from that file on: it is what is missing. An empty answer is never a whole one.
  ((last >= number)) || last=$number
  i=0
  for ((n = number; n <= last; n++)); do
    while ((i + 1 < ${#line_ids[@]} && begins[i + 1] <= n)); do i=$((i + 1)); done
    printf -v name '%08X%08X%08X' "${line_ids[i]}" $((n / 256)) $((n % 256))
    if [[ -z ${there[$name]:-} ]]; then
      # The file a timeline begins in, when it is the end: that of the one it left holds the same, up
      # to there. With files of this timeline after it, its own is missing.
      parent=""
      if ((i > 0 && begins[i] == n && n == last)); then
        printf -v parent '%08X%08X%08X' "${line_ids[i - 1]}" $((n / 256)) $((n % 256))
      fi
      if [[ -n $parent && -n ${there[$parent]:-} ]]; then
        name=$parent
      elif [[ -n $parent ]] && ((n > number)); then
        # Nothing of this timeline is archived yet, nor the end of the one it left: the log ends here.
        return 0
      else
        echo "$name"
        return 3
      fi
    fi
    echo "$name"
  done
}

fetch() {
  local name=$1 path=$2 system file expected sealed
  check_name "$name" || return 1
  system=$(system_identifier) || return 200
  file="$repository/$system/wal/$name.zst.age"
  [[ -e $file ]] || return 1
  # A file that came after the list: the last one, which PostgreSQL archived as it was stopped for the
  # recovery. As if it were not there: PostgreSQL then takes the copy of its own disk.
  if [[ -e $signed ]] && ! grep -q -F -e "  $system/wal/$name.zst.age" "$signed"; then return 1; fi
  # What is checked is what is read: a copy, in memory. A file that changed after it was checked on
  # the host is refused here.
  sealed=/tmp/pitr-sealed
  cp "$file" "$sealed" || { say "$name cannot be read"; return 200; }
  if [[ -e $signed ]] && ! grep -qxF -e "$(sha256sum <"$sealed" | cut -d' ' -f1)  $system/wal/$name.zst.age" "$signed"; then
    rm -f "$sealed"
    say "$name is not the file that was signed"
    return 200
  fi
  if ! age --decrypt --identity "$identity" "$sealed" | zstd --quiet --decompress --stdout >"$path"; then
    rm -f "$path" "$sealed"
    say "$name is in the repository and cannot be read: the wrong private key, or a damaged file"
    return 200
  fi
  rm -f "$sealed"
  expected=$(cut -d' ' -f1 "$repository/$system/wal/$name.sha256" 2>/dev/null) || expected=""
  if [[ $(sha256sum <"$path") != "$expected  -" ]]; then
    rm -f "$path"
    say "$name does not have the contents its .sha256 tells"
    return 200
  fi
}

usage() {
  echo "Usage: pitr-wal.sh archive <path> <name> | fetch <name> <path> | at <system> <time> | on <system> <timeline> <of> <position> | chain <system> <timeline> <file>" >&2
  exit 2
}
case "${1:-} $#" in
  # Not in a condition, which would turn off `set -e` inside it.
  "store 3") store "$2" "$3" ;;
  "archive 3") archive "$2" "$3" || exit 1 ;;
  "fetch 3" | "at 3" | "on 5" | "chain 4") status=0; "$@" || status=$?; exit "$status" ;;
  *) usage ;;
esac
