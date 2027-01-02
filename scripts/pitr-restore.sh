#!/bin/sh
# Brings PostgreSQL back to a chosen time, or to the end of its archived log, from the repository of
# compose.pitr.yaml (docs/point-in-time-recovery.md): the newest base backup before that time, then
# the log replayed up to it. The whole cluster goes back: Libredi's database, the SFTP gateway's, and
# the roles. The archive of files and the configuration folder do not.
#
#   scripts/pitr-restore.sh (--to '<time>' | --latest) --identity <file>
#                           (--signer <file> [--sign-key <file>] | --unsigned)
#                           [--forget] [--keep-numbering | --advance-numbering <n> | --no-advance]
#                           [--archive <archive folder>] [--system <identifier>] [--timeline <n>]
#                           --yes
#   scripts/pitr-restore.sh --rehearse [--to '<time>'] --identity <file> (--signer <file> | --unsigned)
#                           [--system <identifier>] [--timeline <n>] [--metrics <folder>]
#
# --to        a time with its zone: '2030-10-15 14:05:00+02:00', '2030-10-15T12:05:00Z'. What was
#             committed up to it comes back; to undo a mistake, give the second before it.
# --latest    the end of the archived log: for a database that is lost.
# --identity  the age private key; default $LIBREDI_BACKUP_IDENTITY. It goes to the memory of the
#             container that recovers, never to a disk.
# --signer    the SSH public key that signed the base backup and the lists of the log (default
#             $LIBREDI_BACKUP_SIGNER): what it did not sign is not replayed.
# --sign-key  on the machine that wrote the log: signs first the files that no list names yet
#             (scripts/pitr-copy.sh), those of the last minute.
# --unsigned  recover without checking where the files come from.
# With --to, what the gateway did with its partners after that time is carried over (scripts/
# pitr-carry.sh): the messages received and sent, their jobs, the references given, the tokens
# revoked. It is read from the database in use or, when its disk is lost, from the log replayed to
# its end. What was configured since is undone, and listed in a report beside .env.
# --forget    with --to: carry nothing over. The gateway then sends again what it sent since.
# What is not known, after the end of the log or with --forget, may have been given to partners: a
# reference used twice is taken for a duplicate. So one of these is asked for then:
# --advance-numbering  every counter moves <n> further: more than any partner was sent since.
# --no-advance  nothing was sent to a partner since.
# --keep-numbering  (with --forget) the counters go on from those of the database in use.
# --rehearse  recovers in a container of its own, with no network, to the end of the log (or to --to),
#             says what it holds and how long it took, and throws it away. Nothing of the stack is
#             touched, nor needed: it can run where the private key is, on a repository fetched from
#             the bucket (LIBREDI_PITR_PATH names the folder).
# --metrics   with --rehearse: a folder read by the textfile collector of node_exporter, for the alerts
#             of infra/observability.
# --only-archive  with --archive: recover nothing, and only put those files back: after a recovery that
#             could not.
# --archive   adds to this archive folder the files that scripts/pitr-copy.sh --archive kept and it
#             lacks: for a machine that is lost, after the restore of its last backup.
# --system    which database of the repository, when it has several (the system identifier).
# --timeline  which history of that database, when it was recovered before: by default the one that was
#             in use at the time given, or the latest.
#
# The services must be stopped (docker compose stop api worker connectors sftp-gateway). The recovery
# is made beside the data in use, which then gives its place and is kept: nothing is deleted. Without
# --yes, it checks everything that can be, says what it would do, and changes nothing.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
to=""
latest=""
identity="${LIBREDI_BACKUP_IDENTITY:-}"
signer="${LIBREDI_BACKUP_SIGNER:-}"
sign_key=""
unsigned=""
forget=""
keep_numbering=""
advance=""
no_advance=""
archive=""
only_archive=""
rehearse=""
metrics=""
system=""
timeline=""
yes=""

usage() {
  echo "Usage: scripts/pitr-restore.sh (--to '<time>' | --latest) --identity <file> (--signer <file> [--sign-key <file>] | --unsigned) [--forget] [--keep-numbering | --advance-numbering <n> | --no-advance] [--archive <archive folder>] [--system <identifier>] [--timeline <n>] --yes" >&2
  echo "       scripts/pitr-restore.sh --rehearse [--to '<time>'] --identity <file> (--signer <file> | --unsigned) [--system <identifier>] [--timeline <n>] [--metrics <folder>]" >&2
  exit 2
}
fail() {
  echo "pitr-restore: $*" >&2
  exit 1
}
while [ $# -gt 0 ]; do
  case "$1" in
    --to) [ $# -ge 2 ] || usage; to=$2; shift 2 ;;
    --latest) latest=1; shift ;;
    --identity) [ $# -ge 2 ] || usage; identity=$2; shift 2 ;;
    --signer) [ $# -ge 2 ] || usage; signer=$2; shift 2 ;;
    --sign-key) [ $# -ge 2 ] || usage; sign_key=$2; shift 2 ;;
    --unsigned) unsigned=1; shift ;;
    --forget) forget=1; shift ;;
    --keep-numbering) keep_numbering=1; shift ;;
    --advance-numbering) [ $# -ge 2 ] || usage; advance=$2; shift 2 ;;
    --no-advance) no_advance=1; shift ;;
    --archive) [ $# -ge 2 ] || usage; archive=$2; shift 2 ;;
    --only-archive) only_archive=1; shift ;;
    --rehearse) rehearse=1; shift ;;
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    --system) [ $# -ge 2 ] || usage; system=$2; shift 2 ;;
    --timeline) [ $# -ge 2 ] || usage; timeline=$2; shift 2 ;;
    --yes) yes=1; shift ;;
    -h | --help) usage ;;
    *) echo "pitr-restore: unknown argument $1" >&2; usage ;;
  esac
done

# 1. What was asked.
if [ -n "$rehearse" ]; then
  # Options of a recovery that changes something: a rehearsal that took them would be one.
  [ -z "$yes$sign_key$forget$keep_numbering$advance$no_advance$archive$only_archive" ] ||
    fail "--rehearse changes nothing: it takes --to, --identity, --signer or --unsigned, --system, --timeline and --metrics"
  # A past time says nothing of a log that stopped since.
  [ -z "$to" ] || [ -z "$metrics" ] || fail "--metrics goes with a rehearsal to the end of the log, without --to"
  [ -n "$to" ] || latest=1
  forget=${to:+1}
  no_advance=1
  [ -z "$metrics" ] || { [ -d "$metrics" ] && [ -w "$metrics" ]; } || fail "cannot write in the metrics folder $metrics"
elif [ -n "$metrics" ]; then
  fail "--metrics goes with --rehearse"
fi
target=""
epoch=""
if [ -n "$to" ]; then
  [ -z "$latest" ] || fail "give --to or --latest, not both"
  # Without its zone, a time is another one on a server in UTC and on the clock of its operator.
  printf '%s\n' "$to" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,6})?)? ?(Z|UTC|[+-][0-9]{2}(:?[0-9]{2})?)$' ||
    fail "--to takes a time with its zone, such as '2030-10-15 14:05:00+02:00' or '2030-10-15T12:05:00Z', not '$to'"
  epoch=$(date -u -d "$to" +%s 2>/dev/null) || fail "'$to' is not a time"
  target=$(date -u -d "$to" '+%Y-%m-%d %H:%M:%S.%6N+00')
  [ "$epoch" -le "$(date +%s)" ] || fail "$target is in the future"
elif [ -z "$latest$only_archive" ]; then
  usage
fi
[ -z "$only_archive" ] || { [ -n "$archive" ] && [ -z "$to$latest" ]; } || fail "--only-archive goes with --archive, and with no time"
carry=""
if [ -n "$target" ] && [ -z "$forget" ]; then carry=1; fi
[ -z "$keep_numbering" ] || [ -z "$carry" ] || fail "--to keeps the counters of the database in use already: --keep-numbering goes with --forget"
[ -z "$forget" ] || [ -n "$target" ] || fail "--forget goes with --to: after the end of the log, there is nothing to carry over"
case "${keep_numbering:+1}${advance:+1}${no_advance:+1}" in
  1) ;;
  "") [ -n "$carry$only_archive" ] || fail "the references given to interchanges after that time would be given again, and a partner drops one it has seen: give $([ -z "$forget" ] || echo "--keep-numbering (the database in use still answers), ")--advance-numbering <n> (past what any partner was sent since), or --no-advance (nothing was sent since)" ;;
  *) fail "give one of --keep-numbering, --advance-numbering and --no-advance" ;;
esac
case "$advance" in
  "") ;;
  *[!0-9]* | 0* | ??????????*) fail "--advance-numbering takes a whole number above 0, of 9 digits at most" ;;
esac
case "$timeline" in
  "") ;;
  *[!0-9]* | 0* | ?????????*) fail "--timeline takes a number above 0" ;;
esac
case "$system" in *[!0-9]*) fail "--system takes the number that names a folder of the repository" ;; esac
[ -n "$identity" ] || fail "the repository is encrypted: give its private key with --identity"
[ -f "$identity" ] && [ -r "$identity" ] || fail "cannot read the identity file $identity"
if [ -n "$unsigned" ]; then
  [ -z "$sign_key" ] || fail "give --sign-key or --unsigned, not both"
  signer=""
else
  [ -n "$signer" ] || fail "give the public key that signed the repository (--signer), or --unsigned to recover without checking where it comes from"
  [ -f "$signer" ] && [ -r "$signer" ] || fail "cannot read the signer's public key $signer"
  ! grep -q 'PRIVATE KEY' "$signer" || fail "$signer is a private key: give the public one (.pub)"
  command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen is needed to check the signatures: install openssh-client"
fi
[ -z "$archive" ] || [ -d "$archive" ] || fail "$archive does not exist"
command -v bash >/dev/null 2>&1 || fail "bash is needed"

compose() {
  (cd "$repo" && docker compose "$@")
}
absolute() {
  path=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
  case "$path" in *:* | *,*) fail "the path $path may not hold ':' or ','" ;; esac
  echo "$path"
}
repository=${LIBREDI_PITR_PATH:-$(sed -n 's/^LIBREDI_PITR_PATH=//p' "$repo/.env" 2>/dev/null |
  tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
[ -n "$repository" ] || fail "LIBREDI_PITR_PATH is not set: point-in-time recovery is not on (docs/point-in-time-recovery.md)"
case "$repository" in /*) ;; *) repository="$repo/$repository" ;; esac
[ -d "$repository" ] || fail "the repository $repository does not exist"

umask 077
work=$(mktemp -d)
staging=""
cleanup() {
  status=$?
  rm -rf "$work"
  [ -z "$staging" ] || rm -rf "$staging"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Puts back in the archive the files that scripts/pitr-copy.sh --archive kept and that it lacks, $added
# of them. Each is named by its hash, which is checked: where it comes from does not matter.
files_back() {
  archive=$(absolute "$archive")
  image=$(compose config --images postgres)
  key=$(absolute "$identity")
  staging=$(mktemp -d "$archive/.restore.XXXXXX")
  for bundle in "$repository/files"/[0-9]*Z.tar.zst.age; do
    [ -e "$bundle" ] || continue
    docker run --rm --interactive --network none --read-only --cap-drop ALL \
      --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" --volume "$staging:/staging" \
      --volume "$key:/run/libredi/identity:ro" --entrypoint bash "$image" -c \
      'set -o pipefail; age --decrypt --identity /run/libredi/identity | zstd --quiet --decompress --stdout | tar -x -C /staging -f -' \
      <"$bundle" || fail "${said}the files of the archive are not back: $(basename "$bundle") cannot be read"
  done
  # Objects at their place only, named by the SHA-256 of their bytes; those the archive has stay.
  if [ -d "$staging/objects" ]; then
    odd=$(find "$staging" -mindepth 1 ! -type d ! -type f | head -n 3)
    [ -z "$odd" ] || fail "${said}the files of the archive hold links or special files: $odd"
    (cd "$staging/objects" && find . -type f -exec sha256sum -- {} +) |
      awk '{ hash = $1 ""; if ($2 "" != "./" substr(hash, 1, 2) "/" substr(hash, 3, 2) "/" hash) print $2 }' >"$work/damaged"
    [ ! -s "$work/damaged" ] || fail "${said}the files of the archive are damaged: $(head -n 3 "$work/damaged" | tr '\n' ' ')"
    umask 027
    mkdir -p "$archive/objects"
    (cd "$staging/objects" && find . -type f) | while read -r file; do
      [ ! -e "$archive/objects/$file" ] || continue
      # `set -e` is off here, before an `||`.
      mkdir -p "$(dirname "$archive/objects/$file")" || exit 1
      chmod 0440 "$staging/objects/$file" || exit 1
      mv "$staging/objects/$file" "$archive/objects/$file" || exit 1
      echo "$file"
    done >"$work/added" || fail "${said}the files of the archive are not all back: see to it, then run again with --only-archive"
    added=$(wc -l <"$work/added" | tr -d ' ')
  fi
}
if [ -n "$only_archive" ]; then
  said=""
  files_back
  echo "$added files were put back in the archive $archive"
  exit 0
fi

in_use() { printf '%s\n' "$containers" | awk -v which="$1" '$2 != "exited" && $2 != "created" && $2 != "dead" && $1 ~ "^(" which ")$" { print $1 }' | sort -u | tr '\n' ' '; }
# Bounded: a server that hangs is as good as one that does not run.
sql() {
  (cd "$repo" && timeout 60 docker compose exec -T postgres psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 --quiet \
    --tuples-only --no-align --command="$1") </dev/null
}
: >"$work/counters"
current=""
# What the recovery changes, or needs to know of the stack: a rehearsal does neither.
if [ -z "$rehearse" ]; then
  # Every container that runs or may start by itself: one that restarts in a loop, or is paused, counts.
  containers=$(compose ps --all --format '{{.Service}} {{.State}}' 2>/dev/null) || fail "docker compose does not answer in $repo"
  busy=$(in_use 'api|worker|connectors|sftp-gateway|migrate')
  [ -z "$busy" ] || fail "services use the database ($busy): stop them first (docker compose stop api worker connectors sftp-gateway)"

  # 2. The database in use, when it still answers: its counters, and the last of its log, closed and
  # archived now, so that the recovery can go up to this moment.
  if [ -n "$(in_use postgres)" ] && current=$(sql "SELECT system_identifier FROM pg_control_system()" 2>/dev/null); then
    closed=$(sql "SELECT pg_current_xact_id()" >/dev/null && sql "SELECT pg_walfile_name(pg_switch_wal())") || closed=""
    tries=0
    until [ -n "$closed" ] && [ -e "$repository/$current/wal/$closed.zst.age" ]; do
      tries=$((tries + 1))
      if [ "$tries" -ge 60 ]; then
        echo "pitr-restore: the end of the log is not archived: what is on the disk of the database is used for it" >&2
        break
      fi
      sleep 1
    done
  elif [ -n "$keep_numbering" ]; then
    fail "the database in use does not answer, so its counters cannot be kept: give --advance-numbering <n>, past what any partner was sent since"
  fi
  if [ -n "$sign_key" ]; then
    "$repo/scripts/pitr-copy.sh" --sign-key "$sign_key" --wait || fail "the last of the log could not be signed"
  fi
fi

# 3. Which database, and which base backup: the newest that ended before the time asked for.
with_bases=$(cd "$repository" && find . -mindepth 3 -maxdepth 3 -type d -path './[0-9]*/base/[0-9]*Z' | cut -d/ -f2 | sort -u)
if [ -z "$system" ]; then
  if [ -n "${current:-}" ] && printf '%s\n' "$with_bases" | grep -qx "$current"; then
    system=$current
  elif [ "$(printf '%s\n' "$with_bases" | grep -c .)" = 1 ]; then
    system=$with_bases
  else
    fail "the repository holds base backups of these databases: $(printf '%s' "${with_bases:-none}" | tr '\n' ' '). Say which with --system"
  fi
fi
histories() { LIBREDI_PITR_REPOSITORY="$repository" bash "$repo/scripts/pitr-wal.sh" "$@"; }
# The history that was in use at that time. Another one holds that time too, or held it once: the
# database as people saw it then is that of the one in use.
[ -n "$timeline" ] || timeline=$(histories at "$system" "${epoch:-latest}") || fail "the histories of the database cannot be read"
verify() {
  ssh-keygen -Y verify -f "$work/allowed_signers" -I libredi-backup -n "$2" -s "$1.sig" <"$1" >/dev/null 2>&1
}
if [ -n "$signer" ]; then
  grep -v -E '^[[:space:]]*(#|$)' "$signer" | head -n 1 | awk '{ print "libredi-backup " $1 " " $2 }' >"$work/allowed_signers"
fi
# The counters of the database in use, when it is the one that is recovered: another one (that of a new
# machine, empty or restored from last night) did not give the last references.
if [ -n "$keep_numbering" ]; then
  [ "$current" = "$system" ] ||
    fail "the database in use ($current) is not the one that is recovered ($system): it does not know the last references that partners were given. Give --advance-numbering <n> instead of --keep-numbering"
  sql "COPY (SELECT c.environment_id, c.partner_id, c.kind, c.next_value, c.prefix, c.width, p.name FROM api.reference_counters c JOIN api.partners p ON p.id = c.partner_id ORDER BY 1, 2, 3) TO STDOUT" >"$work/counters" ||
    fail "cannot read the counters of the database in use: give --advance-numbering <n> instead"
fi
# What is read of a base backup is a copy, checked first: the signature covers the checksums, they
# cover both files, and nothing else is read. The newest that passes and ended before the time asked
# for is the one; one that does not pass is said, and the one before it is taken: more log to replay.
# The large file is checked last, for the one chosen only.
field() { sed -n "s/^$1=//p" "$work/bases/$2/base.txt" | head -n 1; }
sound() {
  kept="$work/bases/$1"
  mkdir -p "$kept"
  for file in SHA256SUMS SHA256SUMS.sig base.txt; do
    cp "$repository/$system/base/$1/$file" "$kept/$file" 2>/dev/null || [ "$file" = SHA256SUMS.sig ] || return 1
  done
  [ -z "$signer" ] || verify "$kept/SHA256SUMS" libredi-pitr-base || return 1
  [ "$(sed -E 's/^[0-9a-f]{64}  //' "$kept/SHA256SUMS" | tr '\n' ' ')" = "base.tar.zst.age base.txt " ] || return 1
  (cd "$kept" && grep '  base\.txt$' SHA256SUMS | sha256sum -c >/dev/null 2>&1) || return 1
  # It is the one its folder says, not another one that was moved there.
  [ "$(field name "$1")" = "$1" ] && [ "$(field system "$1")" = "$system" ] || return 1
  for number in ended timeline bytes; do
    case "$(field "$number" "$1")" in '' | *[!0-9]* | ????????????????*) return 1 ;; esac
  done
  field start_wal "$1" | grep -Eq '^[0-9A-F]{24}$' && field stop "$1" | grep -Eq '^[0-9A-F]+/[0-9A-F]+$' && field ended_at "$1" | grep -Eq '^[0-9TZ:-]{20}$'
}
base=""
first=""
refused=""
(cd "$repository/$system/base" 2>/dev/null && find . -mindepth 1 -maxdepth 1 -type d | sed 's|^\./||' |
  grep -E '^[0-9]{8}T[0-9]{6}Z$' | sort) >"$work/names" || true
while read -r name; do
  if ! sound "$name"; then
    refused="$refused $name"
    continue
  fi
  histories on "$system" "$timeline" "$(field timeline "$name")" "$(field stop "$name")" || continue
  [ -n "$first" ] || first=$name
  if [ -z "$epoch" ] || [ "$(field ended "$name")" -le "$epoch" ]; then base="$name $base"; fi
done <"$work/names"
[ -z "$refused" ] ||
  echo "pitr-restore: these base backups are left aside, $([ -n "$signer" ] && echo "not signed by the signer's key or ")not whole:$refused" >&2
[ -n "$first" ] || fail "the repository holds no base backup of the database $system that can be used for its timeline $timeline"
[ -n "$base" ] || fail "no base backup is as old as $target: a recovery can go back to $(field ended_at "$first")"
chosen=""
for name in $base; do
  if (cd "$repository/$system/base/$name" && grep '  base\.tar\.zst\.age$' "$work/bases/$name/SHA256SUMS" | sha256sum -c >/dev/null 2>&1); then
    chosen=$name
    break
  fi
  echo "pitr-restore: the base backup $name is damaged: the one before it is tried" >&2
done
[ -n "$chosen" ] || fail "no base backup is whole$([ -z "$target" ] || echo " before $target")"
base=$chosen
start=$(field start_wal "$base")

# The log from there on, file by file, in that history; and the histories themselves. A hole ends a
# recovery there: PostgreSQL says so when it is asked for a time past it, but asked for the end of the
# log, it would stop at the hole as if it were the end.
# The lists that are there now, before the files: signed while the files are listed, one would name a
# file that is not among them.
(cd "$repository/lists" 2>/dev/null && find . -maxdepth 1 -type f -name '[0-9]*Z.sums' | sed 's|^\./||' | sort) >"$work/all" || true
hole=""
status=0
histories chain "$system" "$timeline" "$start" >"$work/chain" || status=$?
case "$status" in
  0) ;;
  3) hole=$(tail -n 1 "$work/chain"); sed -i '$d' "$work/chain" ;;
  *) fail "the log of the timeline $timeline cannot be listed" ;;
esac
last=$(tail -n 1 "$work/chain")
if [ -n "$hole" ]; then
  until=$([ -z "$last" ] || date -u -d "@$(stat -c %Y "$repository/$system/wal/$last.zst.age")" '+%Y-%m-%dT%H:%M:%SZ')
  hole="the log has a hole: $hole is missing, so no recovery from this base backup goes past ${until:-the base backup itself}"
  [ -n "$target" ] || fail "$hole. Give a time before it with --to"
  echo "pitr-restore: $hole" >&2
fi
{
  sed "s|.*|$system/wal/&.zst.age|" "$work/chain"
  sed "s|.*|$system/wal/&.sha256|" "$work/chain"
  (cd "$repository" && find "$system/wal" "$system/timelines" -maxdepth 1 -type f -name '*.history*' ! -name '.*')
} | sort >"$work/needed"

# What came after that time may be in a later history: a recovery was made since. If the data in use is
# lost, it is read from that one.
ahead=$timeline
if [ -n "$carry" ]; then ahead=$(histories at "$system" latest) || fail "the histories of the database cannot be read"; fi
newest=$last
if [ "$ahead" != "$timeline" ]; then
  # Empty when that history left this one before the base backup: the recovery says so.
  : >"$work/ahead"
  if histories on "$system" "$ahead" "$(field timeline "$base")" "$(field stop "$base")"; then
    status=0
    histories chain "$system" "$ahead" "$start" >"$work/ahead" || status=$?
    case "$status" in
      0) ;;
      3) echo "pitr-restore: the log of the timeline $ahead has a hole: $(tail -n 1 "$work/ahead") is missing" >&2; sed -i '$d' "$work/ahead" ;;
      *) fail "the log of the timeline $ahead cannot be listed" ;;
    esac
  fi
  { sed "s|.*|$system/wal/&.zst.age|" "$work/ahead"; sed "s|.*|$system/wal/&.sha256|" "$work/ahead"; cat "$work/needed"; } | sort -u >"$work/both"
  mv "$work/both" "$work/needed"
  # The last file of the log: data in use that ends before it is a copy of before.
  newest=$(tail -n 1 "$work/ahead")
fi

# 4. Where the log comes from, and that all of it is there and whole.
: >"$work/signed"
if [ -n "$signer" ]; then
  # The lists made since that backup, and the older ones that name the history of a timeline, which is
  # kept for ever (all of them for the files of the archive, which are older), each with its signature.
  # One that is not signed by the key is as if it were not there: what it names is missing below.
  : >"$work/lists"
  # In one go: a week has ten thousand of them.
  (cd "$repository/lists" 2>/dev/null && xargs -r grep -l '\.history' <"$work/all") >"$work/histories" || true
  awk -v from="$base" -v all="$archive" 'reading == "histories" { history[$0]; next }
    all != "" || substr($0, 1, 16) "" >= from "" || $0 in history' reading=histories "$work/histories" reading=all "$work/all" >"$work/verify"
  while read -r name; do
    # What is used is the copy that was checked.
    cp "$repository/lists/$name" "$work/one"
    cp "$repository/lists/$name.sig" "$work/one.sig" 2>/dev/null || continue
    if verify "$work/one" libredi-pitr; then cat "$work/one" >>"$work/lists"; fi
  done <"$work/verify"
  cp "$work/needed" "$work/asked"
  if [ -n "$archive" ]; then (cd "$repository" && find files -type f ! -name '.*') >>"$work/asked"; fi
  # Each file is told apart by a name, not by `NR == FNR`: with no list at all, that would take the
  # files asked for as the lists.
  awk 'reading == "lists" { hash[substr($0, 67)] = $0; next }
    $0 in hash { print hash[$0]; next }
    { print $0 >missing }' missing="$work/missing" reading=lists "$work/lists" reading=asked "$work/asked" >"$work/sums"
  if [ -n "$rehearse" ] && [ -s "$work/missing" ]; then
    # The last files of the log may wait for their list, on the server or when they were copied before
    # it: the recovery ends at the last that is signed, and says when. Any other is a fault.
    end=$(sed -n 's/^[0-9a-f]*  .*\/wal\/\([0-9A-F]*\)\.zst\.age$/\1/p' "$work/sums" | sort | tail -n 1)
    [ -n "$end" ] || fail "no file of the log is in a list signed by the signer's key: a recovery would refuse it. Does scripts/pitr-copy.sh run every minute, with that key?"
    awk -v end="$end" '{ name = $0; sub(/.*\//, "", name) }
      /\/wal\/[0-9A-F]+\./ && substr(name, 1, 24) "" > end "" { next }
      { print }' "$work/missing" >"$work/fault"
    mv "$work/fault" "$work/missing"
  fi
  if [ -s "$work/missing" ]; then
    fail "$(wc -l <"$work/missing" | tr -d ' ') files of the repository are in no list signed by the signer's key, $(head -n 1 "$work/missing") first: sign them on the machine that wrote them (--sign-key), or --unsigned"
  fi
  if [ -s "$work/sums" ]; then
    (cd "$repository" && sha256sum -c "$work/sums" >"$work/checked" 2>&1) ||
      fail "files of the repository were changed after they were signed: $(grep -v ': OK$' "$work/checked" | head -n 3 | tr '\n' ' ')"
  fi
  # And the other way: what was signed after the last of them, in each history that is read, is there.
  # Files that were taken away would make the log end early.
  sed -E 's/^[0-9a-f]{64}  //' "$work/lists" >"$work/named"
  : >"$work/gone"
  for read in "$timeline $last" "$ahead $newest"; do
    [ -n "${read#* }" ] || continue
    awk -v from="$system/wal/$(printf '%08X' "${read% *}")" -v last="${read#* }" '
      index($0, from) == 1 && /\/[0-9A-F]+\.zst\.age$/ { name = $0; sub(/.*\//, "", name); if (substr(name, 9, 16) "" > substr(last, 9) "") print }' \
      "$work/named" >>"$work/gone"
  done
  [ ! -s "$work/gone" ] ||
    fail "$(wc -l <"$work/gone" | tr -d ' ') files of the log were signed and are not in the repository, $(head -n 1 "$work/gone") first: bring them back from the bucket (scripts/pitr-copy.sh --fetch), or --unsigned to recover without them"
  # The container checks again each file as it reads it.
  cp "$work/sums" "$work/signed"
fi

segments=$(wc -l <"$work/chain" | tr -d ' ')
echo "pitr-restore: from the base backup $system/base/$base (ended $(field ended_at "$base"), $(field bytes "$base") bytes), then $segments files of the log on timeline $timeline, up to $([ -n "$target" ] && echo "$target" || echo "the end of the log")"
if [ -z "$yes$rehearse" ]; then
  [ -z "$carry" ] || echo "pitr-restore: what the gateway received, sent and numbered since is carried over (--forget: not)" >&2
  echo "pitr-restore: nothing was changed. This REPLACES the database, which is kept beside it. Run again with --yes to do it." >&2
  exit 2
fi

# 5. The recovery, in a container of PostgreSQL with the same mounts, in a folder beside the data in
# use. Only when it ends at the time asked for, its counters moved, does it take the place.
if [ -z "$rehearse" ]; then
  # Whether it answered or not: two servers on one folder would destroy it.
  compose stop postgres >/dev/null 2>&1 || fail "PostgreSQL does not stop: nothing was changed"
  containers=$(compose ps --all --format '{{.Service}} {{.State}}' 2>/dev/null) || fail "docker compose does not answer: nothing was changed"
  [ -z "$(in_use postgres)" ] || fail "PostgreSQL does not stop: nothing was changed"
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)
recover=$(
  cat <<'RECOVER'
set -euo pipefail
export LC_ALL=C
umask 077
system=$1 base=$2 start=$3 target=$4 timeline=$5 stamp=$6 numbering=$7 bytes=$8 sealed=$9 carry=${10} ahead=${11} newest=${12} rehearse=${13}
# The size of the log to replay, as it is kept (a rehearsal).
kept_log=${14:-0}
say() { echo "pitr-restore: $*" >&2; }
fail() { echo "pitr-restore: $*" >&2; exit 1; }
# In memory, as /tmp is a tmpfs: the private key, the hashes that the signer vouches for (none: an
# unsigned recovery), and the counters to keep.
part() { IFS= read -r line; base64 -d <<<"$line" >"$1"; }
part /tmp/pitr-identity
part /tmp/pitr-signed
part /tmp/counters
[[ -s /tmp/pitr-signed ]] || rm -f /tmp/pitr-signed
repository="/var/lib/libredi/pitr/$system"
[[ -d $repository/wal ]] || fail "the container does not see $repository"
new="$PGDATA.pitr-$stamp"
copies=1
later="$PGDATA.pitr-later-$stamp"
finish() {
  status=$?
  for process in ${server:-} ${beside:-}; do
    kill -QUIT "$process" 2>/dev/null && wait "$process" || true
  done
  rm -rf "$later" "$PGDATA.pitr-carry-$stamp"
  ((status == 0)) || [[ -z $new ]] || rm -rf "$new"
  rm -f /tmp/pitr-identity
}
trap finish EXIT
# What an earlier run did not finish. One that is finished has another name.
rm -rf "$PGDATA".pitr-*
mkdir -p "$(dirname "$new")"
# Unpacks the base backup into a folder, and puts there what the data in use still has of its log.
unpack() {
  local folder=$1 size free need hashing path name saved=0
  mkdir -m 700 "$folder"
  read -r size free < <(df -Pk "$folder" | awk 'NR == 2 { print $2, $4 }')
  need=$((copies * (bytes / 1024 + 262144)))
  # A rehearsal may share the disk of a PostgreSQL that runs, which stops when it is full. What the log
  # adds to the base backup is at most the log itself, some twelve times what is kept of it.
  [[ -z $rehearse ]] || need=$((need + 2097152 + size / 20 + 12 * kept_log / 1024))
  ((free > need)) ||
    fail "the volume of the database has $((free / 1024)) MiB free, and the recovery needs $((need / 1024)) MiB beside what it holds"
  copies=1
  say "unpacking the base backup..."
  # Hashed as it is read: what is unpacked is what was checked, or it is thrown away.
  rm -f /tmp/base
  mkfifo /tmp/base
  sha256sum </tmp/base >/tmp/base.sum &
  hashing=$!
  tee /tmp/base <"$repository/base/$base/base.tar.zst.age" | age --decrypt --identity /tmp/pitr-identity |
    zstd --quiet --decompress --stdout | tar -x -C "$folder" -f - ||
    fail "the base backup cannot be read: the wrong private key?"
  wait "$hashing"
  [[ $(</tmp/base.sum) == "$sealed  -" ]] || fail "the base backup changed while it was read"
  [[ $(pg_controldata "$folder" | sed -n 's/^Database system identifier: *//p') == "$system" ]] ||
    fail "the base backup is not one of the database $system"
  pg_verifybackup --quiet --exit-on-error --no-parse-wal "$folder" || fail "the base backup is not whole"

  # What the data in use still has of its log and the repository has not (docs of PostgreSQL, "Recovering
  # Using a Continuous Archive Backup", steps 2 and 7): the end of it, when its disk survived.
  if [[ -d $PGDATA/pg_wal && $(pg_controldata "$PGDATA" 2>/dev/null | sed -n 's/^Database system identifier: *//p') == "$system" ]]; then
    for path in "$PGDATA"/pg_wal/*; do
      name=${path##*/}
      [[ $name =~ ^[0-9A-F]{24}$ || $name =~ ^[0-9A-F]{8}\.history$ ]] || continue
      # Not in the repository, or there since the signed lists were read.
      [[ ! -e $repository/wal/$name.zst.age ]] ||
        { [[ -e /tmp/pitr-signed ]] && ! grep -qF -e "  $system/wal/$name.zst.age" /tmp/pitr-signed; } || continue
      [[ $name == *.history || ! ${name:8} < ${start:8} ]] || continue
      cp "$path" "$folder/pg_wal/$name"
      saved=$((saved + 1))
    done
    ((saved == 0)) || say "$saved files of the log are taken from the disk of the database"
  fi
}

# Replays the log in a folder, up to a time or (-) to its end. Leaves its server running, in $started.
replay() {
  local folder=$1 until=$2 port=$3 log=$4 history=$5
  say "replaying the log up to $([[ $until == - ]] && echo "its end" || echo "$until")..."
  touch "$folder/recovery.signal"
  local settings=(-p "$port" -c listen_addresses= -c hot_standby=off -c logging_collector=off
    -c "max_connections=${LIBREDI_MAX_CONNECTIONS:-200}"
    # Nothing is archived yet: a recovery that fails after this must leave no history behind, which
    # the next one would follow. PostgreSQL keeps all it writes here, marked to be archived, and its
    # server does it once the recovered database is in place.
    -c archive_mode=on -c archive_command=false
    -c "restore_command=bash /usr/local/lib/libredi/pitr-wal.sh fetch %f %p"
    -c "recovery_target_timeline=$history" -c recovery_target_action=promote)
  [[ $until == - ]] || settings+=(-c "recovery_target_time=$until")
  postgres -D "$folder" "${settings[@]}" >"$log" 2>&1 &
  started=$!
  # It answers once the log is replayed (no hot standby), or exits.
  until pg_isready --quiet --username=libredi --port="$port"; do
    if ! kill -0 "$started" 2>/dev/null; then
      if grep -q "recovery ended before configured recovery target was reached" "$log"; then
        fail "the log ends before $until: $(grep -oE "last completed transaction was at log time .*" "$log" | tail -n 1). Give that time, or --latest"
      fi
      grep -vE "restored log file|LOG:  (starting|listening)|archive command" "$log" | tail -n 15 >&2
      fail "the recovery failed"
    fi
    sleep 0.5
  done
}

later() { psql --username=libredi --dbname=libredi --port=5433 --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 --command="$1"; }
# With nothing in place, what came after is read from the log too: a second copy, beside.
[[ $carry != 1 || -d $PGDATA/global ]] || copies=2
unpack "$new"
# The data in use, which knows what came after that time, when it still starts. Read only, and with
# none of its log removed.
beside=""
used=$(pg_controldata "$PGDATA" 2>/dev/null | sed -n "s/^Latest checkpoint's TimeLineID: *//p") || used=""
if [[ $carry == 1 ]]; then
  if [[ -n $used && $(pg_controldata "$PGDATA" | sed -n 's/^Database system identifier: *//p') == "$system" ]]; then
    postgres -D "$PGDATA" -p 5433 -c listen_addresses= -c logging_collector=off -c default_transaction_read_only=on \
      -c autovacuum=off -c archive_mode=on -c archive_command=false \
      -c "max_connections=${LIBREDI_MAX_CONNECTIONS:-200}" >/tmp/later.log 2>&1 &
    beside=$!
    until pg_isready --quiet --username=libredi --port=5433; do
      kill -0 "$beside" 2>/dev/null || { beside=""; break; }
      sleep 0.5
    done
  fi
  # Where it is now, which its control file may not say yet. The repository may know more: then this is
  # a copy of before, put back.
  if [[ -n $beside ]]; then
    place=$(later "SELECT pg_walfile_name(pg_current_wal_lsn())")
    used=$((16#${place:0:8}))
    if ((used < ahead)) || [[ -n $newest && ${place:8} < ${newest:8} ]]; then
      say "the data that was in use ends before the log of the repository ($place, $newest): it is not taken for what came after"
      kill -INT "$beside"
      wait "$beside" || true
      beside=""
    fi
  fi
  if [[ -z $beside ]]; then
    [[ $numbering != carried ]] ||
      fail "the data that was in use is lost, or does not start: what came after that time is read from the log, whose last minute may be missing. Give --advance-numbering <n> too, past what any partner was sent in it, or --no-advance"
    say "the data that was in use is lost, or does not start: what came after is read from the log"
  fi
fi
log=/tmp/recovery.log
replay "$new" "$target" 5432 "$log" "$timeline"
server=$started
sql() { psql --username=libredi --dbname=libredi --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 "$@"; }
[[ $(sql --command="SELECT pg_is_in_recovery()") == f ]] || fail "the recovery did not end"
since=$(sql --command="SELECT pg_snapshot_xmax(pg_current_snapshot())")
if [[ -n $rehearse ]]; then
  # Every row is read once, as a page that is damaged only shows when it is read. Then all of it goes
  # with the container.
  pg_dumpall --username=libredi >/dev/null || fail "the recovered database cannot be read whole"
  end=$(sed -n 's/.*last completed transaction was at log time \([0-9-]* [0-9:]*\).*/\1/p' "$log" | tail -n 1)
  messages=none
  if [[ $(sql --command="SELECT to_regclass('api.messages') IS NOT NULL") == t ]]; then
    messages=$(sql --command="SELECT count(*) FROM api.messages")
  fi
  echo "$([[ -z $end ]] && echo - || date -u -d "$end" +%s) $messages"
  exit 0
fi

# What the gateway did after that time, from the same database later: the data in use, when it starts
# and when the time recovered is part of its history; or else the log replayed to its end.
if [[ $carry == 1 ]]; then
  began=$(grep -E "^$timeline[[:space:]]" "$(find "$new/pg_wal" -name '*.history' | sort | tail -n 1)" | tail -n 1 | cut -f2)
  if [[ -n $beside ]]; then
    bash /usr/local/lib/libredi/pitr-wal.sh on "$system" "$used" "$timeline" "$began" ||
      fail "the database in use (timeline $used) left the history of that time (timeline $timeline) before it: what it did since is not what came after. To go back there all the same: --forget, with --keep-numbering"
  else
    bash /usr/local/lib/libredi/pitr-wal.sh on "$system" "$ahead" "$timeline" "$began" ||
      fail "the latest history of the database (timeline $ahead) left that time's (timeline $timeline) before it: what was done since is not what came after. To go back there all the same: --forget"
    unpack "$later"
    replay "$later" - 5433 /tmp/later.log "$ahead"
    beside=$started
  fi
  say "carrying over what the gateway did since..."
  bash /usr/local/lib/libredi/pitr-carry.sh 5433 "$since" "$PGDATA.pitr-carry-$stamp" /tmp/report
  kill -INT "$beside"
  wait "$beside" || true
  beside=""
  rm -rf "$later"
fi

# The numbering, before anything can number. All in one transaction, and before the change of place.
case "$numbering" in
  keep)
    { echo "CREATE TEMPORARY TABLE kept (environment_id smallint, partner_id bigint, kind text, next_value bigint, prefix text, width smallint, name text);"
      echo "COPY kept FROM STDIN;"; cat /tmp/counters; echo '\.'
      cat <<'SQL'
SELECT format('pitr-restore: the counter of %s references of the partner %s (%s) is not kept: the partner was made after that time, and is gone. When you make it again, start it at %s%s',
    k.kind, k.partner_id, k.name, k.prefix, lpad(k.next_value::text, greatest(k.width, length(k.next_value::text)), '0'))
  FROM kept k WHERE NOT EXISTS (SELECT FROM api.partners p WHERE p.id = k.partner_id AND p.environment_id = k.environment_id)
  ORDER BY k.environment_id, k.partner_id, k.kind;
INSERT INTO api.reference_counters AS c (environment_id, partner_id, kind, next_value, prefix, width)
SELECT k.environment_id, k.partner_id, k.kind, k.next_value, k.prefix, k.width FROM kept k JOIN api.partners p ON p.id = k.partner_id AND p.environment_id = k.environment_id
ON CONFLICT (environment_id, partner_id, kind)
DO UPDATE SET next_value = greatest(c.next_value, excluded.next_value), updated_at = now();
SQL
    } | sql --single-transaction >&2 || fail "the counters could not be kept" ;;
  none | carried) ;;
  *) # And a partner that is sent interchanges and had no counter yet: it would start again at 1.
    sql --set=n="$numbering" --single-transaction <<'SQL' || fail "the counters could not be moved"
UPDATE api.reference_counters SET next_value = next_value + :n, updated_at = now();
INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value)
SELECT DISTINCT f.environment_id, f.partner_id, 'interchange', 1 + :n FROM api.flows f
WHERE f.direction = 'outbound' AND f.partner_id IS NOT NULL
ON CONFLICT DO NOTHING;
SQL
    ;;
esac
# The roles went back with the rest, and .env did not: the passwords that compose.yaml gives PostgreSQL
# are those of now. The other login roles get theirs at each start (the service migrate).
# Read from the environment, never on a command line.
sql <<<$'\\getenv password POSTGRES_PASSWORD\nALTER ROLE libredi PASSWORD :\'password\';' || fail "the password of the database could not be set"
if [[ -n ${SFTPGO_DB_PASSWORD:-} && $(sql --command="SELECT count(*) FROM pg_roles WHERE rolname = 'sftpgo'") == 1 ]]; then
  sql <<<$'\\getenv password SFTPGO_DB_PASSWORD\nALTER ROLE sftpgo PASSWORD :\'password\';' || fail "the password of the SFTP gateway's database could not be set"
fi
# One that is past its width, or past the 14 characters of a reference, refuses to number.
full=$(sql --command="SELECT string_agg(format('%s of the partner %s in the environment %s', kind, partner_id, environment_id), ', ')
  FROM api.reference_counters WHERE (width > 0 AND length(next_value::text) > width) OR length(prefix) + length(next_value::text) > 14") ||
  fail "the counters cannot be read"
[[ -z $full ]] || echo "pitr-restore: these counters are past their width, and refuse to number until they are widened: $full" >&2
sql --command="CHECKPOINT"
history=$(find "$new/pg_wal/archive_status" -name '*.history.ready')
[[ -n $history ]] || fail "the history of the new timeline is not marked to be archived"
kill -INT "$server"
wait "$server" || true
server=""
[[ $(pg_controldata "$new" | sed -n 's/^Database cluster state: *//p') == "shut down" ]] || fail "the recovered database did not stop cleanly"

# Finished, and named so. From here on, nothing removes it.
recovered="$PGDATA.recovered-$stamp"
mv "$new" "$recovered"
new=""
kept=""
if [[ -e $PGDATA ]]; then
  kept="$PGDATA.before-pitr-$stamp"
  mv "$PGDATA" "$kept" || fail "the database in use cannot give its place to the recovered one, which is in $recovered"
fi
if ! mv "$recovered" "$PGDATA"; then
  [[ -z $kept ]] || mv "$kept" "$PGDATA"
  fail "the recovered database, in $recovered, could not take the place of the one in use, which is as it was"
fi
# It is in place: what fails now is only told.
set +e
sync "$(dirname "$PGDATA")"
end=$(sed -n 's/.*last completed transaction was at log time \([0-9-]* [0-9:]*\).*/\1/p' "$log" | tail -n 1)
say "recovered on timeline $(pg_controldata "$PGDATA" | sed -n "s/^Latest checkpoint's TimeLineID: *//p"); the last transaction it holds is of ${end:-before the base backup} UTC"
# scripts/pitr-check.sh writes one every minute: with none near the time asked for, the log is not
# what the person thinks it is.
if [[ $target != - && -n $end ]]; then
  before=$(($(date -u -d "${target%%.*}" +%s) - $(date -u -d "$end" +%s)))
  ((before < 300)) || say "WARNING: that is $before seconds before the time asked for: nothing was written in between, in this history. Was the database in use then? See --timeline"
fi
[[ -z $kept ]] || say "the database of before is kept in $kept ($(du -sh "$kept" | cut -f1))"
# What the host keeps is on the standard output, the rest on the other.
[[ $carry != 1 ]] || cat /tmp/report
exit 0
RECOVER
)
numbering=none
[ -z "$carry" ] || numbering=carried
[ -z "$no_advance" ] || numbering=none
[ -z "$keep_numbering" ] || [ -n "$carry" ] || numbering=keep
[ -z "$advance" ] || numbering=$advance
if [ -n "$rehearse" ]; then
  # The image of the stack's PostgreSQL when this machine has it; elsewhere, the same one built.
  if ! image=$( (cd "$repo" && docker compose config --images postgres) 2>/dev/null) ||
    ! docker image inspect "$image" >/dev/null 2>&1; then
    image=libredi-postgres:rehearse
    docker build --quiet --tag "$image" "$repo/infra/postgres" >/dev/null || fail "the image of PostgreSQL could not be built"
  fi
  started=$(date +%s)
  kept_log=$(cd "$repository/$system/wal" && sed 's/$/.zst.age/' "$work/chain" | xargs -r stat -c %s | awk '{ n += $1 } END { printf "%d", n }')
  # Its data is in a volume of the container, which goes with it. The repository is read only.
  for file in "$identity" "$work/signed" "$work/counters"; do
    base64 -w 0 <"$file"
    echo
  done | docker run --rm --interactive --label org.libredi.rehearse=1 --network none --read-only \
    --tmpfs /tmp:noexec,nosuid,nodev --tmpfs /var/run/postgresql:noexec,nosuid,nodev --cap-drop ALL \
    --security-opt no-new-privileges:true --user postgres --group-add "$(stat -c %g "$repository/$system")" \
    --pids-limit 512 --memory 1g --memory-swap 1g --cpus 2 \
    --volume "$(absolute "$repository"):/var/lib/libredi/pitr:ro" \
    --volume "$repo/scripts/pitr-wal.sh:/usr/local/lib/libredi/pitr-wal.sh:ro" --entrypoint bash "$image" \
    -c "$recover" pitr-restore "$system" "$base" "$start" "${target:--}" "$timeline" "$stamp" none \
    "$(field bytes "$base")" "$(sed -n 's/  base\.tar\.zst\.age$//p' "$work/bases/$base/SHA256SUMS")" 0 "$ahead" "$newest" 1 "$kept_log" \
    >"$work/rehearsed" || fail "THE REHEARSAL FAILED: a recovery would fail too"
  took=$(($(date +%s) - started))
  read -r end messages <"$work/rehearsed" || fail "the rehearsal says nothing of what it recovered"
  case "$end" in *[!0-9]* | '') end=$(field ended "$base") ;; esac
  behind=$(($(date +%s) - end))
  # The check writes a transaction every minute: a day without one is a log that no longer comes.
  [ -n "$target" ] || [ "$behind" -lt 86400 ] ||
    fail "THE REHEARSAL FAILED: the log ends $((behind / 3600)) hours ago. Is the repository still written to, signed, and copied here? (scripts/pitr-check.sh, on the server)"
  echo "Rehearsed: the database $system, from the base backup $base and $segments files of the log, in $took s. Its last transaction is of $(date -u -d "@$end" '+%Y-%m-%d %H:%M:%S') UTC, and it holds $messages messages. It is thrown away."
  if [ -n "$metrics" ]; then
    temporary=$(mktemp "$metrics/.libredi_pitr_rehearsal.prom.XXXXXX")
    cat >"$temporary" <<METRICS
# HELP libredi_pitr_rehearsal_last_success_timestamp_seconds When scripts/pitr-restore.sh --rehearse last recovered the database.
# TYPE libredi_pitr_rehearsal_last_success_timestamp_seconds gauge
libredi_pitr_rehearsal_last_success_timestamp_seconds $(date +%s)
# HELP libredi_pitr_rehearsal_duration_seconds How long that recovery took.
# TYPE libredi_pitr_rehearsal_duration_seconds gauge
libredi_pitr_rehearsal_duration_seconds $took
METRICS
    chmod 0644 "$temporary"
    mv "$temporary" "$metrics/libredi_pitr_rehearsal.prom"
  fi
  exit 0
fi
# The api tokens that the files of this installation hold (the connectors', config/secrets): kept,
# made since or not. Their ids, which are no secret.
held=""
if [ -n "$carry" ]; then
  config=${LIBREDI_CONFIG_PATH:-$(sed -n 's/^LIBREDI_CONFIG_PATH=//p' "$repo/.env" 2>/dev/null |
    tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
  case "${config:=./config}" in /*) ;; *) config="$repo/$config" ;; esac
  for file in "$config"/secrets/*; do
    [ -f "$file" ] || continue
    if [ -r "$file" ]; then
      grep -aoE 'libredi_[0-9a-f]{16}_' "$file" | cut -d_ -f2 >>"$work/held" || true
    else
      echo "pitr-restore: cannot read $file: if it holds an api token made after that time, make another one" >&2
    fi
  done
  [ ! -s "$work/held" ] || held=$(sort -u "$work/held" | paste -sd, -)
fi
for file in "$identity" "$work/signed" "$work/counters"; do
  base64 -w 0 <"$file"
  echo
done | compose run --rm --no-deps --no-TTY \
  --volume "$repo/scripts/pitr-carry.sh:/usr/local/lib/libredi/pitr-carry.sh:ro" \
  --env "LIBREDI_MAX_CONNECTIONS=${LIBREDI_POSTGRES_MAX_CONNECTIONS:-200}" --env "LIBREDI_PITR_TOKENS=$held" --entrypoint bash postgres \
  -c "$recover" pitr-restore "$system" "$base" "$start" "${target:--}" "$timeline" "$stamp" "$numbering" \
  "$(field bytes "$base")" "$(sed -n 's/  base\.tar\.zst\.age$//p' "$work/bases/$base/SHA256SUMS")" "${carry:-0}" "$ahead" "$newest" "" >"$work/report" ||
  fail "the database is as it was before: start it again with docker compose up --detach --wait"
# The only record of what was undone: kept before anything else can fail.
report="$repo/recovery-$stamp.txt"
{
  echo "Recovery of $(date -u +%Y-%m-%dT%H:%M:%SZ): the database $system, $([ -n "$target" ] && echo "to $target" || echo "to the end of its log")"
  [ -z "$forget" ] || echo "What came after that time was forgotten (--forget): the messages sent since may be sent again."
  cat "$work/report"
} >"$report" || fail "the database is recovered, and its report could not be written in $report: $(cat "$work/report")"
compose up --detach --wait --no-deps postgres >/dev/null 2>&1 ||
  fail "the database is recovered and does not start: docker compose logs postgres"

# 6. The files the gateway archived after the last backup.
added=0
said="the database is recovered; "
if [ -n "$archive" ]; then files_back; fi

# 7. The archive and the database, one against the other: the files that are missing, and those that
# the database does not know. Received in the last minute of a machine that is lost, they have no
# message. For a person, in the report.
files=$archive
if [ -z "$files" ]; then
  files=${LIBREDI_ARCHIVE_PATH:-$(sed -n 's/^LIBREDI_ARCHIVE_PATH=//p' "$repo/.env" 2>/dev/null |
    tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
  case "${files:=./data/archive}" in /*) ;; *) files="$repo/$files" ;; esac
fi
if [ -d "$files/objects" ]; then
  # Every file of the archive, by its name, and every one that the database names.
  (cd "$files/objects" && find . -type f) >"$work/objects" || echo "  the archive $files could not be read whole" >>"$report"
  sed 's|.*/||' "$work/objects" | grep -E '^[0-9a-f]{64}$' | LC_ALL=C sort >"$work/names" || true
  compose exec -T postgres psql --username=libredi --dbname=libredi --set=ON_ERROR_STOP=1 --quiet --tuples-only \
    --no-align --command="COPY (SELECT encode(sha256, 'hex') FROM api.archive_objects) TO STDOUT" </dev/null >"$work/named" ||
    fail "the database is recovered, and could not be compared with the archive: run scripts/pitr-check.sh, and read $report"
  LC_ALL=C sort -o "$work/named" "$work/named"
  LC_ALL=C comm -13 "$work/names" "$work/named" >"$work/absent"
  if [ -s "$work/absent" ]; then
    {
      echo "Files that messages name and that the archive does not have ($(wc -l <"$work/absent" | tr -d ' ')):"
      echo "  of messages that the retention removed since, and that are back until it removes them again; or"
      echo "  lost: look for them in the last backup (scripts/restore.sh --archive), or in the bucket (--archive)."
      head -n 20 "$work/absent" | sed 's/^/  /'
    } >>"$report"
  fi
  # And the others, of those written since an hour before the base backup: a file is archived before
  # its message is recorded. Older ones wait for the retention to remove them.
  (cd "$files/objects" && find . -type f -newermt "@$(($(field ended "$base") - 3600))") | sed 's|.*/||' | LC_ALL=C sort >"$work/recent" || true
  LC_ALL=C comm -13 "$work/named" "$work/recent" | grep -E '^[0-9a-f]{64}$' >"$work/strangers" || true
  if [ -s "$work/strangers" ]; then
    {
      echo "Files of the archive that no message names ($(wc -l <"$work/strangers" | tr -d ' ')), in $files/objects:"
      echo "  Those that begin with an interchange (UNB: its sender, recipient and reference) may be orders"
      echo "  that were received and lost. Look whether the reference is known (the console, Messages), and"
      echo "  send again those that are not: docs/point-in-time-recovery.md#files-that-no-message-names."
      head -n 200 "$work/strangers" | while read -r sha256; do
        file="$(echo "$sha256" | cut -c1-2)/$(echo "$sha256" | cut -c3-4)/$sha256"
        # Of the service segment, up to the reference (0020): what follows can be a password (0022).
        # Printable characters only, and nothing of the content.
        interchange=$(head -c 1000 "$files/objects/$file" | tr '\r\n' '  ' | LC_ALL=C tr -cd ' -~' |
          sed -nE "s/^(UNA.{6})? *UNB\+([^']{0,150}).*/UNB+\\2/p" | cut -d+ -f1-6)
        echo "  $(date -u -d "@$(stat -c %Y "$files/objects/$file")" '+%Y-%m-%d %H:%M:%S') $file${interchange:+ $interchange}"
      done
      [ "$(wc -l <"$work/strangers")" -le 200 ] || echo "  and $(($(wc -l <"$work/strangers") - 200)) more"
    } >>"$report"
  fi
else
  echo "The archive is not a folder of this machine: compare it with the database by hand." >>"$report"
fi
cat "$report"

echo "Recovered the database $system $([ -n "$target" ] && echo "to $target" || echo "to the end of its log")$([ -z "$archive" ] || echo ", and $added files of the archive")."
echo "Before you start the services, read what the recovery leaves to you (docs/point-in-time-recovery.md#after-a-recovery). What is above is in $report. Then: docker compose up --detach --wait, and a new base backup: scripts/pitr-base.sh"
