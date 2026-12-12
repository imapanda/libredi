#!/bin/sh
# The disaster drill (docs/disaster-recovery.md): the machine is lost, and Libredi comes back on a
# new one from what was kept off it, timed step by step.
#
#   e2e/disaster-drill.sh [--messages <n>]
#
# The two machines are two folders of this one, each installed by scripts/install.sh from this
# checkout (its images built here; a new machine pulls those of its release). The old one gets <n>
# fictitious messages (20,000 by default), each with its file in the archive and two transitions,
# then the backup of every night, encrypted and signed with keys of the run. What the operator keeps
# off the machine is copied aside: the backup, .env, the configuration folder and the admin token.
# Then the old installation is destroyed, volumes and folder. The new one is installed by
# install.sh into a folder of only the kept .env and configuration, the backup restored, and the
# result checked: the database row for row, the archive byte for byte, the SFTP gateway's host key,
# the admin token of before. The time of each step is printed at the end.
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
mkdir -p "$(dirname "$old")" "$(dirname "$new")" "$kept/keys"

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
    --tuples-only --no-align --set ON_ERROR_STOP=1 --command "$2"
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
cp -R "$old/config" "$kept/config"
cp "$old/first-admin-token" "$kept/first-admin-token"
echo "Kept off the machine: the backup ($(du -sh "$kept/backup" | cut -f1)), .env, config/, the admin token."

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
start=$(now)
sh scripts/install.sh --source "$repo" --build --dir "$new" --port "$http_port" --sftp >"$work/install-new.log" 2>&1 ||
  { tail -n 30 "$work/install-new.log" >&2; exit 1; }
took "install the new machine" "$start"
grep -q "skipped: the .env is an earlier installation's" "$work/install-new.log" ||
  { echo "install.sh did not take the kept .env as an earlier installation's" >&2; exit 1; }

start=$(now)
in_dir "$new" docker compose stop api worker connectors sftp-gateway >/dev/null 2>&1
in_dir "$new" sh scripts/restore.sh "$kept/backup" --signer "$kept/keys/sign.pub" \
  --identity "$kept/keys/identity.txt" --archive ./data/archive --yes >"$work/restore.log" 2>&1 ||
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

echo
echo "OK: disaster drill, $messages messages. Times, in seconds:"
sed 's/^/  /' "$timings"
