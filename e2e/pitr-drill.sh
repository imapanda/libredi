#!/bin/sh
# The drill of point-in-time recovery (docs/point-in-time-recovery.md) on a whole installation, with
# real intervals: a mistake undone to the second while partners and the ERP go on, then the machine
# lost, and recovered from its bucket. Timed, and ending with exact counts.
#
#   e2e/pitr-drill.sh [--seconds <n>]     how long orders flow before the machine is lost (150)
#
# Like e2e/disaster-drill.sh, the two machines are two folders of this one, each installed by
# scripts/install.sh from this checkout. The old one gets two flows: orders from a partner's folder to
# the ERP's, and despatches from the ERP's folder to the partner's, numbered from IC000901; the
# overlay compose.pitr.yaml, with its repository on another file system (/dev/shm) and a bucket (an
# S3-compatible server); a base backup, and the nightly backup of every installation.
#
# 1. A mistake. Orders and a despatch go through; the flow of the orders is deleted, and one more
#    despatch goes through. Recovered to the second before the deletion: the flow is back, the despatch
#    sent since is known, no file reaches the partner or the ERP twice, and the next despatch has the
#    next number.
# 2. The machine lost. An order arrives every second, and the lines of cron run every minute, until
#    everything is killed and destroyed but the bucket, the last nightly backup and the kept settings.
#    On the new machine: install, restore the backup, fetch the repository, recover to the end of its
#    log. Every order up to a moment must be there, each with its file, none twice, and what is after
#    that moment is counted: what the objective of the guide allows, two minutes, and no more.
#
# Needs Docker Compose, Node, curl, ssh-keygen, and a /dev/shm of 300 MB; run it under the lock of heavy
# jobs if other stacks share the machine. DRILL_KEEP=1 keeps the new installation.
set -eu
cd "$(dirname "$0")/.."
repo=$(pwd)
seconds=150
while [ $# -gt 0 ]; do
  case "$1" in
    --seconds) seconds=${2:-}; shift 2 ;;
    *) echo "usage: e2e/pitr-drill.sh [--seconds <n>]" >&2; exit 2 ;;
  esac
done
case "$seconds" in
  '' | *[!0-9]*) echo "--seconds takes a number" >&2; exit 2 ;;
esac

work=$(mktemp -d)
project="libredi-pitr-drill-$$"
old="$work/old-machine/$project"
new="$work/new-machine/$project"
kept="$work/kept"
shm=$(mktemp -d "/dev/shm/$project.XXXXXX")
s3="$project-s3"
s3_image="versity/versitygw:v1.10.0@sha256:89cad13cc981986ee284cbafea4613f9533ce6fd5f37a2c96c4c4fb8adb3a316"
mkdir -p "$(dirname "$old")" "$(dirname "$new")" "$kept/keys" "$kept/config" "$shm/pitr" \
  "$work/partner/out" "$work/partner/in" "$work/erp/in" "$work/erp/out"
chmod 2770 "$shm/pitr"
free_port() {
  node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'
}
http_port=$(free_port)
LIBREDI_SFTP_PORT=$(free_port)
LIBREDI_PITR_BUCKET_NETWORK="$project-s3"
export LIBREDI_SFTP_PORT LIBREDI_PITR_BUCKET_NETWORK

in_dir() {
  dir=$1
  shift
  (cd "$dir" && "$@")
}
query() {
  in_dir "$1" docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --quiet --tuples-only --no-align --set ON_ERROR_STOP=1 --command "$2" </dev/null
}
traffic=""
cron=""
cleanup() {
  status=$?
  for process in $traffic $cron; do kill "$process" 2>/dev/null || true; done
  if [ -n "${DRILL_KEEP:-}" ]; then
    echo "Kept: $work (the new installation in $new), $shm"
    exit "$status"
  fi
  for dir in "$old" "$new"; do
    if [ -f "$dir/compose.yaml" ]; then
      in_dir "$dir" docker compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
    fi
  done
  docker run --rm --network none --user 0:0 --volume "$shm:/shm" --entrypoint sh "$s3_image" -c 'rm -rf /shm/*' >/dev/null 2>&1 || true
  docker rm --force --volumes "$s3" >/dev/null 2>&1 || true
  docker network rm "$LIBREDI_PITR_BUCKET_NETWORK" >/dev/null 2>&1 || true
  chmod -R u+w "$work" 2>/dev/null || true
  rm -rf "$work" "$shm"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
die() {
  echo "FAILED: $*" >&2
  exit 1
}
timings="$work/timings"
: >"$timings"
now() { date +%s; }
took() {
  took_seconds=$(($(now) - $2))
  printf '%s\t%s\n' "$1" "$took_seconds" >>"$timings"
  echo "  $1: $took_seconds s"
}
# Runs a step of a machine: quiet, and shown when it fails.
step() {
  machine=$1
  shift
  in_dir "$machine" "$@" >"$work/step.log" 2>&1 || { tail -n 40 "$work/step.log" >&2; die "$*"; }
}
wait_for() {
  what=$1
  shift
  tries=0
  until "$@" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 120 ] || {
      in_dir "$machine_up" docker compose logs --no-color --tail 15 connectors worker >&2 || true
      die "waited for $what"
    }
    sleep 1
  done
}
services="api worker connectors sftp-gateway"

# --- The old machine ------------------------------------------------------------------------------------
echo "Installing the old machine (scripts/install.sh, images built from this checkout)..."
start=$(now)
sh scripts/install.sh --source "$repo" --build --dir "$old" --port "$http_port" --sftp >"$work/install-old.log" 2>&1 ||
  { tail -n 30 "$work/install-old.log" >&2; exit 1; }
took "install the old machine" "$start"
machine_up=$old
image=$(in_dir "$old" docker compose config --images postgres)
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$kept/keys:/keys" \
  --entrypoint age-keygen "$image" -o /keys/identity.txt 2>/dev/null
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$kept/keys:/keys:ro" \
  --entrypoint age-keygen "$image" -y /keys/identity.txt >"$kept/keys/recipients.txt"
chmod 644 "$kept/keys/recipients.txt"
ssh-keygen -q -t ed25519 -N '' -C libredi-backup -f "$kept/keys/sign"

# The configuration: a partner with its GLN, the four folders, its counter, and the two flows.
partner_id=$(query "$old" "INSERT INTO api.partners (environment_id, name) SELECT id, 'Drill Retail' FROM api.environments WHERE key = 'test' RETURNING id")
query "$old" "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) SELECT environment_id, id, 'gln', '14', '9520000000011' FROM api.partners WHERE id = $partner_id"
query "$old" "INSERT INTO api.endpoints (environment_id, partner_id, name, kind) SELECT p.environment_id, CASE WHEN e.name LIKE 'partner%' THEN p.id END, e.name, 'local-folder' FROM api.partners p, (VALUES ('partner-drop'), ('partner-in'), ('erp-orders'), ('erp-despatch')) AS e (name) WHERE p.id = $partner_id"
query "$old" "INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width) SELECT environment_id, id, 'interchange', 901, 'IC', 6 FROM api.partners WHERE id = $partner_id"
query "$old" "SELECT setval('api.configuration_ids', greatest((SELECT last_value FROM api.configuration_ids), (SELECT max(id) FROM api.partners), (SELECT max(id) FROM api.endpoints)))" >/dev/null
cat >"$old/config/connectors/connectors.json" <<JSON
{
  "database": { "env": "LIBREDI_DATABASE_URL" },
  "archiveDir": "/var/lib/libredi/archive",
  "intake": { "url": "http://api:8080", "token": { "env": "LIBREDI_CONNECTORS_API_TOKEN" }, "environment": "test" },
  "deliver": { "queue": "connectors_deliver", "concurrency": 2 },
  "endpoints": [
    { "name": "partner-drop", "kind": "folder", "partner": "$partner_id",
      "folder": { "dir": "/srv/partner/out", "pattern": "*.edi" }, "poll": { "interval": "2s" } },
    { "name": "erp-despatch", "kind": "folder",
      "folder": { "dir": "/srv/erp/out", "pattern": "*.csv" }, "poll": { "interval": "2s" } },
    { "name": "erp-orders", "kind": "folder", "folder": { "dir": "/srv/erp/in" } },
    { "name": "partner-in", "kind": "folder", "folder": { "dir": "/srv/partner/in" } }
  ]
}
JSON
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  corpusRegistries.forEach((registry, i) => writeFileSync('$old/config/registries/' + i + '.json', JSON.stringify(registry)));
"
cat >"$old/compose.override.yaml" <<YAML
services:
  connectors:
    environment:
      LIBREDI_CONNECTORS_API_TOKEN: \${LIBREDI_DRILL_TOKEN:?}
    volumes:
      - $work/partner:/srv/partner
      - $work/erp:/srv/erp
YAML
# Point-in-time recovery, as the guide turns it on: the folder, the settings, the restart.
cat >>"$old/.env" <<ENV
LIBREDI_DRILL_TOKEN=$(cat "$old/first-admin-token")
LIBREDI_PITR_PATH=$shm/pitr
LIBREDI_PITR_RECIPIENTS=$kept/keys/recipients.txt
ENV
sed -i -E 's/^(COMPOSE_FILE=compose\.yaml)(.*)$/\1:compose.pitr.yaml\2/' "$old/.env"
step "$old" docker compose up --detach --wait
step "$old" docker compose restart worker
for flow in "orders-to-csv partner-drop erp-orders" "csv-to-desadv erp-despatch partner-in"; do
  # shellcheck disable=SC2086 # three words
  set -- $flow
  LIBREDI_API_TOKEN="$(cat "$old/first-admin-token")" node packages/cli/src/main.ts flow import \
    "examples/flows/$1/flow.yaml" --api "http://127.0.0.1:$http_port/api" --partner 'Drill Retail' \
    --source "$2" --destination "$3" >"$work/flow.log" 2>&1 || { cat "$work/flow.log" >&2; exit 1; }
done

docker network create "$LIBREDI_PITR_BUCKET_NETWORK" >/dev/null
docker run --detach --name "$s3" --network "$LIBREDI_PITR_BUCKET_NETWORK" --env ROOT_ACCESS_KEY=libredi \
  --env ROOT_SECRET_KEY=libredi-secret --tmpfs /data "$s3_image" posix /data >/dev/null
docker exec "$s3" mkdir /data/pitr
(
  umask 077
  cat >"$kept/pitr-bucket.env" <<ENV
LIBREDI_PITR_BUCKET=pitr/drill
RCLONE_CONFIG_PITR_TYPE=s3
RCLONE_CONFIG_PITR_PROVIDER=Other
RCLONE_CONFIG_PITR_ENDPOINT=http://$s3:7070
RCLONE_CONFIG_PITR_REGION=us-east-1
RCLONE_CONFIG_PITR_ACCESS_KEY_ID=libredi
RCLONE_CONFIG_PITR_SECRET_ACCESS_KEY=libredi-secret
ENV
)
start=$(now)
step "$old" scripts/pitr-base.sh --sign-key "$kept/keys/sign"
took "take the base backup" "$start"
minute() {
  in_dir "$old" scripts/pitr-check.sh >"$work/check.log" 2>&1 || true
  in_dir "$old" scripts/pitr-copy.sh --sign-key "$kept/keys/sign" --archive ./data/archive --bucket "$kept/pitr-bucket.env" >"$work/copy.log" 2>&1 || true
}

# An order of the partner and a despatch of the ERP, each with a number of its own.
order() {
  sed -e "s/IC000101/IC$(printf '%06d' "$1")/g" -e "s/PO-0100/PO-$1/" examples/flows/orders-to-csv/fixtures/po-0100.edi >"$work/order.tmp"
  mv "$work/order.tmp" "$work/partner/out/po-$1.edi"
}
despatch() {
  sed "s/DES-0001/DES-$1/" examples/flows/csv-to-desadv/fixtures/des-0001.csv >"$work/despatch.tmp"
  mv "$work/despatch.tmp" "$work/erp/out/despatch-$1.csv"
}
at_erp() { grep -qs "PO-$1" "$work"/erp/in/*.csv; }
# Marked as a test, as what an environment that is not production sends.
at_partner() { [ -f "$work/partner/in/$1.test.edi" ]; }
# How often each order reached the ERP, and each despatch the partner: the most, and how many.
most() { grep -ho "$1[0-9]*" "$2"/* 2>/dev/null | sort | uniq -c | awk '{ print $1 }' | sort -rn | head -n 1; }

# --- 1. A mistake --------------------------------------------------------------------------------------
echo "1. A mistake, and back to the second before it"
order 1101
despatch 5001
wait_for "the first order at the ERP" at_erp 1101
wait_for "the first despatch at the partner" at_partner IC000901
lines=$(most PO-1101 "$work/erp/in")
# In the tables that the SFTP gateway makes itself.
gateway() {
  in_dir "$old" docker compose exec -T postgres psql --username=libredi --dbname=sftpgo --quiet --set=ON_ERROR_STOP=1 --command="$1" </dev/null
}
gateway "INSERT INTO users (username, home_dir, permissions, status, expiration_date, uid, gid, max_sessions, quota_size, quota_files,
    used_quota_size, used_quota_files, last_quota_update, upload_bandwidth, download_bandwidth, last_login, created_at, updated_at,
    upload_data_transfer, download_data_transfer, total_data_transfer, used_upload_data_transfer, used_download_data_transfer,
    deleted_at, first_download, first_upload, last_password_change)
  SELECT name, '/srv/' || name, '{}', 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
  FROM (VALUES ('drill-closed'), ('drill-open')) AS u (name)"
sleep 2
moment=$(query "$old" "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')")
sleep 1
order 1102
# One of them is turned off; the other only uses the gateway.
gateway "UPDATE users SET status = 0, updated_at = 1 WHERE username = 'drill-closed'"
gateway "UPDATE users SET last_login = 1, used_quota_files = 1, updated_at = 1 WHERE username = 'drill-open'"
wait_for "the second order at the ERP" at_erp 1102
flows=$(query "$old" "SELECT count(*) FROM api.flows")
query "$old" "BEGIN; UPDATE api.messages SET flow_id = NULL WHERE flow_id IN (SELECT id FROM api.flows WHERE direction = 'inbound'); DELETE FROM api.flow_mappings WHERE flow_id IN (SELECT id FROM api.flows WHERE direction = 'inbound'); DELETE FROM api.flows WHERE direction = 'inbound'; COMMIT;"
despatch 5002
wait_for "the second despatch at the partner" at_partner IC000902
sleep 2
before=$(query "$old" "SELECT count(*) || ' ' || count(*) FILTER (WHERE state = 'delivered') FROM api.messages")
step "$old" sh -c "docker compose stop $services"
start=$(now)
step "$old" scripts/pitr-restore.sh --to "$moment" --signer "$kept/keys/sign.pub" --sign-key "$kept/keys/sign" \
  --identity "$kept/keys/identity.txt" --yes
took "undo the mistake (PostgreSQL only)" "$start"
step "$old" docker compose up --detach --wait
took "undo the mistake, the services up" "$start"
sed -n '/^What /,$p' "$work"/old-machine/*/recovery-*.txt | head -n 20
[ "$(query "$old" "SELECT count(*) FROM api.flows")" = "$flows" ] || die "the flow that was deleted is not back"
[ "$(grep -h "of the SFTP gateway" "$work"/old-machine/*/recovery-*.txt | awk '{ print $3 }')" = drill-closed ] ||
  die "the report does not name the user of the SFTP gateway that was turned off, and it alone"
after=$(query "$old" "SELECT count(*) || ' ' || count(*) FILTER (WHERE state = 'delivered') FROM api.messages")
[ "$after" = "$before" ] || die "the messages (all, delivered) are $after, not $before"
order 1103
despatch 5003
wait_for "an order through the flow that is back" at_erp 1103
wait_for "the next despatch, under the next number" at_partner IC000903
sleep 5
[ "$(find "$work/partner/in" -name '*.edi' | wc -l | tr -d ' ')" = 3 ] || { ls "$work/partner/in" >&2; die "the partner was sent a despatch twice"; }
[ "$(most PO-110 "$work/erp/in")" = "$lines" ] || die "the ERP was sent an order twice"
echo "  The flow is back. 3 orders and 3 despatches (IC000901 to IC000903), each delivered once, over the recovery."

# --- 2. The machine lost ---------------------------------------------------------------------------------
echo "2. The machine lost, while an order arrives every second"
step "$old" scripts/pitr-base.sh --sign-key "$kept/keys/sign"
step "$old" scripts/backup.sh --recipients "$kept/keys/recipients.txt" --sign-key "$kept/keys/sign" \
  --out "$kept/backup" --archive ./data/archive
cp "$old/.env" "$kept/env"
cp -R "$old/config/secrets" "$kept/config/secrets"
cp "$old/compose.override.yaml" "$kept/compose.override.yaml"
(
  n=2000
  while :; do
    n=$((n + 1))
    order "$n"
    echo "$n $(date +%s)" >>"$work/sent"
    sleep 1
  done
) &
traffic=$!
# As cron does: on the minute, the two lines at once.
(
  while :; do
    sleep $((60 - $(date +%s) % 60))
    minute
  done
) &
cron=$!
wait_for "the orders to arrive" sh -c "[ \"\$(cd '$old' && docker compose exec -T postgres psql -U libredi -d libredi -Atc \"SELECT count(*) FROM api.messages WHERE file_name LIKE '%/po-2%'\")\" -gt 5 ]"
# At any second of a minute: the worst is found by running the drill many times.
sleep $((seconds + $(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % 60))
known=$(query "$old" "SELECT count(*) FROM api.messages WHERE file_name LIKE '%/po-2%'")
in_dir "$old" docker compose kill >/dev/null 2>&1
lost_at=$(now)
kill "$traffic" "$cron" 2>/dev/null || true
wait "$traffic" "$cron" 2>/dev/null || true
traffic=""
cron=""
in_dir "$old" docker compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1
docker run --rm --network none --user 0:0 --volume "$shm:/shm" --entrypoint sh "$s3_image" -c 'rm -rf /shm/pitr' >/dev/null
chmod -R u+w "$old"
rm -rf "$old"
echo "  Everything is gone but the bucket, the last nightly backup and the kept settings. The database knew $known orders, of $(wc -l <"$work/sent" | tr -d ' ') sent."

recovery=$(now)
machine_up=$new
mkdir -p "$new" "$shm/pitr"
chmod 2770 "$shm/pitr"
cp "$kept/env" "$new/.env"
cp -R "$kept/config" "$new/config"
cp "$kept/compose.override.yaml" "$new/compose.override.yaml"
sh scripts/install.sh --source "$repo" --build --dir "$new" --port "$http_port" --sftp >"$work/install-new.log" 2>&1 ||
  { tail -n 30 "$work/install-new.log" >&2; exit 1; }
grep -q '^COMPOSE_FILE=.*compose\.pitr\.yaml' "$new/.env" || die "install.sh took the overlay out of COMPOSE_FILE"
step "$new" docker compose up --detach --wait --no-deps postgres
took "install the new machine" "$recovery"
start=$(now)
step "$new" scripts/restore.sh "$kept/backup" --signer "$kept/keys/sign.pub" --identity "$kept/keys/identity.txt" \
  --archive ./data/archive --advance-numbering 100 --yes
took "restore the nightly backup" "$start"
start=$(now)
step "$new" scripts/pitr-copy.sh --fetch "$shm/pitr" --bucket "$kept/pitr-bucket.env"
took "fetch the repository from the bucket" "$start"
start=$(now)
step "$new" scripts/pitr-restore.sh --latest --advance-numbering 100 --archive ./data/archive \
  --signer "$kept/keys/sign.pub" --identity "$kept/keys/identity.txt" --yes
took "recover to the end of the log" "$start"

# Before anything runs: what came back, exactly.
recovered=$(query "$new" "SELECT count(*) FROM api.messages WHERE file_name LIKE '%/po-2%'")
last=$(query "$new" "SELECT coalesce(max(substring(file_name FROM 'po-([0-9]+)')::int), 0) FROM api.messages WHERE file_name LIKE '%/po-2%'")
# Every one before the last, but for those recorded at the same moment as it: they arrive in any order.
[ "$recovered" -gt 0 ] && [ $((last - 2000 - recovered)) -le 2 ] || die "orders are missing before the last one that came back (po-$last): $recovered"
query "$new" "SELECT encode(sha256, 'hex') FROM api.archive_objects" >"$work/objects"
missing=$(while read -r sha256; do
  file="$new/data/archive/objects/$(echo "$sha256" | cut -c1-2)/$(echo "$sha256" | cut -c3-4)/$sha256"
  [ -f "$file" ] && [ "$(sha256sum <"$file" | cut -d' ' -f1)" = "$sha256" ] || echo "$sha256"
done <"$work/objects")
[ -z "$missing" ] || die "files that the database names are not in the archive: $(echo "$missing" | head -n 3)"
window=$((lost_at - $(awk -v n="$last" '$1 == n { print $2 }' "$work/sent")))
[ "$window" -le 125 ] || die "the recovery ends $window s before the loss: more than two minutes"
start=$(now)
step "$new" docker compose up --detach --wait
took "start the services" "$start"
took "recover the machine, from the new folder to the services up" "$recovery"
wait_for "the jobs of before" sh -c "[ \"\$(cd '$new' && docker compose exec -T postgres psql -U libredi -d libredi -Atc \"SELECT count(*) FROM api.messages WHERE file_name LIKE '%/po-2%' AND state <> 'delivered'\")\" = 0 ]"
[ "$(most PO-2 "$work/erp/in")" = "$lines" ] || die "the ERP was sent an order twice"
next=$(query "$new" "SELECT prefix || lpad(next_value::text, width, '0') FROM api.reference_counters WHERE partner_id = $partner_id AND kind = 'interchange'")
[ "$next" = IC001004 ] || die "the next reference is $next, not IC001004: 100 past the last one given"
despatch 5004
wait_for "the next despatch, past the margin" at_partner "$next"
order 1104
wait_for "a new order" at_erp 1104

echo
echo "OK: point-in-time recovery drill."
echo "  Orders sent: $(wc -l <"$work/sent" | tr -d ' '); known when the machine was lost: $known; recovered: $recovered, up to po-$last, each with its file, each delivered once."
echo "  Lost: the last $window s before the loss ($((known - recovered)) orders). Files of the archive checked: $(wc -l <"$work/objects" | tr -d ' ')."
echo "  The next despatch was $next: 100 past the last one given before the loss."
echo "  Times, in seconds:"
sed 's/^/    /' "$timings"
