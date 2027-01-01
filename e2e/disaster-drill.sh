#!/bin/sh
# The disaster drill (docs/disaster-recovery.md): the machine is lost, and Libredi comes back on a
# new one from what was kept off it, timed step by step.
#
#   e2e/disaster-drill.sh [--messages <n>]
#
# The two machines are two folders of this one, each installed by scripts/install.sh from this
# checkout (its images built here; a new machine pulls those of its release). The old one gets a
# flow (a partner's folder polled by the connectors, orders-to-csv, an ERP folder: two folders of
# the run, as the partner's and the ERP's servers), an order through it, a counter of interchange
# references, an endpoint whose password the api stores sealed, and <n> fictitious messages (20,000 by default), each with its file in the archive and
# two transitions; then the backup of every night, encrypted and signed with keys of the run. What
# the operator keeps off the machine is copied aside: the backup (which holds the configuration
# folder but its secrets/), .env, config/secrets/, compose.override.yaml and the admin token. Then
# the old installation is destroyed, volumes and
# folder. The new one is installed by install.sh into a folder of only the kept files, which starts
# PostgreSQL only; the backup is restored with --advance-numbering, then the stack starts. Checked:
# the database row for row, the archive byte for byte, the SFTP gateway's host key, the admin token
# of before, the counter moved past what may have been sent, a new order from the partner's folder
# to the ERP's, and the connectors running, which they do only once they opened the sealed secret. The time of each step is printed at the end.
#
# Needs Docker Compose, Node, curl, ssh-keygen and ssh-keyscan; run it under the lock of heavy jobs
# if other stacks share the machine. DRILL_KEEP=1 keeps the new installation and the run's folder.
set -eu
cd "$(dirname "$0")/.."
repo=$(pwd)
messages=20000
while [ $# -gt 0 ]; do
  case "$1" in
    --messages) messages=${2:-}; shift 2 ;;
    *) echo "usage: e2e/disaster-drill.sh [--messages <n>]" >&2; exit 2 ;;
  esac
done
case "$messages" in
  '' | *[!0-9]*) echo "--messages takes a number" >&2; exit 2 ;;
esac

work=$(mktemp -d)
# The folders' names are the projects' names of Compose: one of their own per run, the same for
# both machines, as on two real ones; the old one is gone before the new one starts.
old="$work/old-machine/libredi-drill-$$"
new="$work/new-machine/libredi-drill-$$"
kept="$work/kept"
mkdir -p "$(dirname "$old")" "$(dirname "$new")" "$kept/keys" "$work/partner/out" "$work/erp/in"
# Past what the backup's counters say, after the restore: a margin for what was sent since.
advance=100

free_port() {
  node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'
}
http_port=$(free_port)
# Every docker compose of the run reads it: install.sh has no option for it.
LIBREDI_SFTP_PORT=$(free_port)
export LIBREDI_SFTP_PORT

in_dir() {
  dir=$1
  shift
  (cd "$dir" && "$@")
}
query() {
  in_dir "$1" docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --quiet --tuples-only --no-align --set ON_ERROR_STOP=1 --command "$2"
}
cleanup() {
  status=$?
  if [ -n "${DRILL_KEEP:-}" ]; then
    echo "Kept: $work (the new installation in $new)"
    exit "$status"
  fi
  for dir in "$old" "$new"; do
    if [ -f "$dir/compose.yaml" ]; then
      in_dir "$dir" docker compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
    fi
  done
  chmod -R u+w "$work" 2>/dev/null || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

timings="$work/timings"
: >"$timings"
now() { date +%s; }
# Records how long a step took, from its start.
took() {
  seconds=$(($(now) - $2))
  printf '%s\t%s\n' "$1" "$seconds" >>"$timings"
  echo "  $1: ${seconds} s"
}

# What must come back, row for row and byte for byte.
fingerprint() {
  query "$1" "SELECT 'messages ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || state || ':' || coalesce(encode(file_sha256, 'hex'), '-'), ',' ORDER BY id), '')) FROM api.messages"
  query "$1" "SELECT 'transitions ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || message_id::text || ':' || from_state || '>' || to_state, ',' ORDER BY id), '')) FROM api.transitions"
  query "$1" "SELECT 'audit log ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || action || ':' || entity_id, ',' ORDER BY id), '')) FROM api.audit_log"
  query "$1" "SELECT 'archive objects ' || count(*) || ' ' || md5(coalesce(string_agg(encode(sha256, 'hex'), ',' ORDER BY sha256), '')) FROM api.archive_objects"
  query "$1" "SELECT 'api tokens ' || count(*) FROM api.tokens"
  query "$1" "SELECT 'migrations ' || count(*) || ' ' || max(version) FROM libredi_migrations.applied"
  in_dir "$1/data/archive" sh -c 'find objects -type f | sort | xargs sha256sum --' >"$work/files"
  echo "archive files $(wc -l <"$work/files" | tr -d ' ') $(sha256sum <"$work/files" | cut -c1-64)"
}

echo "Disaster drill: $messages messages, in $work"

# --- The machine before -----------------------------------------------------------------------------
echo "Installing the old machine (scripts/install.sh, images built from this checkout)..."
start=$(now)
sh scripts/install.sh --source "$repo" --build --dir "$old" --port "$http_port" --sftp >"$work/install-old.log" 2>&1 ||
  { tail -n 30 "$work/install-old.log" >&2; exit 1; }
took "install the old machine" "$start"

# A flow, as an operator sets one up: the partner's orders, dropped in its folder, become CSV in the
# ERP's folder. Its partner with its GLN (the sender of its orders), endpoints and counter of
# interchange references in the database; the connectors' endpoints and the registries in the
# configuration folder; the flow through the api (libredi flow import); the two folders and the
# connectors' intake token in compose.override.yaml, which the operator keeps.
partner_id=$(query "$old" "WITH p AS (INSERT INTO api.partners (environment_id, name) SELECT id, 'Drill Retail' FROM api.environments WHERE key = 'test' RETURNING id, environment_id),
  i AS (INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) SELECT environment_id, id, 'gln', '14', '9520000000011' FROM p RETURNING partner_id),
  e AS (INSERT INTO api.endpoints (environment_id, partner_id, name, kind) SELECT environment_id, id, 'partner-drop', 'local-folder' FROM p UNION ALL SELECT environment_id, NULL, 'erp-orders', 'local-folder' FROM p RETURNING id),
  c AS (INSERT INTO api.reference_counters (environment_id, partner_id, kind, next_value, prefix, width) SELECT environment_id, id, 'interchange', 901, 'IC', 6 FROM p RETURNING partner_id)
  SELECT id FROM p")
# An endpoint whose password the api stores sealed to the public key of .env: the
# connectors open it at start-up, and do not start when they cannot. It is never dialled.
sealed_id=$(query "$old" "INSERT INTO api.endpoints (environment_id, partner_id, name, kind) SELECT environment_id, id, 'drill-sftp', 'sftp-remote' FROM api.partners WHERE id = $partner_id RETURNING id")
(umask 077 && printf 'Authorization: Bearer %s\n' "$(cat "$old/first-admin-token")" >"$work/authorization")
status=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 \
  --header @"$work/authorization" --header 'Content-Type: application/json' --request PUT \
  --data '{"value":"a fictitious password"}' \
  "http://127.0.0.1:$http_port/api/environments/test/endpoints/$sealed_id/secrets/password")
[ "$status" = 200 ] || { echo "The api did not store the sealed secret ($status)" >&2; exit 1; }
cat >"$old/config/connectors/connectors.json" <<EOF
{
  "database": { "env": "LIBREDI_DATABASE_URL" },
  "archiveDir": "/var/lib/libredi/archive",
  "intake": {
    "url": "http://api:8080",
    "token": { "env": "LIBREDI_CONNECTORS_API_TOKEN" },
    "environment": "test"
  },
  "deliver": { "queue": "connectors_deliver", "concurrency": 2 },
  "endpoints": [
    {
      "name": "partner-drop",
      "kind": "folder",
      "partner": "$partner_id",
      "folder": { "dir": "/srv/partner/out", "pattern": "*.edi" },
      "poll": { "interval": "2s" }
    },
    { "name": "erp-orders", "kind": "folder", "folder": { "dir": "/srv/erp/in" } },
    {
      "id": "$sealed_id",
      "name": "drill-sftp",
      "kind": "sftp",
      "sftp": {
        "host": "sftp.partner.example",
        "user": "libredi",
        "password": { "stored": "password" },
        "hostKeyFingerprint": "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU"
      },
      "push": { "dir": "/in" }
    }
  ]
}
EOF
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  corpusRegistries.forEach((registry, i) => writeFileSync('$old/config/registries/' + i + '.json', JSON.stringify(registry)));
"
cat >"$old/compose.override.yaml" <<EOF
services:
  connectors:
    environment:
      LIBREDI_CONNECTORS_API_TOKEN: \${LIBREDI_DRILL_TOKEN:?}
    volumes:
      - $work/partner:/srv/partner
      - $work/erp:/srv/erp
EOF
printf 'LIBREDI_DRILL_TOKEN=%s\n' "$(cat "$old/first-admin-token")" >>"$old/.env"
in_dir "$old" docker compose up --detach --wait >/dev/null 2>&1 ||
  { in_dir "$old" docker compose ps >&2; exit 1; }
# The worker reads the registries at start: install.sh started it before they were written.
in_dir "$old" docker compose restart worker >/dev/null 2>&1 ||
  { in_dir "$old" docker compose ps >&2; exit 1; }
# The flow, through the api, as an operator creates one: its mapping version and its settings.
LIBREDI_API_TOKEN="$(cat "$old/first-admin-token")" node packages/cli/src/main.ts flow import \
  examples/flows/orders-to-csv/flow.yaml --api "http://127.0.0.1:$http_port/api" \
  --partner 'Drill Retail' --source partner-drop --destination erp-orders >"$work/flow.log" 2>&1 ||
  { cat "$work/flow.log" >&2; exit 1; }

# An order from the partner's folder to the ERP's: what a machine is for.
order() {
  sed -e "s/IC000101/IC000$1/g" -e "s/PO-0100/PO-0$1/" examples/flows/orders-to-csv/fixtures/po-0100.edi \
    >"$work/partner/out/po-0$1.edi"
  tries=0
  # The CSV of this order: its own number is in it.
  until grep -qs "PO-0$1" "$work"/erp/in/*.csv; do
    tries=$((tries + 1))
    if [ "$tries" -ge 120 ]; then
      echo "The order $1 did not reach the ERP's folder. The last messages and logs of $2:" >&2
      query "$2" "SELECT state || ' ' || coalesce(error::text, '-') FROM api.messages ORDER BY received_at DESC LIMIT 3" >&2 || true
      in_dir "$2" docker compose logs --no-color --tail 20 connectors worker >&2 || true
      exit 1
    fi
    sleep 1
  done
}
order 101 "$old"
echo "An order went from the partner's folder to the ERP's."

echo "Giving it $messages fictitious messages, their files and transitions..."
start=$(now)
# shellcheck disable=SC2016 # JavaScript, not the shell's
node --input-type=module -e '
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, count] = [process.argv[1], Number(process.argv[2])];
for (let n = 1; n <= count; n++) {
  const reference = `DR${String(n).padStart(8, "0")}`;
  const lines = Array.from({ length: 24 }, (_, line) => [
    `LIN+${line + 1}++095200000${String((n + line) % 1000).padStart(4, "0")}:SRV`,
    `QTY+21:${((n * 7 + line) % 90) + 1}`,
  ]).flat();
  const text = [
    "UNA:+.? \x27",
    `UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+${reference}`,
    `UNH+1+ORDERS:D:96A:UN:EAN008`,
    `BGM+220+PO-${reference}+9`,
    ...lines,
    `UNT+${lines.length + 3}+1`,
    `UNZ+1+${reference}`,
  ].join("\x27\n") + "\x27\n";
  const bytes = Buffer.from(text);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const folder = join(root, "objects", sha256.slice(0, 2), sha256.slice(2, 4));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, sha256), bytes, { mode: 0o440 });
  process.stdout.write(`${sha256},${bytes.length}\n`);
}
' "$old/data/archive" "$messages" >"$work/objects.csv"
{
  echo "CREATE TEMP TABLE drill_objects (sha256 text, size bigint);"
  echo "COPY drill_objects FROM STDIN WITH (FORMAT csv);"
  cat "$work/objects.csv"
  echo '\.'
  cat <<'SQL'
INSERT INTO api.partners (environment_id, name)
  SELECT id, 'Sample Retail' FROM api.environments WHERE key = 'production';
INSERT INTO api.archive_objects (sha256, size) SELECT decode(sha256, 'hex'), size FROM drill_objects;
INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256, file_name, received_at)
  SELECT p.environment_id, 'inbound', p.id, decode(o.sha256, 'hex'), 'order-' || o.sha256 || '.edi',
    now() - random() * interval '30 days'
  FROM drill_objects o, api.partners p WHERE p.name = 'Sample Retail';
SELECT count(api.try_transition(m.id, 'received', 'parsed', 'worker', NULL, NULL, NULL, NULL))
  FROM api.messages m;
SELECT count(api.try_transition(m.id, 'parsed', 'validated', 'worker', NULL, NULL, NULL, NULL))
  FROM api.messages m;
SQL
} | in_dir "$old" docker compose exec -T postgres psql --quiet --username=libredi --dbname=libredi \
  --set ON_ERROR_STOP=1 >/dev/null
took "give it the messages" "$start"

# The SFTP gateway's host key, as partners know it.
ssh-keyscan -T 5 -p "$LIBREDI_SFTP_PORT" 127.0.0.1 2>/dev/null | sort >"$kept/known_hosts"
[ -s "$kept/known_hosts" ] || { echo "The SFTP gateway gave no host key" >&2; exit 1; }

# The backup of every night (docs/backup.md), with keys of this run: the private key is never on
# the machine; the services that take files stop first, so that the comparison is exact.
echo "Backing up, as every night..."
postgres_image=$(in_dir "$old" docker compose config --images postgres)
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$kept/keys:/keys" \
  --entrypoint age-keygen "$postgres_image" -o /keys/identity.txt 2>/dev/null
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$kept/keys:/keys:ro" \
  --entrypoint age-keygen "$postgres_image" -y /keys/identity.txt >"$kept/keys/recipients.txt"
ssh-keygen -q -t ed25519 -N '' -C libredi-backup -f "$kept/keys/sign"
in_dir "$old" docker compose stop api worker connectors sftp-gateway >/dev/null 2>&1
fingerprint "$old" >"$work/before"
start=$(now)
in_dir "$old" sh scripts/backup.sh --recipients "$kept/keys/recipients.txt" \
  --sign-key "$kept/keys/sign" --out "$kept/backup" --archive ./data/archive >"$work/backup.log" 2>&1 ||
  { cat "$work/backup.log" >&2; exit 1; }
took "back up" "$start"
cat "$work/backup.log"

# Kept off the machine, apart from the backup (docs/disaster-recovery.md).
cp "$old/.env" "$kept/env"
# The configuration folder is in the backup, but its secrets/ (scripts/backup.sh): those are kept.
mkdir -p "$kept/config"
cp -R "$old/config/secrets" "$kept/config/secrets"
cp "$old/compose.override.yaml" "$kept/compose.override.yaml"
cp "$old/first-admin-token" "$kept/first-admin-token"
echo "Kept off the machine: the backup ($(du -sh "$kept/backup" | cut -f1)), .env, config/secrets/, compose.override.yaml, the admin token."

# --- The loss -----------------------------------------------------------------------------------------
in_dir "$old" docker compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1
chmod -R u+w "$old"
rm -rf "$old"
echo "The old machine is gone: its volumes, its images and its folder."

# --- The new machine ----------------------------------------------------------------------------------
echo "Recovering on the new machine..."
recovery=$(now)
mkdir -p "$new"
cp "$kept/env" "$new/.env"
cp -R "$kept/config" "$new/config"
cp "$kept/compose.override.yaml" "$new/compose.override.yaml"
start=$(now)
sh scripts/install.sh --source "$repo" --build --dir "$new" --port "$http_port" --sftp >"$work/install-new.log" 2>&1 ||
  { tail -n 30 "$work/install-new.log" >&2; exit 1; }
took "install the new machine" "$start"
grep -q "waits for the restore" "$work/install-new.log" ||
  { echo "install.sh did not take the kept files as an earlier installation's" >&2; exit 1; }
running=$(in_dir "$new" docker compose ps --status running --services | sort | tr '\n' ' ')
[ "$running" = "postgres " ] ||
  { echo "Before the restore, only PostgreSQL may run, not: $running" >&2; exit 1; }

# Without a choice about the numbering, the restore of a lost machine is refused, before it
# changes anything: what was sent after the backup must not be numbered again.
if in_dir "$new" sh scripts/restore.sh "$kept/backup" --signer "$kept/keys/sign.pub" \
  --identity "$kept/keys/identity.txt" --archive ./data/archive --yes >"$work/refused.log" 2>&1 ||
  ! grep -q "give --advance-numbering" "$work/refused.log"; then
  cat "$work/refused.log" >&2
  echo "restore.sh restored a lost machine without --advance-numbering or --no-advance" >&2
  exit 1
fi
start=$(now)
in_dir "$new" sh scripts/restore.sh "$kept/backup" --signer "$kept/keys/sign.pub" \
  --identity "$kept/keys/identity.txt" --archive ./data/archive --advance-numbering "$advance" \
  --yes >"$work/restore.log" 2>&1 ||
  { cat "$work/restore.log" >&2; exit 1; }
took "restore the backup" "$start"
cat "$work/restore.log"

start=$(now)
in_dir "$new" docker compose up --detach --wait >/dev/null 2>&1
took "start the services" "$start"
took "recover, from the new folder to the services up" "$recovery"

# --- The checks ---------------------------------------------------------------------------------------
in_dir "$new" docker compose stop api worker connectors sftp-gateway >/dev/null 2>&1
fingerprint "$new" >"$work/after"
in_dir "$new" docker compose up --detach --wait >/dev/null 2>&1
if ! diff "$work/before" "$work/after" >&2; then
  echo "The new machine differs from the old one (above: < before, > after)" >&2
  exit 1
fi
echo "The data came back, row for row and byte for byte:"
sed 's/^/  /' "$work/after"
ssh-keyscan -T 5 -p "$LIBREDI_SFTP_PORT" 127.0.0.1 2>/dev/null | sort | cmp -s - "$kept/known_hosts" ||
  { echo "The SFTP gateway's host key changed: partners would refuse it" >&2; exit 1; }
echo "The SFTP gateway has the host key partners know."
(umask 077 && printf 'Authorization: Bearer %s\n' "$(cat "$kept/first-admin-token")" >"$work/authorization")
status=$(curl --silent --output "$work/messages.json" --write-out '%{http_code}' --max-time 10 \
  --header @"$work/authorization" "http://127.0.0.1:$http_port/api/messages?environment=production&limit=1")
if [ "$status" != 200 ] || ! grep -q '"state":"validated"' "$work/messages.json"; then
  echo "The admin token of before does not list the messages ($status)" >&2
  exit 1
fi
echo "The admin token of before opens the api, and lists the messages of before."
grep -q '^state=complete$' "$new/.libredi-install" ||
  { echo "restore.sh did not mark the installation restored" >&2; exit 1; }
next=$(query "$new" "SELECT next_value FROM api.reference_counters WHERE partner_id = $partner_id AND kind = 'interchange'")
[ "$next" = $((901 + advance)) ] ||
  { echo "The counter of interchange references is at $next, not $((901 + advance))" >&2; exit 1; }
echo "The counter of interchange references moved $advance past the backup's: the next is IC00$next."
order 199 "$new"
echo "A new order went from the partner's folder to the ERP's, on the new machine."
in_dir "$new" docker compose ps --status running --services | grep -qx connectors ||
  { echo "The connectors do not run: they could not open the sealed secret" >&2; exit 1; }
echo "The connectors opened the endpoint's sealed secret with the private sealing keys of the kept .env."

echo
echo "OK: disaster drill, $messages messages. Times, in seconds:"
sed 's/^/  /' "$timings"
