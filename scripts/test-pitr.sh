#!/bin/sh
# Tests point-in-time recovery (compose.pitr.yaml, scripts/pitr-*.sh) against a real PostgreSQL: an
# installation of its own, of which only the database runs, its repository on another file system,
# and an S3-compatible server for the bucket (versitygw, as scripts/test-archive-s3.sh). Rows are
# written, the database is damaged, destroyed or cut from its repository, and every recovery must
# bring back exactly the rows of its time. All of it is removed at the end.
#
#   scripts/test-pitr.sh            PITR_TEST_KEEP=1 keeps the installation to look at
#
# Needs Docker Compose, ssh-keygen and a /dev/shm of 200 MB.
set -eu

cd "$(dirname "$0")/.."
project="libredi-pitr-test-$$"
work=$(mktemp -d)
dir="$work/$project"
# In memory: another file system than the volume of the database, as the guide asks for. What the
# container of PostgreSQL writes there counts in its 1 GB: enough for this test, not for a large one.
shm=$(mktemp -d "/dev/shm/$project.XXXXXX")
repository="$shm/pitr"
s3="$project-s3"
network="$project-s3"
s3_image="versity/versitygw:v1.10.0@sha256:89cad13cc981986ee284cbafea4613f9533ce6fd5f37a2c96c4c4fb8adb3a316"

in_dir() { (cd "$dir" && "$@"); }
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- the last lines of PostgreSQL's log:" >&2
    in_dir docker compose logs --no-color --tail 25 postgres >&2 2>/dev/null || true
  fi
  if [ -n "${PITR_TEST_KEEP:-}" ]; then
    echo "Kept: $dir and $shm"
    exit "$status"
  fi
  in_dir docker compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
  docker rm --force --volumes "$s3" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker image rm libredi-postgres:rehearse >/dev/null 2>&1 || true
  chmod -R u+rwX "$shm" 2>/dev/null || true
  # The files that PostgreSQL wrote belong to the user of its image.
  docker run --rm --network none --user 0:0 --volume "$shm:/shm" --entrypoint sh "${image:-libredi-postgres:db-test}" \
    -c 'rm -rf /shm/*' >/dev/null 2>&1 || true
  rm -rf "$shm" "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

ok() { echo "ok: $*"; }
die() {
  echo "FAILED: $*" >&2
  exit 1
}
sql() {
  in_dir docker compose exec -T postgres psql --username=libredi --dbname=libredi --quiet \
    --tuples-only --no-align --set ON_ERROR_STOP=1 --command "$1" </dev/null
}
# What a command says when it must fail: `refused <text it must say> <command...>`.
refused() {
  text=$1
  shift
  if in_dir "$@" >"$work/out" 2>&1; then
    cat "$work/out" >&2
    die "this should have been refused ($text): $*"
  fi
  grep -qF -e "$text" "$work/out" || { cat "$work/out" >&2; die "not refused for this reason: $text"; }
}
must() {
  in_dir "$@" >"$work/out" 2>&1 || { cat "$work/out" >&2; die "$*"; }
}
up() { must docker compose up --detach --wait --no-deps postgres; }
# Waits until a command succeeds, for 60 s at most.
wait_for() {
  what=$1
  shift
  tries=0
  until "$@" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 120 ] || die "waited for $what"
    sleep 0.5
  done
}
write() { sql "INSERT INTO probe (id) SELECT generate_series($1, $2)"; }
# The rows, as `count min max`: exact, whatever came back.
rows() { sql "SELECT count(*) || ' ' || coalesce(min(id), 0) || ' ' || coalesce(max(id), 0) FROM probe"; }
expect_rows() {
  found=$(rows)
  [ "$found" = "$1" ] || die "$2: the rows are '$found', not '$1'"
  ok "$2: exactly the rows $1"
}
counter() { sql "SELECT c.next_value FROM api.reference_counters c JOIN api.partners p ON p.id = c.partner_id WHERE c.kind = 'interchange' AND p.name = 'Sample Retail'"; }
clock() { sql "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')"; }
archived() { [ "$(sql "SELECT coalesce(last_archived_wal, '') >= '$1' FROM pg_stat_archiver")" = t ]; }
# Closes the file of the log that is open, and waits until it is in the repository. Something is
# written first, as the scripts do: with nothing since the last time, PostgreSQL closes no file, and
# names the one that is still open.
close_log() {
  sql "SELECT pg_current_xact_id()" >/dev/null
  closed=$(sql "SELECT pg_walfile_name(pg_switch_wal())")
  wait_for "$closed in the repository" test -e "$repository/$(system)/wal/$closed.zst.age"
}
system() { sql "SELECT system_identifier FROM pg_control_system()"; }
waiting() { sql "SELECT count(*) FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready'"; }
none_waits() { [ "$(waiting)" -eq 0 ]; }

# --- An installation, of which only the database runs ----------------------------------------------
mkdir -p "$dir" "$repository" "$work/keys"
cp -R compose.yaml compose.pitr.yaml .env.example scripts infra "$dir/"
mkdir -p "$dir/services/connectors"
cp services/connectors/connectors.compose.json "$dir/services/connectors/"
chmod 2770 "$repository"
must sh scripts/init-env.sh
ssh-keygen -q -t ed25519 -N '' -C test -f "$work/keys/sign"
ssh-keygen -q -t ed25519 -N '' -C other -f "$work/keys/other"
cat >>"$dir/.env" <<ENV
COMPOSE_PROJECT_NAME=$project
COMPOSE_FILE=compose.yaml:compose.pitr.yaml
LIBREDI_PITR_PATH=$repository
LIBREDI_PITR_RECIPIENTS=$work/keys/recipients.txt
LIBREDI_PITR_ARCHIVE_TIMEOUT=3
ENV
touch "$work/keys/recipients.txt"
must docker compose build --quiet postgres
image=$(in_dir docker compose config --images postgres)
for key in identity wrong; do
  docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$work/keys:/keys" \
    --entrypoint age-keygen "$image" -o "/keys/$key.txt" 2>/dev/null
done
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$work/keys:/keys:ro" \
  --entrypoint age-keygen "$image" -y /keys/identity.txt >"$work/keys/recipients.txt"
up
# The schema of Libredi, for the counters of references.
for migration in packages/db/migrations/*.sql; do
  { echo "BEGIN;"; cat "$migration"; echo "COMMIT;"; } | in_dir docker compose exec -T postgres psql \
    --username=libredi --dbname=libredi --quiet --set ON_ERROR_STOP=1 >/dev/null 2>"$work/out" ||
    { cat "$work/out" >&2; die "the migration $migration"; }
done
sql "CREATE TABLE probe (id bigint PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(), text text NOT NULL DEFAULT 'a-marker-that-must-not-be-readable')"
sql "INSERT INTO api.environments (key, name, is_production) VALUES ('sample', 'Sample', false) ON CONFLICT DO NOTHING"
sql "INSERT INTO api.partners (environment_id, name) SELECT id, 'Sample Retail' FROM api.environments WHERE key = 'sample'"
sql "INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width) SELECT environment_id, id, 'interchange', 901, 'IC', 6 FROM api.partners"
# A partner that will be sent interchanges, and has no counter yet.
sql "INSERT INTO api.partners (environment_id, name) SELECT id, 'Sample Without Counter' FROM api.environments WHERE key = 'sample'"
sql "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) SELECT environment_id, id, 'Invoices', 'outbound', 'INVOIC', 'D.96A' FROM api.partners WHERE name = 'Sample Without Counter'"
[ "$(sql "SELECT count(*) FROM api.reference_counters")" = 1 ] || die "the counter of the test"
# And one whose counter has two digits.
narrow=$(sql "INSERT INTO api.partners (environment_id, name) SELECT id, 'Sample Narrow' FROM api.environments WHERE key = 'sample' RETURNING id")
mkdir -p "$dir/data/archive/objects"

signer="--signer $work/keys/sign.pub"
identity="--identity $work/keys/identity.txt"
sign="--sign-key $work/keys/sign"

# --- Before the first base backup --------------------------------------------------------------------
refused "there is no base backup" scripts/pitr-check.sh
ok "without a base backup, the check says that nothing can be recovered"

must scripts/pitr-base.sh --sign-key "$work/keys/sign"
first_system=$(system)
must scripts/pitr-check.sh --metrics "$work"
grep -q '^libredi_pitr_gap 0$' "$work/libredi_pitr.prom" || die "the metrics of the check"
ok "with one, the check is quiet"
[ "$(find "$repository/$first_system/base" -name base.tar.zst.age | wc -l)" = 1 ] || die "one base backup"

# --- Keys replaced, and a start without the disk of the repository ---------------------------------------------
cp "$work/keys/recipients.txt" "$work/keys/recipients.new"
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$work/keys:/keys:ro" \
  --entrypoint age-keygen "$image" -y /keys/wrong.txt >>"$work/keys/recipients.new"
cp "$work/keys/recipients.txt" "$work/keys/recipients.old"
mv "$work/keys/recipients.new" "$work/keys/recipients.txt"
refused "still encrypted to the keys of before" scripts/pitr-check.sh --metrics "$work"
grep -q '^libredi_pitr_recipients_current 0$' "$work/libredi_pitr.prom" || die "the metrics do not tell the keys replaced"
mv "$work/keys/recipients.old" "$work/keys/recipients.txt"
again() { must docker compose up --detach --wait --force-recreate --no-deps postgres; }
again
must scripts/pitr-check.sh
ok "a recipients file that was replaced under a container that has the old one is said"
must docker compose stop postgres
mv "$repository" "$shm/away"
again
sql "CREATE TABLE started (id int); DROP TABLE started"
refused "nowhere that can be seen" scripts/pitr-check.sh
must docker compose stop postgres
docker run --rm --network none --user 0:0 --volume "$shm:/shm" --entrypoint rmdir "$image" /shm/pitr
mv "$shm/away" "$repository"
again
wait_for "the log that waited" none_waits
must scripts/pitr-check.sh
ok "PostgreSQL starts without the disk of the repository, says so, and archives what waited once it is back"

# --- A mistake, and back to the second before it -----------------------------------------------------
write 1 100
sql "UPDATE api.reference_counters SET next_value = 950"
sleep 1
before_mistake=$(clock)
sleep 1
write 101 200
sql "UPDATE api.reference_counters SET next_value = 977"
# A partner made since, which was sent interchanges: the recovery forgets it, and must say so.
sql "INSERT INTO api.partners (environment_id, name) SELECT id, 'Sample Later' FROM api.environments WHERE key = 'sample'"
sql "INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width) SELECT environment_id, id, 'interchange', 42, 'SL', 4 FROM api.partners WHERE name = 'Sample Later'"
sql "DELETE FROM probe WHERE id <= 50"
sleep 1
after_mistake=$(clock)
sleep 1
sql "ALTER TABLE api.reference_counters RENAME TO counters_aside"
sleep 1
without_counters=$(clock)
sleep 1
sql "ALTER TABLE api.counters_aside RENAME TO reference_counters"
# A base backup in the history that the recovery will leave.
must scripts/pitr-base.sh --sign-key "$work/keys/sign"
abandoned=$(find "$repository/$first_system/base" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)
close_log
if grep -rqa "a-marker-that-must-not-be-readable" "$repository"; then die "the repository holds rows in the clear"; fi
ok "nothing in the repository can be read without the private key"

# shellcheck disable=SC2086 # options without spaces
{
  refused "a time with its zone" scripts/pitr-restore.sh --to "2030-01-01 10:00:00" $signer $identity --no-advance
  refused "is in the future" scripts/pitr-restore.sh --to "2130-01-01T10:00:00Z" $signer $identity --no-advance
  refused "a recovery can go back to" scripts/pitr-restore.sh --to "2026-01-01T10:00:00Z" $signer $identity --no-advance
  refused "would be given again" scripts/pitr-restore.sh --latest $signer $identity
  refused "would be given again" scripts/pitr-restore.sh --to "$before_mistake" --forget $signer $identity
  refused "are in no list signed" scripts/pitr-restore.sh --to "$before_mistake" $signer $identity --no-advance
  refused "holds no base backup of the database" scripts/pitr-restore.sh --to "$before_mistake" --signer "$work/keys/other.pub" $identity --no-advance
  refused "goes with --forget" scripts/pitr-restore.sh --to "$before_mistake" $signer $sign $identity --keep-numbering
  refused "nothing was changed" scripts/pitr-restore.sh --to "$before_mistake" $signer $sign $identity
  expect_rows "150 51 200" "a recovery that was refused, or not confirmed, changes nothing"
  refused "the wrong private key" scripts/pitr-restore.sh --to "$before_mistake" $signer $sign --identity "$work/keys/wrong.txt" --no-advance --yes
  up
  expect_rows "150 51 200" "a recovery that fails leaves the database as it was"
  refused "has no table api.reference_counters" scripts/pitr-restore.sh --to "$without_counters" $signer $sign $identity --yes
  up
  refused "the counters could not be moved" scripts/pitr-restore.sh --to "$without_counters" $signer $sign $identity --forget --advance-numbering 5 --yes
  up
  expect_rows "150 51 200" "a recovery that fails at its last step leaves the database as it was"
  [ ! -e "$repository/$first_system/timelines/00000002.history" ] || die "a recovery that failed left a history behind, which the next one would follow"
  ok "and leaves no history behind, which the next recovery would follow"
  must scripts/pitr-restore.sh --to "$before_mistake" $signer $sign $identity --yes
}
cp "$work/out" "$work/said"
expect_rows "100 1 100" "recovered to the second before the mistake"
grep -q "(Sample Later) is not kept.*start it at SL0042" "$work/said" || { cat "$work/said" >&2; die "the counter that is lost is not said"; }
ok "the counter of a partner made since is said, with the reference to start again from"
[ "$(counter)" = 977 ] || die "the counter is at $(counter), not at 977, where partners know it"
ok "the numbering goes on from what was sent (977), not from the time recovered (950)"
[ "$(sql "SELECT timeline_id FROM pg_control_checkpoint()")" = 2 ] || die "a new timeline"
# shellcheck disable=SC2016 # expanded in the container
in_dir docker compose exec -T postgres sh -c 'ls -d "$PGDATA".before-pitr-*' </dev/null >/dev/null ||
  die "the database of before is kept"
ok "the database of before the recovery is kept beside it"
wait_for "the history of the new timeline" test -e "$repository/$first_system/wal/00000002.history.zst.age"

# What was written since the recovery, and what was there before it: each time in its own history.
write 301 310
close_log
later=$(clock)
sleep 1
sql "SELECT pg_current_xact_id()" >/dev/null
close_log
# shellcheck disable=SC2086
refused "left the history of that time" scripts/pitr-restore.sh --to "$after_mistake" $signer $sign $identity --yes
up
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --to "$after_mistake" $signer $sign $identity --forget --keep-numbering --yes
expect_rows "150 51 200" "recovered to a time of the history that was left: what people saw then"
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --to "$later" $signer $sign $identity --forget --keep-numbering --yes
expect_rows "110 1 310" "recovered to a time after the first recovery, from a base backup of before it"

# The clean-up, with base backups of several histories: none that is kept may lose its log.
must scripts/pitr-base.sh --sign-key "$work/keys/sign" --keep 2
[ -d "$abandoned" ] || die "the base backup of the history that was left went before its time"
must scripts/pitr-base.sh --prune --keep 2
[ "$(find "$repository/$first_system/base" -mindepth 1 -maxdepth 1 -type d | wc -l)" = 3 ] || die "--prune removed what --keep 2 had left, or took one more"
write 311 320
sleep 1
between=$(clock)
sleep 1
write 321 330
close_log
must scripts/pitr-base.sh --sign-key "$work/keys/sign" --keep 2
[ ! -d "$abandoned" ] || die "the base backup of the history that was left is still there"
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --to "$between" $signer $sign $identity --yes
expect_rows "120 1 320" "after the clean-up, recovered from the oldest base backup that is left"

# A server that hangs, which neither answers nor stops: it must be gone before its folder is changed.
write 331 340
close_log
must docker compose kill --signal STOP postgres
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --latest $signer $sign $identity --no-advance --yes
expect_rows "130 1 340" "recovered while the database in use hung"
[ "$(in_dir docker compose ps --quiet postgres | wc -l)" = 1 ] || die "one server, and one only"

# --- The volume lost: everything but the last seconds -------------------------------------------------
sql "INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, width) SELECT environment_id, id, 'interchange', 90, 2 FROM api.partners WHERE id = $narrow"
close_log
: >"$work/committed"
(
  n=1000
  while [ ! -e "$work/stop" ]; do
    n=$((n + 1))
    sql "INSERT INTO probe (id) VALUES ($n) RETURNING id || ' ' || extract(epoch FROM at)" >>"$work/committed" 2>/dev/null || break
  done
) &
writer=$!
# As from cron, but every 3 s: just after a start, PostgreSQL does not close its log by itself.
for _ in 1 2 3 4; do
  sleep 3
  in_dir scripts/pitr-check.sh >/dev/null 2>&1 || true
done
sleep 2
in_dir docker compose kill --signal KILL postgres >/dev/null 2>&1
lost_at=$(date +%s.%N)
touch "$work/stop"
wait "$writer" || true
must docker compose down --volumes
up
[ "$(system)" != "$first_system" ] || die "a new database has an identifier of its own"
# shellcheck disable=SC2086
refused "is not the one that is recovered" scripts/pitr-restore.sh --latest $signer $sign $identity --keep-numbering --yes
ok "the counters of another database are not taken for those of the one that is recovered"
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --latest $signer $sign $identity --advance-numbering 50 --yes
grep -q "these counters are past their width.*interchange of the partner $narrow" "$work/out" || { cat "$work/out" >&2; die "a counter past its width is not said"; }
ok "a counter that the advance puts past its width is said"
found=$(sql "SELECT max(id) FROM probe")
last=$(grep -E '^[0-9]+ [0-9.]+$' "$work/committed" | tail -n 1 | cut -d' ' -f1)
[ "$(sql "SELECT count(*) FROM probe WHERE id > 1000")" = $((found - 1000)) ] || {
  cat "$work/out" "$work/committed" >&2
  die "rows are missing before the last one recovered ($found)"
}
window=$(awk -v id="$found" -v lost="$lost_at" '$1 == id { printf "%.1f", lost - $2 }' "$work/committed")
[ -n "$window" ] || die "the last row recovered, $found, is not one that was written"
[ "$(awk -v w="$window" 'BEGIN { print (w < 10) }')" = 1 ] || die "the recovery ends $window s before the loss: more than the 3 s between two checks and the time to archive"
ok "the volume destroyed while it was written to: rows up to $found of $last came back, all of them; the recovery ends $window s before the loss (a check every 3 s)"
[ "$(counter)" = 1027 ] || die "the counter is at $(counter), not 977 + 50"
[ "$(sql "SELECT next_value FROM api.reference_counters c JOIN api.partners p ON p.id = c.partner_id WHERE p.name = 'Sample Without Counter'")" = 51 ] ||
  die "a partner that had no counter yet starts again at 1"
ok "the numbering moved 50 past the end of the log"

# --- The bucket -------------------------------------------------------------------------------------------
docker network create "$network" >/dev/null
docker run --detach --name "$s3" --network "$network" --env ROOT_ACCESS_KEY=libredi \
  --env ROOT_SECRET_KEY=libredi-secret --tmpfs /data "$s3_image" posix /data >/dev/null
(
  umask 077
  cat >"$work/bucket.env" <<ENV
LIBREDI_PITR_BUCKET=pitr/installation
RCLONE_CONFIG_PITR_TYPE=s3
RCLONE_CONFIG_PITR_PROVIDER=Other
RCLONE_CONFIG_PITR_ENDPOINT=http://$s3:7070
RCLONE_CONFIG_PITR_REGION=us-east-1
RCLONE_CONFIG_PITR_ACCESS_KEY_ID=libredi
RCLONE_CONFIG_PITR_SECRET_ACCESS_KEY=libredi-secret
ENV
)
export LIBREDI_PITR_BUCKET_NETWORK="$network"
# A file the gateway archives, and the same copied after it.
object() {
  hash=$(printf '%s' "$1" | sha256sum | cut -d' ' -f1)
  folder="$dir/data/archive/objects/$(echo "$hash" | cut -c1-2)/$(echo "$hash" | cut -c3-4)"
  mkdir -p "$folder"
  printf '%s' "$1" >"$folder/$hash"
}
object "a fictitious order"
# shellcheck disable=SC2086
refused "the copy to the bucket failed" scripts/pitr-copy.sh $sign --archive ./data/archive --bucket "$work/bucket.env"
ok "a bucket that refuses the copy is said"
docker exec "$s3" mkdir /data/pitr
# The run every minute opens the folders that changed, and no other, however large the archive is: one
# that cannot be opened, and did not change since, is not in its way.
closed=$(dirname "$(find "$dir/data/archive/objects" -type f)")
chmod 000 "$closed"
sleep 1
touch "$repository/lists/.archived"
sleep 1
object "another fictitious order"
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign --archive ./data/archive --bucket "$work/bucket.env"
chmod 750 "$closed"
ok "the run every minute opens only the folders of the archive that changed"
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign --archive ./data/archive --bucket "$work/bucket.env"
chmod 644 "$work/bucket.env"
refused "others can read it" scripts/pitr-copy.sh --fetch "$work" --bucket "$work/bucket.env"
chmod 600 "$work/bucket.env"

# A rule of the bucket removed what is old: the histories, which every later recovery reads, are
# written again every day.
bucket() { docker exec "$s3" sh -c "cd /data/pitr/installation && $1"; }
bucket "ls $first_system/timelines/00000002.history $first_system/wal/00000002.history.zst.age >/dev/null" || die "the histories are not in the bucket"
bucket "rm -f $first_system/timelines/* $first_system/wal/*.history.*"
touch -d '2 days ago' "$repository/lists/.histories"
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign --bucket "$work/bucket.env"
bucket "ls $first_system/timelines/00000002.history $first_system/wal/00000002.history.zst.age $first_system/wal/00000002.history.sha256 >/dev/null" ||
  die "the histories that the bucket had removed are not written again"
ok "the histories of the database outlive the rule of a bucket that removes what is old"
# A large copy that is not over: the new files are listed and signed all the same.
close_log
lists=$(find "$repository/lists" -name '*.sums' | wc -l)
# shellcheck disable=SC2086,SC2016 # options without spaces; expanded by the inner shell
in_dir flock "$repository/lists/.copying" sh -c 'scripts/pitr-copy.sh "$@"' copy $sign --bucket "$work/bucket.env" >"$work/out" 2>&1 || die "a run behind a copy failed"
[ "$(find "$repository/lists" -name '*.sums' | wc -l)" = $((lists + 1)) ] || die "nothing is signed while a copy runs"
[ "$(find "$repository/lists" -name '*.copied' | wc -l)" = "$lists" ] || die "two copies ran at once"
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign --bucket "$work/bucket.env"
ok "the log is signed every minute, however long a copy takes"

# A lost machine: nothing but the bucket and the keys.
mkdir "$shm/fetched"
chmod 2770 "$shm/fetched"
must scripts/pitr-copy.sh --fetch "$shm/fetched" --bucket "$work/bucket.env"
expected=$(sql "SELECT count(*) || ' ' || min(id) || ' ' || max(id) FROM probe")
# Rehearsed from what came back: nothing of the stack is touched, nor needed.
rehearse() { (cd "$dir" && LIBREDI_PITR_PATH="$shm/fetched" scripts/pitr-restore.sh --rehearse "$@"); }
# shellcheck disable=SC2086
rehearse $signer $identity --metrics "$work" >"$work/out" 2>&1 || { cat "$work/out" >&2; die "the rehearsal"; }
grep -q "^Rehearsed: the database $first_system, .* and it holds 0 messages" "$work/out" || { cat "$work/out" >&2; die "what the rehearsal says"; }
grep -q '^libredi_pitr_rehearsal_last_success_timestamp_seconds [0-9]' "$work/libredi_pitr_rehearsal.prom" || die "the metrics of the rehearsal"
expect_rows "$expected" "a rehearsal leaves the database in use alone"
[ -z "$(docker ps --all --quiet --filter label=org.libredi.rehearse)" ] || die "the container of the rehearsal is still there"
# shellcheck disable=SC2086
if rehearse $signer --identity "$work/keys/wrong.txt" >"$work/out" 2>&1 || ! grep -q "THE REHEARSAL FAILED" "$work/out"; then
  cat "$work/out" >&2
  die "a rehearsal with the wrong private key"
fi
# shellcheck disable=SC2086
if rehearse $signer $identity --yes >"$work/out" 2>&1 || ! grep -q "changes nothing" "$work/out"; then die "a rehearsal that is asked to change something"; fi
# shellcheck disable=SC2086
if rehearse $signer $identity --to "$(clock)" --metrics "$work" >"$work/out" 2>&1; then die "a rehearsal to a past time that counts as one"; fi
# Two days later, with nothing new in the log: it stopped, or is not copied here any more.
mkdir "$work/later" "$work/figures"
real=$(command -v date)
printf '#!/bin/sh\n[ "$*" != "+%%s" ] || exec %s -d "2 days" +%%s\nexec %s "$@"\n' "$real" "$real" >"$work/later/date"
chmod +x "$work/later/date"
# shellcheck disable=SC2030,SC2031,SC2086 # for this command only
if (export PATH="$work/later:$PATH" && rehearse $signer $identity --metrics "$work/figures") >"$work/out" 2>&1 ||
  ! grep -q "THE REHEARSAL FAILED: the log ends 4[78] hours ago" "$work/out"; then
  cat "$work/out" >&2
  die "a rehearsal of a log that stopped two days ago"
fi
[ -z "$(ls "$work/figures")" ] || die "a rehearsal that failed writes the figure of one that did not"
# On the server itself, with a file that is not signed yet, however old.
close_log
unsigned=$(find "$repository/$first_system/wal" -name '????????????????????????.zst.age' | sort | tail -n 1)
in_dir docker compose exec -T postgres touch -d "$(date -u -d '2 hours ago' '+%Y-%m-%d %H:%M:%S')" \
  "/var/lib/libredi/pitr/$first_system/wal/${unsigned##*/}" </dev/null
# shellcheck disable=SC2086
(cd "$dir" && scripts/pitr-restore.sh --rehearse $signer $identity) >"$work/out" 2>&1 || { cat "$work/out" >&2; die "a rehearsal on the server"; }
ok "a recovery is rehearsed from the bucket alone, and on the server; it fails with the wrong key"
# Files that came a minute ago and that nobody signed: a recovery would refuse them.
mv "$shm/fetched/lists" "$shm/lists"
docker run --rm --network none --user 0:0 --volume "$shm/fetched:/fetched" --entrypoint find "$image" /fetched -type f -exec touch {} +
# shellcheck disable=SC2086
if rehearse $signer $identity >"$work/out" 2>&1 || ! grep -q "no file of the log is in a list signed" "$work/out"; then
  cat "$work/out" >&2
  die "a rehearsal of files that nobody signed"
fi
mv "$shm/lists" "$shm/fetched/lists"
# Elsewhere than on the server: a clone, with no installation and no image of it.
mkdir "$work/clone"
cp -r "$dir/scripts" "$dir/infra" "$dir/compose.yaml" "$work/clone/"
# shellcheck disable=SC2086
(cd "$work/clone" && LIBREDI_PITR_PATH="$shm/fetched" scripts/pitr-restore.sh --rehearse $signer $identity) >"$work/out" 2>&1 ||
  { cat "$work/out" >&2; die "a rehearsal from a clone"; }
grep -q "^Rehearsed: the database $first_system" "$work/out" || { cat "$work/out" >&2; die "what a rehearsal from a clone says"; }
docker image inspect libredi-postgres:rehearse >/dev/null 2>&1 || die "the clone did not build its image"
ok "a rehearsal refuses files that nobody signed, and needs neither an installation nor its image"
must docker compose down --volumes
rm -rf "$dir/data/archive/objects"
mkdir -p "$dir/data/archive/objects"
sed -i "s|^LIBREDI_PITR_PATH=.*|LIBREDI_PITR_PATH=$shm/fetched|" "$dir/.env"
up
chmod 0500 "$dir/data/archive/objects"
# shellcheck disable=SC2086
refused "the files of the archive are not all back" scripts/pitr-restore.sh --latest $signer $identity --advance-numbering 50 --archive ./data/archive --yes
chmod 0750 "$dir/data/archive/objects"
ok "files that cannot be put back in the archive fail the recovery, which says so"
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --only-archive --archive ./data/archive $signer $identity
grep -q "^2 files were put back" "$work/out" || { cat "$work/out" >&2; die "the files of the archive, put back alone"; }
ok "and are put back alone afterwards"
expect_rows "$expected" "recovered from the bucket, on a machine that has nothing else"
[ "$(find "$dir/data/archive/objects" -type f | wc -l)" = 2 ] || die "the two files of the archive"
ok "the files archived since the last backup came back with it"
repository="$shm/fetched"

# --- Someone else writes in the repository --------------------------------------------------------------------
# What the server signed for another purpose (the checksums of a nightly backup) is not a base backup.
good=$(find "$repository/$first_system/base" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)
forged="$repository/$first_system/base/20270101T000000Z"
mkdir "$forged"
cp "$good/base.tar.zst.age" "$forged/"
sed 's/^name=.*/name=20270101T000000Z/' "$good/base.txt" >"$forged/base.txt"
(cd "$forged" && sha256sum base.tar.zst.age base.txt >SHA256SUMS)
ssh-keygen -q -Y sign -f "$work/keys/sign" -n libredi-backup "$forged/SHA256SUMS" 2>/dev/null
# shellcheck disable=SC2086
refused "left aside, not signed by the signer's key or not whole: 20270101T000000Z" scripts/pitr-restore.sh --latest $signer $sign $identity --no-advance
rm -rf "$forged"
ok "a base backup that the server did not sign as one is left aside"
# The end of the log: nothing more is written, and the last file is taken away. Then one before it.
for _ in 1 2; do
  sql "SELECT pg_current_xact_id()" >/dev/null
  close_log
done
must docker compose stop postgres
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign
# Kept on the same file system: it stays a file of PostgreSQL.
for from_the_end in 1 2; do
  taken=$(find "$repository/$first_system/wal" -name '0000000?????????????????.zst.age' | sort | tail -n "$from_the_end" | head -n 1)
  mv "$taken" "$shm/taken"
  case "$from_the_end" in 1) reason="were signed and are not in the repository" ;; *) reason="the log has a hole: $(basename "$taken" .zst.age) is missing" ;; esac
  # shellcheck disable=SC2086
  refused "$reason" scripts/pitr-restore.sh --latest --system "$first_system" $signer $identity --no-advance
  mv "$shm/taken" "$taken"
done
up
ok "a file of the log that is taken away, its last one included, is missed: the recovery does not end early in silence"

# --- Files that were changed --------------------------------------------------------------------------------
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign
last_file=$(find "$repository/$first_system/wal" -name '0000000?????????????????.zst.age' | sort | tail -n 1)
name=$(basename "$last_file")
must docker compose exec -T postgres sh -c "cd /var/lib/libredi/pitr/$first_system/wal && cp $name /tmp/whole && printf 'changed' | dd of=$name bs=1 seek=500 conv=notrunc"
# shellcheck disable=SC2086
refused "were changed after they were signed" scripts/pitr-restore.sh --latest $signer $sign $identity --no-advance
rows_before=$(rows)
# shellcheck disable=SC2086
refused "the recovery failed" scripts/pitr-restore.sh --latest --unsigned $identity --no-advance --yes
up
[ "$(rows)" = "$rows_before" ] || die "a recovery that fails changed the rows"
ok "a damaged file stops a recovery, signed or not: it does not end early as if the log did"

# --- The repository gone, then back ---------------------------------------------------------------------------
must scripts/pitr-base.sh --sign-key "$work/keys/sign"
newest=$(find "$repository/$first_system/base" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)
must docker compose exec -T postgres sh -c "printf changed | dd of=/var/lib/libredi/pitr/$first_system/base/$(basename "$newest")/base.tar.zst.age bs=1 seek=5000 conv=notrunc"
# shellcheck disable=SC2086
refused "$(basename "$newest") is damaged: the one before it is tried" scripts/pitr-restore.sh --latest $signer $sign $identity --no-advance
ok "a base backup that is damaged is said, and the one before it is used"
rm -rf "$newest"
# The log of before has the file changed above: go on from after it.
must scripts/pitr-base.sh --sign-key "$work/keys/sign"
# The folder that came back from the bucket belongs to the user of the host.
broken() { chmod "$1" "$repository/$first_system/wal"; }
broken 0550
write 2001 2100
sql "SELECT pg_switch_wal()" >/dev/null
write 2101 2200
sql "SELECT pg_switch_wal()" >/dev/null
two_wait() { [ "$(waiting)" -ge 2 ]; }
wait_for "files that wait" two_wait
[ "$(sql "SELECT count(*) FROM probe WHERE id > 2000")" = 200 ] || die "orders are taken while the repository is gone"
# As after 10 minutes of it. Its files belong to two users: the host's, and that of PostgreSQL.
docker run --rm --network none --user 0:0 --volume "$repository/$first_system/wal:/wal" --entrypoint sh "$image" \
  -c 'find /wal -name "*.zst.age" -exec touch -d "@$(($(date +%s) - 600))" {} +'
refused "the archived log ends 6" scripts/pitr-check.sh
ok "the check says that the log is not archived"
ok "while the repository refuses files, the database goes on taking rows and keeps its log"
broken 2770
wait_for "the log that waited" none_waits
must scripts/pitr-check.sh
ok "once it is back, all that waited is archived, with no gap"

# Short of space: given up, and said.
echo "LIBREDI_PITR_MIN_FREE_PERCENT=99" >>"$dir/.env"
# After a few seconds, not five minutes.
printf 'services:\n  postgres:\n    environment:\n      LIBREDI_PITR_PATIENCE_SECONDS: "3"\n' >"$dir/compose.override.yaml"
sed -i 's/^COMPOSE_FILE=.*/COMPOSE_FILE=compose.yaml:compose.pitr.yaml:compose.override.yaml/' "$dir/.env"
up
broken 0500
write 2201 2300
sql "SELECT pg_switch_wal()" >/dev/null
gap() { in_dir docker compose exec -T postgres test -s /var/lib/postgresql/pitr-gap </dev/null; }
wait_for "the gap" gap
write 2301 2400
[ "$(sql "SELECT count(*) FROM probe WHERE id > 2000")" = 400 ] || die "orders are taken after the log was given up"
refused "a part of the log was given up" scripts/pitr-check.sh --metrics "$work"
grep -q '^libredi_pitr_gap 1$' "$work/libredi_pitr.prom" || die "the metrics do not tell the gap"
ok "short of space, the log is given up, the database goes on, and the check says so"
# A file of the log that goes missing later is a hole too, and the folder is back.
broken 2770
sed -i '/^LIBREDI_PITR_MIN_FREE_PERCENT=/d' "$dir/.env"
up
close_log
# shellcheck disable=SC2086
refused "the log has a hole" scripts/pitr-restore.sh --latest $signer $sign $identity --no-advance --yes
up
ok "a recovery to the end of a log that has a hole is refused, rather than cut short in silence"
must scripts/pitr-base.sh --sign-key "$work/keys/sign" --keep 1
must scripts/pitr-check.sh
ok "a new base backup ends the gap"

# --- What is removed -----------------------------------------------------------------------------------------------
oldest=$(find "$repository/$first_system/base" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*Z')
[ "$(echo "$oldest" | wc -l)" = 1 ] || die "--keep 1 keeps one base backup, not: $oldest"
from=$(sed -n 's/^start_wal=//p' "$oldest/base.txt" | cut -c9-)
find "$repository/$first_system/wal" -name '*.zst.age' ! -name '*.history.*' | while read -r file; do
  kept=$(basename "$file" | cut -c9-24)
  [ "$(printf '%s\n%s\n' "$from" "$kept" | sort | head -n 1)" = "$from" ] || echo "$file"
done >"$work/older"
[ ! -s "$work/older" ] || die "the log older than the oldest base backup is still there: $(head -n 3 "$work/older")"
stamp=$(basename "$oldest")
for folder in lists files; do
  find "$repository/$folder" -type f -name '[0-9]*Z.*' | sed 's|.*/||' | awk -v from="$stamp" 'substr($0, 1, 16) "" < from ""' | while read -r old; do
    grep -qs '\.history' "$repository/lists/${old%%.*}.sums" || echo "$folder/$old"
  done
done >"$work/older"
[ ! -s "$work/older" ] || die "lists or files older than the oldest base backup are still there: $(head -n 3 "$work/older")"
[ "$(find "$repository/$first_system/wal" -name '*.history.zst.age' | wc -l)" -ge 4 ] || die "the histories stay"
write 2401 2410
close_log
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --latest $signer $sign $identity --keep-numbering --yes
[ "$(sql "SELECT count(*) FROM probe WHERE id > 2000")" = 410 ] || die "the rows after the cleaning"
ok "with the older backups and their log removed, the newest recovers everything"

# --- What the gateway did after the time recovered ------------------------------------------------------------
# With the functions the services call. A message arrives, and its first job waits.
sql "
CREATE FUNCTION public.arrives(p_name text, p_partner text, p_direction text, p_text text) RETURNS void LANGUAGE plpgsql AS \$\$
DECLARE message uuid; hash bytea := sha256(convert_to(p_text, 'UTF8'));
BEGIN
  INSERT INTO api.archive_objects (sha256, size) VALUES (hash, length(p_text)) ON CONFLICT DO NOTHING;
  INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256, file_name)
    SELECT p.environment_id, p_direction, p.id, hash, p_name FROM api.partners p WHERE p.name = p_partner RETURNING id INTO message;
  PERFORM pgmq.send('messages', jsonb_build_object('type', 'message.parse', 'version', 1, 'messageId', message,
    'environment', 'test', 'enqueuedAt', now(), 'payload', jsonb_build_object('fileSha256', encode(hash, 'hex'))));
END \$\$;
-- Its jobs are done: it is written under the next reference of its partner, then delivered.
CREATE FUNCTION public.is_written(p_name text) RETURNS text LANGUAGE plpgsql AS \$\$
DECLARE m api.messages; reference text; file jsonb := jsonb_build_array(jsonb_build_object(
  'sha256', encode(sha256(convert_to('sent ' || p_name, 'UTF8')), 'hex'), 'size', 10, 'fileName', p_name || '.out'));
BEGIN
  SELECT * INTO m FROM api.messages WHERE file_name = p_name;
  PERFORM pgmq.archive('messages', q.msg_id) FROM pgmq.q_messages q WHERE q.message ->> 'messageId' = m.id::text;
  PERFORM api.apply_transition(m.id, 'received', 'parsed', 'worker'), api.apply_transition(m.id, 'parsed', 'validated', 'worker'),
    api.apply_transition(m.id, 'validated', 'mapped', 'worker');
  PERFORM api.worker_record_output(m.id, '{}', file);
  reference := api.allocate_reference(m.environment_id, m.partner_id, 'interchange');
  -- It asks for an acknowledgement, where Libredi knows of that.
  IF to_regclass('api.acknowledgements') IS NULL THEN
    PERFORM api.worker_record_sent(m.id, 'SELLER', '14', 'BUYER', '14', reference);
  ELSE
    EXECUTE 'SELECT api.worker_record_sent(\$1, ''SELLER'', ''14'', ''BUYER'', ''14'', \$2, true)' USING m.id, reference;
  END IF;
  RETURN reference;
END \$\$;
CREATE FUNCTION public.is_delivered(p_name text) RETURNS void LANGUAGE plpgsql AS \$\$
DECLARE message uuid;
BEGIN
  SELECT id INTO message FROM api.messages WHERE file_name = p_name;
  PERFORM api.worker_mark_delivered(message, encode(sha256(convert_to('sent ' || p_name, 'UTF8')), 'hex'), now());
  PERFORM api.apply_transition(message, 'mapped', 'delivered', 'worker');
END \$\$;
-- The sender of a message gets its CONTRL.
CREATE FUNCTION public.is_answered(p_name text) RETURNS void LANGUAGE plpgsql AS \$\$
DECLARE message uuid; hash text := encode(sha256(convert_to('answer to ' || p_name, 'UTF8')), 'hex');
BEGIN
  SELECT id INTO message FROM api.messages WHERE file_name = p_name;
  PERFORM api.worker_record_acknowledgements_sent(message, jsonb_build_array(jsonb_build_object('sha256', hash, 'size', 1,
    'fileName', p_name || '.contrl', 'position', 1, 'interchangeReference', 'THEIRS1', 'outcome', 'accepted', 'controlReference', 'OURS1')));
  PERFORM api.worker_acknowledgement_result(message, hash, true, now());
END \$\$;"
# The tables of a later version of Libredi than the first that could be recovered.
there() { [ "$(sql "SELECT to_regclass('$1') IS NOT NULL")" = t ]; }
receive() { sql "SELECT public.arrives('$1', '${2:-Sample Retail}', '${3:-outbound}', '${4:-file $1}')" >/dev/null; }
write_out() { sql "SELECT public.is_written('$1')"; }
deliver() { sql "SELECT public.is_delivered('$1')" >/dev/null; }
send() { write_out "$1" && deliver "$1"; }
# Everything Libredi knows of messages, with the ids: one line each.
known() {
  sql "SELECT m.file_name || '|' || m.id || '|' || m.state || '|' || encode(m.file_sha256, 'hex')
    || '|' || coalesce((SELECT string_agg(t.id || t.from_state || '>' || t.to_state || t.at, ',' ORDER BY t.id) FROM api.transitions t WHERE t.message_id = m.id), '-')
    || '|' || coalesce((SELECT string_agg(i.id || ':' || i.control_reference, ',' ORDER BY i.id) FROM api.interchanges i WHERE i.message_id = m.id), '-')
    || '|' || coalesce((SELECT string_agg(o.id || ':' || o.idempotency_key || ':' || f.file_name || f.delivered_at, ',' ORDER BY o.id) FROM api.outputs o JOIN api.output_files f ON f.output_id = o.id WHERE o.message_id = m.id), '-')
    || '|' || coalesce((SELECT string_agg(j.msg_id || ':' || (j.message ->> 'type'), ',' ORDER BY j.msg_id) FROM pgmq.q_messages j WHERE j.message ->> 'messageId' = m.id::text), 'no job')
    || '|' || coalesce((SELECT string_agg(d.id || encode(d.edifact_sha256, 'hex') || encode(d.canonical_sha256, 'hex'), ',' ORDER BY d.id) FROM api.documents d WHERE d.message_id = m.id), 'no document')
    FROM api.messages m WHERE m.file_name = ANY ('{$1}') ORDER BY m.file_name"
  if there api.messages_in_progress; then
    sql "SELECT 'in progress: ' || m.file_name FROM api.messages_in_progress p JOIN api.messages m ON m.id = p.message_id WHERE m.file_name = ANY ('{$1}') ORDER BY 1"
  fi
  if there api.acknowledgements; then
    sql "SELECT 'awaits an answer: ' || m.file_name || ' ' || i.acknowledgement_awaited_since FROM api.interchanges i JOIN api.messages m ON m.id = i.message_id WHERE i.acknowledgement_awaited_since IS NOT NULL AND m.file_name = ANY ('{$1}') ORDER BY 1"
    sql "SELECT 'answer to ' || m.file_name || ' ' || to_jsonb(a) FROM api.acknowledgements a JOIN api.messages m ON m.id = a.message_id WHERE m.file_name = ANY ('{$1}') ORDER BY 1"
  fi
}
# An entry as the api writes it (services/api/src/storage/audit.ts): <action> <type> <id> [<details> [<outcome>]].
audit() {
  sql "INSERT INTO api.audit_log (actor_kind, actor, action, entity_type, entity_id, details) VALUES ('token', 't1', '$1', '$2', '$3',
    jsonb_build_object('recordedBy', 'api', 'tokenName', 'sample-operator', 'role', 'admin', 'via', 'rest', 'outcome', '${5:-success}', 'details', '${4:-{\}}'::jsonb))"
}

receive sent-before
send sent-before >/dev/null
receive on-its-way
# Its file is read: its document is known, and not yet its canonical form.
documents() {
  sql "SELECT api.worker_record_documents(m.id, '$1', jsonb_build_array(jsonb_build_object('sha256', encode(sha256('$2'), 'hex'), 'size', 1, 'messageType', 'DESADV'))) FROM api.messages m WHERE file_name = 'on-its-way'" >/dev/null
}
documents edifact read
receive answered-since "Sample Retail" inbound
receive written-before
write_out written-before >/dev/null
receive deleted-and-sent-again "Sample Retail" inbound
receive deleted-after-its-step
# A file kept as evidence; and a token that ends tomorrow, as another took its place.
hold() { sql "SELECT api.set_legal_hold('sample', id, $2, 'user', 'sample-operator') FROM api.messages WHERE file_name = '$1'" >/dev/null; }
hold sent-before true
sql "INSERT INTO api.tokens (id, name, role, secret_hash, created_at, revoked_at) VALUES ('t4', 'sample-retiring', 'operator', repeat('4', 64), now(), now() + interval '1 day')"
# The database of the SFTP gateway, with three partners in it.
[ "$(sql "SELECT count(*) FROM pg_database WHERE datname = 'sftpgo'")" = 1 ] || sql "CREATE DATABASE sftpgo"
gateway() {
  in_dir docker compose exec -T postgres psql --username=libredi --dbname=sftpgo --quiet --set ON_ERROR_STOP=1 --command "$1" </dev/null
}
gateway "CREATE TABLE users (username text, status integer, public_keys text, last_login bigint, deleted_at bigint DEFAULT 0)"
gateway "INSERT INTO users VALUES ('sample-open', 1, 'k1', 0), ('sample-closed', 1, 'k2', 0), ('sample-removed', 1, 'k3', 0)"
gateway "CREATE TABLE admins (username text, password text, last_login bigint)"
gateway "INSERT INTO admins VALUES ('admin', 'p1', 0)"
gateway "CREATE TABLE api_keys (key_id text, name text, api_key text, last_use_at bigint)"
gateway "INSERT INTO api_keys VALUES ('key1', 'sweeper', 'a1', 0)"
sql "INSERT INTO api.tokens (id, name, role, secret_hash, created_at) VALUES ('t1', 'sample-old-token', 'admin', repeat('a', 64), now()), ('t0', 'sample-rotated', 'operator', repeat('0', 64), now())"
partners=$(sql "SELECT count(*) FROM api.partners")
sleep 1
moment=$(clock)
sleep 1
before_moment=$(known sent-before)
# Since: one message goes on, three arrive, of which one is sent; the partner Tomorrow is made.
documents canonical understood
went_on=$(send on-its-way)
receive arrived-since
receive arrived-and-sent
arrived_and_sent=$(send arrived-and-sent)
deliver written-before
if there api.acknowledgements; then sql "SELECT public.is_answered('answered-since')" >/dev/null; fi
sql "INSERT INTO api.partners (environment_id, name) SELECT id, 'Sample Tomorrow' FROM api.environments WHERE key = 'sample'"
tomorrow=$(sql "SELECT id FROM api.partners WHERE name = 'Sample Tomorrow'")
audit partner.create partner "$tomorrow"
receive from-tomorrow "Sample Tomorrow" inbound
sql "INSERT INTO api.tokens (id, name, role, secret_hash, created_at) VALUES ('t2', 'sample-new-token', 'admin', repeat('b', 64), now()), ('t3', 'sample-rotated', 'operator', repeat('c', 64), now())"
audit token.create token t2
# The ERP's token was rotated: the old one ends tomorrow, and the ERP uses the new one.
sql "UPDATE api.tokens SET revoked_at = now() + interval '1 day' WHERE id = 't0'"
audit token.rotate token t0 '{"name": "sample-rotated", "replacedBy": "t3"}'
# One that was made since, rotated since, and is gone with its heir.
audit token.rotate token t2 '{"name": "sample-new-token", "replacedBy": "t5"}'
# The bootstrap token of .env, used since and revoked at once.
sql "INSERT INTO api.tokens (id, name, role, secret_hash, created_at, revoked_at) VALUES ('t6', 'LIBREDI_ADMIN_TOKEN', 'admin', repeat('6', 64), now(), now())"
audit token.create token t6
audit flow.promote flow f9 '{"problems": 1}' refused
sql "UPDATE api.tokens SET revoked_at = now() WHERE id IN ('t1', 't4')"
# The connectors got a token of their own, which their file holds.
sql "INSERT INTO api.tokens (id, name, role, secret_hash, created_at) VALUES ('a1b2c3d4e5f60718', 'sample-connectors', 'operator', repeat('d', 64), now())"
audit token.create token a1b2c3d4e5f60718
printf 'libredi_%s_%s' a1b2c3d4e5f60718 a-fictitious-secret >"$dir/config/secrets/intake-token"
# What people did with messages and alerts, or only looked at.
hold sent-before false
audit message.bulk-replay messages m1
audit alert.acknowledge alert a1
audit mcp.call mcp search
# As scripts/dead-letters.sh has it written.
sql "SELECT api.record_letters('dead-letters.send', 'connectors_deliver', 2, 1, 2)" >/dev/null
gateway "UPDATE users SET status = 0 WHERE username = 'sample-closed'"
gateway "UPDATE users SET last_login = 1 WHERE username = 'sample-open'"
gateway "DELETE FROM users WHERE username = 'sample-removed'"
gateway "INSERT INTO users VALUES ('sample-made', 1, 'k4', 0)"
gateway "UPDATE admins SET password = 'p2', last_login = 1"
gateway "UPDATE api_keys SET last_use_at = 1"
# The password of the database was changed, here and in .env.
sql "ALTER ROLE libredi PASSWORD 'a-new-fictitious-password'"
sed -i 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=a-new-fictitious-password/' "$dir/.env"
# The mistakes: messages deleted, and a state written by hand. The file of one was sent again.
sql "DELETE FROM api.messages WHERE file_name = 'deleted-and-sent-again'"
receive sent-again "Sample Retail" inbound "file deleted-and-sent-again"
send deleted-after-its-step >/dev/null
sql "DELETE FROM api.messages WHERE file_name = 'deleted-after-its-step'"
sql "UPDATE api.messages SET state = 'failed', error = '{\"code\": \"BY_HAND\"}' WHERE file_name = 'sent-before'"
sql "SELECT pgmq.send('connectors_deliver', '{\"type\": \"transport.deliver\", \"payload\": {\"endpoint\": \"partner-in\", \"fileName\": \"under-way.edi\"}}')" >/dev/null
sql "SELECT * FROM pgmq.read('connectors_deliver', 30, 1)" >/dev/null
since=answered-since,arrived-and-sent,arrived-since,on-its-way,written-before
after_moment=$(known "$since")
# What the partner sent today, where it is counted.
day() { if there api.partner_days; then sql "SELECT to_jsonb(d) FROM api.partner_days d JOIN api.partners p ON p.id = d.partner_id WHERE p.name = 'Sample Retail'"; fi; }
today=$(day)
[ "$(echo "$after_moment" | grep -c 'no document$')" = 4 ] || die "the document of the test"
if there api.acknowledgements; then
  [ "$(echo "$after_moment" | grep -c '^awaits an answer: \|^answer to ')" = 4 ] || die "the acknowledgements of the test: $after_moment"
fi
if there api.messages_in_progress; then
  [ "$(echo "$after_moment" | grep -c '^in progress: ')" = 2 ] || die "the messages in progress of the test: $after_moment"
fi
next=$(counter)
close_log
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --to "$moment" $signer $sign $identity --yes
cp "$work/out" "$work/report"
[ "$(known "$since")" = "$after_moment" ] || { known "$since" >&2; die "what the gateway did since is not what it was"; }
[ "$(day)" = "$today" ] || die "a partner sent $(day) today, and not $today: its limits would begin again"
ok "the messages received or sent since ($went_on, $arrived_and_sent) are as they were, with their references, outputs and jobs: nothing is sent twice, nothing is lost"
[ "$(known sent-before)" = "$before_moment" ] || die "a state written by hand since is carried over"
ok "a message that was changed by hand is as it was before"
[ "$(counter)" = "$next" ] || die "the counter is at $(counter), not $next"
[ "$(sql "SELECT count(*) FROM api.partners")" = "$partners" ] || die "the partner made since is still there"
for line in "partner.create partner $tomorrow" "token.create token t2"; do
  grep -q "$line" "$work/report" || { cat "$work/report" >&2; die "the report does not list what was rolled back: $line"; }
done
[ "$(sql "SELECT state || coalesce(partner_id::text, ' without partner') FROM api.messages WHERE file_name = 'from-tomorrow'")" = "received without partner" ] || die "the message of a partner that is gone"
grep -q "its partner was made after the time recovered, and is gone" "$work/report" || die "the report does not name the message whose partner is gone"
[ "$(sql "INSERT INTO api.partners (environment_id, name) SELECT id, 'Sample Third' FROM api.environments WHERE key = 'sample' RETURNING id")" -gt "$tomorrow" ] || die "the id of the partner that is gone is given again"
ok "the configuration is what it was, and the report lists what was undone"
[ "$(sql "SELECT (revoked_at IS NOT NULL)::text FROM api.tokens WHERE id = 't1'")$(sql "SELECT count(*) FROM api.tokens WHERE id = 't2'")" = true0 ] || die "a token revoked since is valid again"
[ "$(sql "SELECT count(*) FROM api.tokens WHERE (id = 't0' AND revoked_at > now()) OR (id = 't3' AND revoked_at IS NULL)")" = 2 ] || die "a client whose token was rotated since is locked out"
[ "$(sql "SELECT count(*) FROM api.tokens WHERE id = 't4' AND revoked_at <= now()")" = 1 ] || die "a token revoked at once since works until the day planned before"
[ "$(sql "SELECT count(*) FROM api.tokens WHERE id = 'a1b2c3d4e5f60718'")" = 1 ] || die "the connectors hold a token that the api does not know"
[ "$(sql "SELECT count(*) FROM api.tokens WHERE id = 't6' AND revoked_at <= now()")" = 1 ] || die "the bootstrap token of .env, used and revoked since, would be taken for a new one"
! grep -q "message[.]bulk-replay\|alert[.]acknowledge\|mcp[.]call\|dead-letters[.]\|a1b2c3d4e5f60718\|a-fictitious-secret\|token t6\|flow[.]promote" "$work/report" || { cat "$work/report" >&2; die "the report says to do again what is kept"; }
grep -q "is under legal hold again" "$work/report" || { cat "$work/report" >&2; die "the report does not say that a hold is back"; }
[ "$(grep "of the SFTP gateway" "$work/report" | sed 's/^ *the //; s/ of the SFTP gateway was / /; s/ since.*//' | tr '\n' ',')" = "administrator admin changed,user sample-closed changed,user sample-made made,user sample-removed removed," ] ||
  { cat "$work/report" >&2; die "the report does not name the users of the SFTP gateway that were changed"; }
ok "the report names what was closed on the SFTP gateway and is open again, and nothing that is kept"
! grep -q "token.rotate token t0" "$work/report" || die "the report lists as undone a rotation that is kept"
grep -q "sample-operator: token.rotate token t2 (sample-new-token)" "$work/report" || { cat "$work/report" >&2; die "the report does not list a rotation that is undone"; }
ok "a token revoked since stays revoked, and one that replaced another is kept"
grep -q "the delivery of under-way.edi to partner-in was tried (1)" "$work/report" || die "the report does not name the delivery that was under way"
ok "a delivery that was under way is done again, and the report says so"
# From an address of its own (it has one on each network), where a password is asked for.
# shellcheck disable=SC2016 # expanded in the container
in_dir docker compose exec -T --env PGPASSWORD=a-new-fictitious-password postgres sh -c \
  'psql --host="$(hostname -i | cut -d " " -f 1)" --username=libredi --dbname=libredi --command="SELECT 1"' >/dev/null 2>"$work/out" </dev/null ||
  { cat "$work/out" >&2; die "the database has the password of before, and .env the one of now"; }
ok "the database has the password that .env gives the services"
[ "$(sql "SELECT count(*) FROM api.messages WHERE file_name IN ('deleted-and-sent-again', 'sent-again')")" = 1 ] || die "the file that was deleted and sent again is there twice"
grep -q "is not carried over: its file is that of message" "$work/report" || die "the report does not name the file that was sent again"
[ "$(sql "SELECT state || (error ->> 'code') || (SELECT count(*) FROM pgmq.q_messages j WHERE j.message ->> 'messageId' = m.id::text) FROM api.messages m WHERE file_name = 'deleted-after-its-step'")" = failedRECOVERED0 ] ||
  die "a message whose step may have been done is run again"
ok "messages that were deleted are back; those whose next step may have been done wait for a person"

# The same with the disk of the database lost: what came after is read from the log.
moment=$(clock)
sleep 1
went_on=$(send arrived-since)
# The tables of another version of the gateway.
gateway "ALTER TABLE api_keys RENAME TO api_keys_of_later"
receive arrived-last
object "UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+LOST0001+A-FICTITIOUS-PASSWORD:AA'a fictitious order that no message names'"
after_moment=$(known arrived-since,arrived-last)
next=$(counter)
close_log
# Stopped first: a file closed by itself after the signature would be one that nobody signed.
must docker compose stop postgres
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign
must docker compose down --volumes
up
# shellcheck disable=SC2086
refused "whose last minute may be missing" scripts/pitr-restore.sh --to "$moment" --system "$first_system" $signer $identity --yes
up
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --to "$moment" --system "$first_system" $signer $identity --advance-numbering 7 --yes
[ "$(known arrived-since,arrived-last)" = "$after_moment" ] || die "what the log says of the messages since is not what it was"
[ "$(counter)" = $((next + 7)) ] || die "the counter is at $(counter), not $next + 7"
grep -q "the users of the SFTP gateway are what they were, and could not be compared" "$work/out" || { cat "$work/out" >&2; die "the report says nothing of users that it could not compare"; }
ok "with the disk of the database lost, the same from the log, and the numbering 7 past its end"
# Nothing of the messages of this test was written to the archive: each of their files is missing there.
grep -q "Files that messages name and that the archive does not have ($(sql "SELECT count(*) FROM api.archive_objects"))" "$work/out" ||
  { cat "$work/out" >&2; die "the report does not count the files that the archive lacks"; }
ok "the files that messages name and that the archive lacks are counted"
grep -qF "UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+LOST0001" "$work/out" ||
  { cat "$work/out" >&2; die "the report does not name the file of the archive that no message names"; }
! grep -q "A-FICTITIOUS-PASSWORD\|a fictitious order that no message names" "$work/out" || die "the report quotes the content of a file"
ok "a file of the archive that no message names is in the report, by its interchange only"


# The same time again, and the disk lost again: what came after is in the history that the last recovery
# began, not at the end of the one of that time.
went_on=$(send arrived-last)
receive after-both
after_moment=$(known arrived-since,arrived-last,after-both)
next=$(counter)
close_log
# Stopped first: a file closed by itself after the signature would be one that nobody signed.
must docker compose stop postgres
# shellcheck disable=SC2086
must scripts/pitr-copy.sh $sign
must docker compose down --volumes
up
# Without the last file of that history, which nothing of the time recovered needs.
taken=$(find "$repository/$first_system/wal" -name '????????????????????????.zst.age' | sort | tail -n 1)
mv "$taken" "$shm/taken"
# shellcheck disable=SC2086
refused "were signed and are not in the repository" scripts/pitr-restore.sh --to "$moment" --system "$first_system" $signer $identity --no-advance --yes
mv "$shm/taken" "$taken"
ok "a file that is missing at the end of what came after is missed too"
# shellcheck disable=SC2086
must scripts/pitr-restore.sh --to "$moment" --system "$first_system" $signer $identity --no-advance --yes
[ "$(known arrived-since,arrived-last,after-both)" = "$after_moment" ] || { known arrived-since,arrived-last,after-both >&2; die "what was done after the last recovery is not carried over"; }
[ "$(counter)" = "$next" ] || die "the counter is at $(counter), not $next, after $went_on"
ok "what was done since an earlier recovery is carried over by the next one to the same time"

# A backup that is restored makes the tables again, and gives ids again that were given since.
moment=$(clock)
sleep 1
sql "CREATE TABLE api.again (LIKE api.alert_acknowledgements INCLUDING ALL)"
sql "DROP TABLE api.alert_acknowledgements"
sql "ALTER TABLE api.again RENAME TO alert_acknowledgements"
close_log
# shellcheck disable=SC2086
refused "were made again after that time" scripts/pitr-restore.sh --to "$moment" $signer $sign $identity --yes
ok "across a backup that was restored since, what came after is not guessed"

echo "OK: point-in-time recovery"
