#!/bin/sh
# Keeps the repository of point-in-time recovery (docs/point-in-time-recovery.md) provable and off
# the machine. From cron, every minute:
#
#   scripts/pitr-copy.sh (--sign-key <file> | --unsigned) [--archive <archive folder>]
#                        [--bucket <file>] [--metrics <folder>]
#
# and, on the machine that recovers, to bring a repository back from the bucket:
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
#    list in the bucket names files that are there. Nothing of the bucket is replaced or removed: its
#    lifecycle rule does that, and the credentials need only to list, read and write.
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

usage() {
  echo "Usage: scripts/pitr-copy.sh (--sign-key <file> | --unsigned) [--archive <archive folder>] [--bucket <file>] [--metrics <folder>]" >&2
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
# rclone as the caller, seeing the repository only: $1 is the folder, then its arguments. The network
# is Docker's default; scripts/test-pitr.sh gives its own, where its bucket is.
rclone() {
  folder=$1
  shift
  docker run --rm --interactive --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" ${LIBREDI_PITR_BUCKET_NETWORK:+--network "$LIBREDI_PITR_BUCKET_NETWORK"} \
    --env RCLONE_CONFIG=/tmp/rclone.conf --env-file "$bucket" --volume "$folder:/repository" \
    "$rclone_image" --quiet --contimeout 10s --timeout 60s --retries 3 --s3-no-check-bucket "$@"
}

if [ -n "$fetch" ]; then
  [ -n "$bucket" ] || usage
  [ -d "$fetch" ] && [ -z "$(ls -A "$fetch")" ] || fail "$fetch is not an empty folder"
  fetch=$(absolute "$fetch")
  umask 027
  rclone "$fetch" copy --immutable "PITR:$target" /repository || fail "the repository did not come back whole: empty $fetch and run again"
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
flock -n 9 || exit 0
work=$(mktemp -d)
cleanup() {
  status=$?
  rm -rf "$work"
  rm -f "$repository"/files/.*.tmp "$repository"/lists/.*.tmp
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 1. What PostgreSQL wrote, before the files of the archive are listed: a file is archived before the
# row that names it, so the files found next hold all those this log names.
(cd "$repository" && find . -mindepth 3 -type f -path './[0-9]*/*' ! -name '.*' ! -path '*/.*/*' | sed 's|^\./||') >"$work/now"

if [ -n "$archive" ]; then
  # By the time of its inode (ctime), which a file gets when it takes its name in the archive: that of
  # its bytes is older, and a file still being written at the last run would be missed. The mark is
  # two seconds early; a file taken twice is the same file.
  touch -d '2 seconds ago' "$repository/lists/.archived.next"
  if [ -f "$repository/lists/.archived" ]; then
    (cd "$archive" && find objects -type f -cnewer "$repository/lists/.archived") >"$work/files"
  else
    (cd "$archive" && find objects -type f -ctime -2) >"$work/files"
  fi
  # Names of the archive only (<2 hex>/<2 hex>/<64 hex>), nothing else of the folder.
  grep -E '^objects/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$' "$work/files" >"$work/objects" || true
  if [ -s "$work/objects" ]; then
    [ -f "$recipients" ] && [ -r "$recipients" ] || fail "cannot read the recipients file $recipients (LIBREDI_PITR_RECIPIENTS)"
    recipients=$(absolute "$recipients")
    image=$(compose config --images postgres)
    bundle="$(date -u +%Y%m%dT%H%M%SZ).tar.zst.age"
    # A file that the retention removes meanwhile is left out, without failing the others.
    {
      tar -C "$archive" --ignore-failed-read -cf - -T "$work/objects" 2>"$work/tar" ||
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
(cd "$repository" && find files -type f ! -name '.*') >>"$work/now"

# 2. The list of what no list names yet, signed. Its time is taken now, after every file it names:
# scripts/pitr-base.sh removes the lists older than the oldest base backup.
sort "$work/now" >"$work/sorted"
find "$repository/lists" -type f -name '[0-9]*Z.sums' -exec cat {} + | sed -E 's/^[0-9a-f]{64}  //' | sort >"$work/listed"
comm -23 "$work/sorted" "$work/listed" >"$work/new"
if [ -s "$work/new" ]; then
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  while [ -e "$repository/lists/$stamp.sums" ]; do
    sleep 1
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
  done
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

# 3. To the bucket: for each list not copied yet, its files and its signature, then itself.
if [ -n "$bucket" ]; then
  find "$repository/lists" -type f -name '[0-9]*Z.sums' | sort >"$work/lists"
  while read -r list; do
    name=$(basename "$list")
    [ ! -e "$list.copied" ] || continue
    (cd "$repository" && { sed -E 's/^[0-9a-f]{64}  //' "$list"; echo "lists/$name.sig"; } | while read -r file; do
      if [ -e "$file" ]; then echo "$file"; fi
    done) >"$work/batch"
    { rclone "$repository" copy --files-from-raw - --immutable --no-traverse /repository "PITR:$target" \
      <"$work/batch" &&
      rclone "$repository" copyto --immutable "/repository/lists/$name" "PITR:$target/lists/$name" </dev/null; } \
      2>"$work/rclone" ||
      fail "the copy to the bucket failed, and will go on from there: $(tail -n 2 "$work/rclone" | tr '\n' ' ')"
    touch "$list.copied"
  done <"$work/lists"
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
