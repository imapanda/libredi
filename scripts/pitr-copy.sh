#!/bin/sh
# Keeps the repository of point-in-time recovery (docs/point-in-time-recovery.md) provable and off
# the machine. From cron, every minute:
#
#   scripts/pitr-copy.sh (--sign-key <file> | --unsigned) [--archive <archive folder>]
#                        [--bucket <file>] [--metrics <folder>] [--wait]
#
# (--wait: behind a run that is not over, instead of leaving it to that one) and, on the machine that recovers, to bring a repository back from the bucket:
#
#   scripts/pitr-copy.sh --fetch <empty folder> --bucket <file>
#
# 1. --archive: the files the gateway archived since the last run (of a folder; an S3 archive is
#    copied by its own bucket) are added to the repository, in one tar, compressed and encrypted to
#    the keys of LIBREDI_PITR_RECIPIENTS: a log that names files nobody kept recovers half. The
#    files from before are in the nightly backup (scripts/backup.sh --archive); the first run takes
#    those of the last two days.
# 2. What is new in the repository is listed with its SHA-256, and the list signed with the key that
#    signs the backups (default $LIBREDI_BACKUP_SIGNING_KEY): replaying a log runs what it says as
#    the superuser, and age proves nothing about who wrote a file.
# 3. --bucket: what each list names goes to an S3-compatible bucket, and the list last, so that a
#    list in the bucket names files that are there. Nothing of the bucket is changed or removed: its
#    lifecycle rule removes what is old, and the credentials need only to list, read and write. The
#    small files that say how the histories of a database follow each other are written again every
#    day, the same, so that the rule leaves them.
#
# --bucket is a file of NAME=value lines, readable by its owner only: LIBREDI_PITR_BUCKET
# (bucket/prefix), and the settings of rclone for a remote named PITR (RCLONE_CONFIG_PITR_TYPE=s3,
# _PROVIDER, _ENDPOINT, _REGION, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY). rclone runs from its image.
#
# A run that fails says why, exits 1, and the next one goes on from there. See the guide.
set -eu

# rclone (https://rclone.org, MIT): a copy in parts, checked, with retries, to any S3-compatible store.
rclone_image="rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134"

repo=$(cd "$(dirname "$0")/.." && pwd)
sign_key="${LIBREDI_BACKUP_SIGNING_KEY:-}"
unsigned=""
archive=""
bucket=""
fetch=""
metrics=""
behind=""

usage() {
  echo "Usage: scripts/pitr-copy.sh (--sign-key <file> | --unsigned) [--archive <archive folder>] [--bucket <file>] [--metrics <folder>] [--wait]" >&2
  echo "       scripts/pitr-copy.sh --fetch <empty folder> --bucket <file>" >&2
  exit 2
}
fail() {
  echo "pitr-copy: $*" >&2
  exit 1
}
while [ $# -gt 0 ]; do
  case "$1" in
    --sign-key) [ $# -ge 2 ] || usage; sign_key=$2; shift 2 ;;
    --unsigned) unsigned=1; shift ;;
    --archive) [ $# -ge 2 ] || usage; archive=$2; shift 2 ;;
    --bucket) [ $# -ge 2 ] || usage; bucket=$2; shift 2 ;;
    --fetch) [ $# -ge 2 ] || usage; fetch=$2; shift 2 ;;
    --metrics) [ $# -ge 2 ] || usage; metrics=$2; shift 2 ;;
    --wait) behind=1; shift ;;
    -h | --help) usage ;;
    *) echo "pitr-copy: unknown argument $1" >&2; usage ;;
  esac
done

compose() {
  (cd "$repo" && docker compose "$@")
}
# A setting of the environment, or of .env, without the quotes Compose would remove.
setting() {
  eval "value=\${$1:-}"
  # shellcheck disable=SC2154 # set by eval
  [ -n "$value" ] || value=$(sed -n "s/^$1=//p" "$repo/.env" 2>/dev/null | tail -n 1 |
    sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")
  printf '%s' "$value"
}
# A path as --volume takes it: absolute, and it splits on ':'.
absolute() {
  path=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
  case "$path" in *:* | *,*) fail "the path $path may not hold ':' or ','" ;; esac
  echo "$path"
}

target=""
if [ -n "$bucket" ]; then
  [ -f "$bucket" ] && [ -r "$bucket" ] || fail "cannot read the settings of the bucket $bucket"
  case "$(stat -c %a "$bucket")" in
    *00) ;;
    *) fail "$bucket holds the key of the bucket and others can read it: chmod 600 $bucket" ;;
  esac
  target=$(sed -n 's/^LIBREDI_PITR_BUCKET=//p' "$bucket" | tail -n 1)
  [ -n "$target" ] || fail "$bucket does not set LIBREDI_PITR_BUCKET (bucket/prefix)"
  bucket=$(absolute "$bucket")
fi
# rclone as the caller, seeing the repository only: $1 is the folder and how it is mounted, then its
# arguments. The network
# is Docker's default; scripts/test-pitr.sh gives its own, where its bucket is.
rclone() {
  folder=$1
  shift
  docker run --rm --interactive --read-only --tmpfs /tmp --cap-drop ALL \
    --pids-limit 128 --memory 512m --memory-swap 512m \
    --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" ${LIBREDI_PITR_BUCKET_NETWORK:+--network "$LIBREDI_PITR_BUCKET_NETWORK"} \
    --env RCLONE_CONFIG=/tmp/rclone.conf --env-file "$bucket" --volume "$folder" \
    "$rclone_image" --quiet --contimeout 10s --timeout 60s --retries 3 --s3-no-check-bucket "$@"
}

if [ -n "$fetch" ]; then
  [ -n "$bucket" ] || usage
  [ -d "$fetch" ] && [ -z "$(ls -A "$fetch")" ] || fail "$fetch is not an empty folder"
  fetch=$(absolute "$fetch")
  umask 027
  rclone "$fetch:/repository" copy --immutable "PITR:$target" /repository || fail "the repository did not come back whole: empty $fetch and run again"
  # PostgreSQL reads it in its container, through the group, and adds the next log to it.
  chmod -R g+rwX "$fetch"
  find "$fetch" -type d -exec chmod g+s {} +
  echo "Fetched $(find "$fetch" -type f | wc -l | tr -d ' ') files ($(du -sh "$fetch" | cut -f1)) into $fetch"
  exit 0
fi

if [ -n "$unsigned" ]; then
  sign_key=""
else
  [ -n "$sign_key" ] || fail "give the key that signs the backups (--sign-key or LIBREDI_BACKUP_SIGNING_KEY), or --unsigned"
  [ -f "$sign_key" ] && [ -r "$sign_key" ] || fail "cannot read the signing key $sign_key"
  command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen is needed to sign: install openssh-client"
fi
if [ -n "$archive" ]; then
  [ -d "$archive/objects" ] || fail "$archive is not an archive folder (it has no objects/)"
fi
if [ -n "$metrics" ]; then
  [ -d "$metrics" ] && [ -w "$metrics" ] || fail "cannot write in the metrics folder $metrics"
fi
repository=$(setting LIBREDI_PITR_PATH)
[ -n "$repository" ] || fail "LIBREDI_PITR_PATH is not set: point-in-time recovery is not on (docs/point-in-time-recovery.md)"
case "$repository" in /*) ;; *) repository="$repo/$repository" ;; esac
[ -d "$repository" ] && [ -w "$repository" ] || fail "the repository $repository is not a folder this user can write in"
repository=$(absolute "$repository")
recipients=$(setting LIBREDI_PITR_RECIPIENTS)
case "$recipients" in /*) ;; *) recipients="$repo/$recipients" ;; esac

umask 027
mkdir -p "$repository/lists" "$repository/files"
# A copy slower than a minute is not doubled by the next one: that one has nothing to say.
exec 9>"$repository/lists/.lock"
if [ -n "$behind" ]; then
  flock -w 600 9 || fail "another run has not ended for 10 minutes"
else
  flock -n 9 || exit 0
fi
work=$(mktemp -d)
cleanup() {
  status=$?
  rm -rf "$work"
  rm -f "$repository"/files/.*.tmp "$repository"/lists/.*.tmp
  [ -z "$temporary" ] || rm -f "$temporary"
  exit "$status"
}
temporary=""
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 1. What PostgreSQL wrote, before the files of the archive are listed: a file is archived before the
# row that names it, so the files found next hold all those this log names.
# Names of these scripts only: what else is in the folder is nobody's to vouch for. Each step of its
# own: sh says nothing of a `find` that fails at the head of a pipe, and its files would be missed.
# A base backup in the making has a hidden name, and may go meanwhile.
(cd "$repository" && find . -mindepth 1 -name '.*' ! -name . -prune -o -type f -print) >"$work/found" ||
  fail "the repository cannot be read whole: do its folders belong to the group of this user, mode 2770?"
sed 's|^\./||' "$work/found" |
  grep -E '^[0-9]+/(wal/[0-9A-F]{8}[0-9A-Za-z.]*\.(zst\.age|sha256)|timelines/[0-9A-F]{8}\.history|base/[0-9]{8}T[0-9]{6}Z/(base\.tar\.zst\.age|base\.txt|SHA256SUMS|SHA256SUMS\.sig))$' >"$work/now" || true

if [ -n "$archive" ]; then
  # By the time of its inode (ctime), which a file gets when it takes its name in the archive: that of
  # its bytes is older, and a file still being written at the last run would be missed. The mark is
  # two seconds early; a file taken twice is the same file.
  touch -d '2 seconds ago' "$repository/lists/.archived.next"
  mark="$repository/lists/.archived"
  if [ ! -f "$mark" ]; then
    mark="$work/mark"
    touch -d '2 days ago' "$mark"
  fi
  # The folders first: a file that takes its name changes the time of its folder, and there are 65,536
  # of them (<2 hex>/<2 hex>) however many millions of files they hold. Then the files of those only:
  # to read the time of every file of the archive each minute would push the pages of PostgreSQL out of
  # the memory of the machine.
  unread() { fail "the archive $archive cannot be read whole"; }
  (cd "$archive" && find objects -mindepth 2 -maxdepth 2 -type d -cnewer "$mark" -print0) >"$work/folders" || unread
  # shellcheck disable=SC2016 # expanded by the shell that xargs starts
  (cd "$archive" && MARK="$mark" xargs -0 -r sh -c 'exec find "$@" -maxdepth 1 -type f -cnewer "$MARK"' folders \
    <"$work/folders") >"$work/files" || unread
  # Names of the archive only (<2 hex>/<2 hex>/<64 hex>), nothing else of the folder.
  grep -E '^objects/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$' "$work/files" >"$work/objects" || true
  if [ -s "$work/objects" ]; then
    [ -f "$recipients" ] && [ -r "$recipients" ] || fail "cannot read the recipients file $recipients (LIBREDI_PITR_RECIPIENTS)"
    recipients=$(absolute "$recipients")
    image=$(compose config --images postgres)
    bundle="$(date -u +%Y%m%dT%H%M%SZ).tar.zst.age"
    # One that cannot be read fails the run, which says it. So does one that the retention removes
    # right now: the next run does without it.
    {
      tar -C "$archive" -cf - -T "$work/objects" 2>"$work/tar" ||
        echo "tar: $(head -n 3 "$work/tar" | tr '\n' ' ')" >>"$work/failed"
    } | docker run --rm --interactive --network none --read-only --cap-drop ALL \
      --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" \
      --volume "$recipients:/run/libredi/recipients:ro" --entrypoint bash "$image" \
      -c 'set -o pipefail; zstd --quiet --stdout | age --encrypt --recipients-file /run/libredi/recipients' \
      >"$repository/files/.$bundle.tmp" || echo "encrypting the files of the archive" >>"$work/failed"
    [ ! -s "$work/failed" ] || fail "$(tr '\n' ' ' <"$work/failed")failed"
    sync "$repository/files/.$bundle.tmp"
    mv "$repository/files/.$bundle.tmp" "$repository/files/$bundle"
  fi
fi
(cd "$repository" && find files -type f | grep -E '^files/[0-9]{8}T[0-9]{6}Z\.tar\.zst\.age$') >>"$work/now" || true

# 2. The list of what no list names yet, signed. Its time is taken now, after every file it names:
# scripts/pitr-base.sh removes the lists older than the oldest base backup.
sort "$work/now" >"$work/sorted"
(cd "$repository/lists" && find . -maxdepth 1 -type f -name '[0-9]*Z.sums') >"$work/lists" || fail "the lists of the repository cannot be read"
sed -E 's|^\./(.*)\.sums$|\1|' "$work/lists" >"$work/lists.names"
(cd "$repository/lists" && xargs -r cat -- <"$work/lists") >"$work/lines" || fail "the lists of the repository cannot be read"
sed -E 's/^[0-9a-f]{64}  //' "$work/lines" | sort >"$work/listed"
comm -23 "$work/sorted" "$work/listed" >"$work/new"
if [ -s "$work/new" ]; then
  # Later than every other list and base backup, even when the clock was put back.
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  last=$({ cat "$work/lists.names"; sed -nE 's|^[0-9]+/base/([0-9TZ]{16})/.*|\1|p' "$work/now"; } | sort | tail -n 1)
  if [ -n "$last" ] && printf '%s %s\n' "$stamp" "$last" | awk '{ exit !($1 "" <= $2 "") }'; then
    stamp=$(date -u -d "$(echo "$last" | sed -E 's/^(.{4})(..)(..)T(..)(..)(..)Z$/\1-\2-\3T\4:\5:\6Z/') + 1 second" +%Y%m%dT%H%M%SZ)
  fi
  list="$repository/lists/.$stamp.sums.tmp"
  # A base backup removes old log: a file gone meanwhile is not listed.
  (cd "$repository" && while read -r file; do
    if [ -e "$file" ]; then printf '%s\0' "$file"; fi
  done <"$work/new" | xargs -0 -r sha256sum --) >"$list" || fail "cannot read the new files of the repository"
  if [ -n "$sign_key" ]; then
    signed=$(ssh-keygen -Y sign -f "$sign_key" -n libredi-pitr "$list" 2>&1) || fail "signing failed: $signed"
    mv "$list.sig" "$repository/lists/$stamp.sums.sig"
  fi
  sync "$list"
  mv "$list" "$repository/lists/$stamp.sums"
  sync "$repository/lists"
fi
if [ -n "$archive" ]; then mv "$repository/lists/.archived.next" "$repository/lists/.archived"; fi

# From here on the lists are whole: the next run may make its own while this one copies, which takes
# as long as a base backup is large.
flock -u 9
if [ -n "$bucket" ]; then
  exec 8>"$repository/lists/.copying"
  flock -n 8 || exit 0
fi

# 3. To the bucket: for each list not copied yet, its files and its signature, then itself.
if [ -n "$bucket" ]; then
  # The lists that have no mark, in one pass: a week of them is ten thousand.
  (cd "$repository/lists" && find . -maxdepth 1 -type f -name '[0-9]*Z.sums' | sed 's|^\./||' | sort) >"$work/lists"
  (cd "$repository/lists" && find . -maxdepth 1 -type f -name '[0-9]*Z.sums.copied' | sed 's|^\./||; s|\.copied$||' | sort) >"$work/marks"
  comm -23 "$work/lists" "$work/marks" >"$work/tocopy"
  while read -r name; do
    list="$repository/lists/$name"
    (cd "$repository" && { sed -E 's/^[0-9a-f]{64}  //' "$list"; echo "lists/$name.sig"; } | while read -r file; do
      if [ -e "$file" ]; then echo "$file"; fi
    done) >"$work/batch"
    { rclone "$repository:/repository:ro" copy --files-from-raw - --immutable --no-traverse /repository "PITR:$target" \
      <"$work/batch" &&
      rclone "$repository:/repository:ro" copyto --immutable "/repository/lists/$name" "PITR:$target/lists/$name" </dev/null; } \
      2>"$work/rclone" ||
      fail "the copy to the bucket failed, and will go on from there: $(tail -n 2 "$work/rclone" | tr '\n' ' ')"
    touch "$list.copied"
  done <"$work/tocopy"
  # The histories of the timelines are read by every later recovery, however old they are: once a day
  # they are written again, as they are, so that a rule of the bucket that removes what is old leaves
  # them. With the lists that name them.
  if [ -z "$(find "$repository/lists/.histories" -mmin -1440 2>/dev/null)" ]; then
    (cd "$repository" && find . -type f \( -path './[0-9]*/wal/*.history.*' -o -path './[0-9]*/timelines/*.history' \) ! -name '.*' &&
      find lists -type f -name '[0-9]*Z.sums' -exec grep -l '\.history' {} + | sed 'p; s/$/.sig/') >"$work/histories" || true
    sed 's|^\./||' "$work/histories" | while read -r file; do
      if [ -e "$repository/$file" ]; then echo "$file"; fi
    done >"$work/batch"
    [ ! -s "$work/batch" ] || rclone "$repository:/repository:ro" copy --files-from-raw - --ignore-times --no-traverse \
      /repository "PITR:$target" <"$work/batch" 2>"$work/rclone" ||
      fail "the histories of the database could not be written again in the bucket: $(tail -n 2 "$work/rclone" | tr '\n' ' ')"
    touch "$repository/lists/.histories"
  fi
fi

if [ -n "$metrics" ]; then
  temporary=$(mktemp "$metrics/.libredi_pitr_copy.prom.XXXXXX")
  cat >"$temporary" <<METRICS
# HELP libredi_pitr_copy_last_success_timestamp_seconds When scripts/pitr-copy.sh last ended, with all that was new listed and, with a bucket, copied.
# TYPE libredi_pitr_copy_last_success_timestamp_seconds gauge
libredi_pitr_copy_last_success_timestamp_seconds{bucket="$([ -n "$bucket" ] && echo yes || echo no)"} $(date +%s)
METRICS
  chmod 0644 "$temporary"
  mv "$temporary" "$metrics/libredi_pitr_copy.prom"
fi
