#!/bin/sh
# The upgrade drill: installs an earlier version of Libredi with fictitious data, upgrades it to
# this checkout as docs/upgrades.md says, and checks that nothing was lost on the way.
#
#   scripts/upgrade-drill.sh                       # from the latest release tag, or 6175c0b
#   UPGRADE_FROM=v1.0.0-rc.1 scripts/upgrade-drill.sh
#   UPGRADE_KEEP=1 scripts/upgrade-drill.sh        # leaves the upgraded stack running
#   UPGRADE_PNPM_FLAGS=--config.engine-strict=false  # for the install of the earlier version
#
# 1. The earlier version, in a worktree of its own, runs its own end-to-end test
#    (scripts/e2e-compose.sh with E2E_KEEP): its stack stays up with the messages of #114 and #115.
# 2. Its worker stops and the partner uploads one more order: its job waits in the queue.
# 3. The upgrade: this checkout's images are built, its migrate service refuses to start while the old
#    services run, the services that take files stop, scripts/backup.sh backs up (encrypted and
#    signed, keys of this run), then `docker compose up` starts this version on the same volumes and
#    archive; its migrate service applies the missing migrations.
# 4. Checks: every migration of this checkout is applied; the messages, transitions, audit log,
#    archive objects and numbering of before are unchanged row for row; every archive file of
#    before is still there, byte for byte; the SFTP gateway kept its host keys; the order that
#    waited is delivered by the new worker, and the queues end empty.
#
# Needs what scripts/e2e-compose.sh needs (docker compose, node, pnpm, curl, sftp, ssh-keygen),
# and git. Fictitious data only. Removes its stacks, volumes, images and worktree at the end.
set -eu

cd "$(dirname "$0")/.."
repo=$(pwd)
# The latest release before this commit (HEAD^: a tagged commit would upgrade to itself).
from="${UPGRADE_FROM:-$(git describe --tags --abbrev=0 --match 'v*' HEAD^ 2>/dev/null || echo 6175c0b)}"
case "$from" in
  -*) echo "UPGRADE_FROM names a tag or a commit, not an option" >&2; exit 2 ;;
esac
project="${UPGRADE_PROJECT:-libredi-upgrade}"
# The drill removes every volume of its project: never one of a real stack.
case "$project" in
  libredi-upgrade*) ;;
  *) echo "UPGRADE_PROJECT must start with libredi-upgrade" >&2; exit 2 ;;
esac
old=$(mktemp -d "${TMPDIR:-/tmp}/libredi-upgrade.XXXXXX")
old_images=""
node_image=node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
oldwork=""

compose() {
  docker compose -p "$project" -f compose.yaml -f e2e/compose.e2e.yaml --project-directory "$repo" "$@"
}
# The files the services wrote, read and removed as root (they run as the caller, with modes such
# as 600): see scripts/e2e-compose.sh.
as_root() { docker run --rm --user 0:0 --volume "$oldwork:/w" "$node_image" "$@"; }
container() {
  docker ps --quiet --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" | head -n 1
}
query() {
  docker exec "$(container postgres)" psql --quiet --tuples-only --no-align --username=libredi \
    --dbname=libredi -c "$1"
}
# The keys of an ssh-keyscan output, as "type key" sorted: without its comments (some versions
# of ssh-keyscan write the server's banner, "# host:port SSH-2.0-SFTPGo_2.7.6", on the standard
# output, and it names the version) nor the host and port.
keys_of() { awk '!/^#/ && NF >= 3 { print $2, $3 }' "$1" | sort -u; }
# The SFTP gateway's host keys: the three types SFTPGo serves, asked again for up to 10 s until
# it answers for all three (a connection it drops, or one it does not answer in time, leaves a key
# out, which is not a changed key). $1 gets the output of ssh-keyscan, a known_hosts for a
# partner's client; $1.keys its keys (keys_of); $old/keyscan.log the messages.
host_keys() {
  tries=0
  while :; do
    ssh-keyscan -T 5 -t rsa,ecdsa,ed25519 -p "$LIBREDI_SFTP_PORT" 127.0.0.1 \
      >"$1" 2>"$old/keyscan.log" || true
    keys_of "$1" >"$1.keys"
    [ "$(wc -l <"$1.keys" | tr -d ' ')" -lt 3 ] || return 0
    tries=$((tries + 1))
    [ "$tries" -lt 10 ] || return 1
    sleep 1
  done
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- logs (the drill failed)" >&2
    docker ps --all --filter "label=com.docker.compose.project=$project" \
      --format '{{.Names}} {{.Status}}' >&2 || true
    for service in migrate api worker connectors sftp-gateway; do
      id=$(docker ps --all --quiet --filter "label=com.docker.compose.project=$project" \
        --filter "label=com.docker.compose.service=$service" | head -n 1)
      [ -z "$id" ] || docker logs --tail 30 "$id" >&2 2>&1 || true
    done
  fi
  if [ "${UPGRADE_KEEP:-}" = "" ]; then
    docker ps --all --quiet --filter "label=com.docker.compose.project=$project" |
      xargs -r docker rm --force --volumes >/dev/null 2>&1 || true
    docker volume ls --quiet --filter "label=com.docker.compose.project=$project" |
      xargs -r docker volume rm >/dev/null 2>&1 || true
    # By name, and the images of the earlier version that the new build left without a name;
    # never by force, which would untag the same image under another project's name. Each name is
    # that of a service of this project: a drill of another project, whose name starts the same,
    # keeps its images.
    compose config --no-interpolate --services 2>/dev/null | while read -r service; do
      docker images --format '{{.Repository}}:{{.Tag}}' --filter "reference=$project-$service"
    done | xargs -r docker rmi >/dev/null 2>&1 || true
    echo "$old_images" | xargs -r docker rmi >/dev/null 2>&1 || true
    docker network ls --quiet --filter "label=com.docker.compose.project=$project" |
      xargs -r docker network rm >/dev/null 2>&1 || true
    if [ -n "$oldwork" ]; then
      as_root sh -c 'rm -rf /w/* /w/.[!.]*' >/dev/null 2>&1 || true
      rm -rf "$oldwork"
    fi
    git worktree remove --force "$old/src" >/dev/null 2>&1 || true
    rm -rf "$old"
    git worktree prune >/dev/null 2>&1 || true
  else
    echo "Left running as project $project; files in $oldwork"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# The comparison checks itself first: another banner is the same keys, another key is not.
printf '# h:1 SSH-2.0-SFTPGo_2.7.6\n[h]:1 ssh-ed25519 AAAAk1\n[h]:1 ssh-rsa AAAAk2\n' >"$old/self-a"
printf '[h]:1 ssh-rsa AAAAk2\n# h:1 SSH-2.0-SFTPGo_2.8.0\n[h]:1 ssh-ed25519 AAAAk1\n' >"$old/self-b"
printf '[h]:1 ssh-ed25519 AAAAk3\n[h]:1 ssh-rsa AAAAk2\n' >"$old/self-c"
[ "$(keys_of "$old/self-a")" = "$(keys_of "$old/self-b")" ] &&
  [ "$(keys_of "$old/self-a")" != "$(keys_of "$old/self-c")" ] ||
  { echo "The comparison of host keys is wrong" >&2; exit 1; }

# 1. The earlier version, with its own end-to-end test, left running.
echo "Installing $from, with the fictitious data of its end-to-end test..."
git worktree add --quiet --detach "$old/src" "$from"
# UPGRADE_PNPM_FLAGS: more flags for that install, such as --config.engine-strict=false on a
# machine whose Node.js is not the one the earlier version pins.
# shellcheck disable=SC2086 # the flags, one word each
(cd "$old/src" && pnpm install --frozen-lockfile --silent ${UPGRADE_PNPM_FLAGS:-} >/dev/null)
status=0
(cd "$old/src" && E2E_KEEP=1 E2E_PROJECT="$project" scripts/e2e-compose.sh) >"$old/e2e.log" 2>&1 ||
  status=$?
# Its files, kept by E2E_KEEP, failed or not: the clean-up removes them.
oldwork=$(sed -n 's/^Left running as project .*; files in //p' "$old/e2e.log")
if [ "$status" -ne 0 ]; then
  tail -n 40 "$old/e2e.log" >&2
  echo "The end-to-end test of $from failed: nothing to upgrade" >&2
  exit 1
fi
grep '^OK: ' "$old/e2e.log"
old_images=$(docker images --quiet --filter "reference=$project-*" | sort -u)
[ -d "$oldwork" ] || { echo "Cannot find the files of the run of $from" >&2; exit 1; }

# Its secrets, from its containers: the upgrade keeps them, as an installation keeps its .env.
env_of() {
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(container "$1")" |
    sed -n "s/^$2=//p"
}
port_of() {
  docker port "$(container "$1")" "$2" | head -n 1 | sed 's/.*://'
}
export POSTGRES_PASSWORD SFTPGO_DB_PASSWORD LIBREDI_ADMIN_TOKEN E2E_HOOK_PASSWORD E2E_PASSWORD \
  LIBREDI_SFTP_PORT E2E_SFTPGO_API_PORT
POSTGRES_PASSWORD=$(env_of postgres POSTGRES_PASSWORD)
SFTPGO_DB_PASSWORD=$(env_of postgres SFTPGO_DB_PASSWORD)
LIBREDI_ADMIN_TOKEN=$(env_of connectors LIBREDI_CONNECTORS_API_TOKEN)
E2E_HOOK_PASSWORD=$(env_of connectors LIBREDI_SFTPGO_HOOK_PASSWORD)
E2E_PASSWORD=$(env_of sftp-gateway SFTPGO_DEFAULT_ADMIN_PASSWORD)
LIBREDI_SFTP_PORT=$(port_of sftp-gateway 2022)
E2E_SFTPGO_API_PORT=$(port_of sftp-gateway 8080)
for name in POSTGRES_PASSWORD SFTPGO_DB_PASSWORD LIBREDI_ADMIN_TOKEN E2E_HOOK_PASSWORD E2E_PASSWORD \
  LIBREDI_SFTP_PORT E2E_SFTPGO_API_PORT; do
  eval "[ -n \"\${$name}\" ]" || { echo "Cannot read $name from the stack of $from" >&2; exit 1; }
done
# 2. A job waits in the queue across the upgrade: the worker stops, the partner uploads an order.
docker stop "$(container worker)" >/dev/null
sed -e 's/IC000101/IC000301/g' -e 's/PO-0100/PO-0301/' \
  examples/flows/orders-to-csv/fixtures/po-0100.edi >"$old/po-0301.edi"
host_keys "$old/known_hosts" || {
  cat "$old/keyscan.log" >&2
  echo "The SFTP gateway of $from did not give its three host keys" >&2
  exit 1
}
printf '%s\n' "put $old/po-0301.edi in/po-0301.edi" |
  sftp -q -b - -i "$oldwork/partner.key" -P "$LIBREDI_SFTP_PORT" -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$old/known_hosts" -o LogLevel=ERROR retail@127.0.0.1
tries=0
until [ "$(query "SELECT queue_length FROM pgmq.metrics('messages')")" = 1 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "The order did not reach the queue" >&2; exit 1; }
  sleep 1
done
waiting=$(query "SELECT id FROM api.messages WHERE state = 'received' ORDER BY received_at DESC LIMIT 1")
echo "The order $waiting waits in the queue, with the worker stopped."
# The dead letters that the old version's own test left, if any: the upgrade must add none.
dead_before=$(query "SELECT coalesce(sum(queue_length), 0) FROM pgmq.metrics_all() WHERE right(queue_name, 4) = '_dlq'")

# What must survive, row for row: everything but the order that waits.
fingerprint() {
  query "SELECT 'messages ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || state || ':' || coalesce(encode(file_sha256, 'hex'), '-'), ',' ORDER BY id), '')) FROM api.messages WHERE id <> '$waiting'"
  query "SELECT 'transitions ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || message_id::text || ':' || from_state || '>' || to_state, ',' ORDER BY id), '')) FROM api.transitions WHERE message_id <> '$waiting'"
  query "SELECT 'audit log ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || action || ':' || entity_id, ',' ORDER BY id), '')) FROM api.audit_log WHERE entity_id <> '$waiting'"
  query "SELECT 'archive objects ' || count(*) || ' ' || md5(coalesce(string_agg(encode(sha256, 'hex'), ',' ORDER BY sha256), '')) FROM api.archive_objects"
  query "SELECT 'counter ' || partner_id || ' ' || kind || ' ' || next_value FROM api.reference_counters ORDER BY 1"
}
fingerprint >"$old/before"
as_root sh -c 'cd /w/archive && find objects -type f | sort | xargs sha256sum' >"$old/files-before"
[ -s "$old/files-before" ] || { echo "The archive of $from has no file: nothing to compare" >&2; exit 1; }
before_migrations=$(query "SELECT count(*) FROM libredi_migrations.applied")

# 3. The upgrade, as docs/upgrades.md says: the configuration this version needs, its images built
# while the old version still runs, a backup, then the start.
echo "Upgrading to $(git rev-parse --short HEAD)..."
random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
export E2E_DIR="$oldwork" COMPOSE_PROFILES=sftp LIBREDI_UID LIBREDI_GID \
  LIBREDI_ARCHIVE_PATH="$oldwork/archive" LIBREDI_CONFIG_PATH="$oldwork/config" \
  LIBREDI_FLOW_FOLDERS="1=orders-to-csv,2=csv-to-desadv" E2E_API_PORT \
  LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD LIBREDI_CONNECTORS_DB_PASSWORD
# The api of this version, published for the run: the flows are imported through it (below).
E2E_API_PORT=$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')
LIBREDI_UID=$(id -u)
LIBREDI_GID=$(id -g)
LIBREDI_API_DB_PASSWORD=$(random)
LIBREDI_WORKER_DB_PASSWORD=$(random)
LIBREDI_CONNECTORS_DB_PASSWORD=$(random)
config="$oldwork/config"
mkdir -p "$config/connectors" "$config/secrets" "$config/flows" "$config/registries" "$config/alerts"
cp e2e/connectors.json "$config/connectors/connectors.json"
cp -r examples/flows/orders-to-csv "$config/flows/orders-to-csv"
printf 'endpoint: erp-orders\n' >"$config/flows/orders-to-csv/deliver.yaml"
cp -r examples/flows/csv-to-desadv "$config/flows/csv-to-desadv"
printf 'endpoint: partner-in\n' >"$config/flows/csv-to-desadv/deliver.yaml"
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  corpusRegistries.forEach((registry, i) => writeFileSync('$config/registries/' + i + '.json', JSON.stringify(registry)));
"
chmod -R a+rwX "$config"
# The checks of this version on the data of the old one, with the old stack running
# (docs/upgrades.md, "A git checkout", 2): what they list is fixed as an operator would, here the
# partner's GLN, which the sender check of this version needs, and they must then pass.
checked=0
COMPOSE_PROJECT_NAME="$project" sh scripts/check-upgrade.sh >"$old/checks.log" 2>&1 || checked=$?
if [ "$checked" = 1 ]; then
  echo "The checks before the upgrade listed:"
  sed 's/^/  /' "$old/checks.log"
  query "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
    SELECT environment_id, id, 'gln', '14', '9520000000011' FROM api.partners
    WHERE name = 'Sample Retail' ON CONFLICT DO NOTHING" >/dev/null
  checked=0
  COMPOSE_PROJECT_NAME="$project" sh scripts/check-upgrade.sh >"$old/checks.log" 2>&1 || checked=$?
fi
[ "$checked" = 0 ] ||
  { cat "$old/checks.log" >&2; echo "The checks before the upgrade did not pass" >&2; exit 1; }
echo "The checks before the upgrade pass."
compose build --quiet postgres migrate api worker translator connectors
mkdir -p "$old/keys"
postgres_image=$(compose config --images postgres)
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$old/keys:/keys" \
  --entrypoint age-keygen "$postgres_image" -o /keys/identity.txt 2>/dev/null
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$old/keys:/keys:ro" \
  --entrypoint age-keygen "$postgres_image" -y /keys/identity.txt >"$old/keys/recipients.txt"
ssh-keygen -q -t ed25519 -N '' -C libredi-backup -f "$old/keys/sign"
# The services of the old version still run: the new version must refuse to migrate under them, and
# change nothing (docs/upgrades.md, "Why the services stop"). Just after a release, it has nothing to
# migrate, and nothing to refuse.
count_applied="SELECT count(*) FROM libredi_migrations.applied"
applied=$(query "$count_applied")
if [ "$(find packages/db/migrations -name '[0-9]*.sql' | wc -l | tr -d ' ')" -eq "$applied" ]; then
  echo "No migration since $from: nothing to refuse while its services run."
else
  if compose run --rm --no-deps migrate >"$old/early" 2>&1; then
    cat "$old/early" >&2
    echo "This version migrated the database while the services of $from were running" >&2
    exit 1
  fi
  if ! grep -q "services of the version before are still connected" "$old/early" ||
    [ "$(query "$count_applied")" != "$applied" ]; then
    cat "$old/early" >&2
    echo "This version did not refuse, as it should, to migrate under the services of $from" >&2
    exit 1
  fi
  echo "Migrating while the services of $from run is refused, and changes nothing."
fi
# As the procedure does (docs/upgrades.md, "A git checkout", 4): the services that take files stop,
# then the backup is the last state of the old version (its worker stopped already).
compose stop api connectors sftp-gateway >/dev/null 2>&1 ||
  { echo "Cannot stop the services of $from that take files" >&2; exit 1; }
COMPOSE_PROJECT_NAME="$project" scripts/backup.sh --recipients "$old/keys/recipients.txt" \
  --sign-key "$old/keys/sign" --out "$old/backup" --archive "$oldwork/archive"
# The gateway first: its rules, its users and the sweeper's key are in its database, which the upgrade
# keeps as the old version left them, so they are brought up to date as docs/upgrades.md says (#663).
compose up --detach --wait sftp-gateway >"$old/up.log" 2>&1 || {
  cat "$old/up.log" >&2
  echo "The SFTP gateway of this version did not start on the data of $from" >&2
  exit 1
}
mkdir -p "$old/gateway/secrets"
printf '%s' "$E2E_HOOK_PASSWORD" >"$old/gateway/secrets/sftpgo-hook-password"
for step in rules sweeper "user retail"; do
  # shellcheck disable=SC2086 # a command and its argument
  LIBREDI_CONFIG_PATH="$old/gateway" SFTPGO_API="http://127.0.0.1:$E2E_SFTPGO_API_PORT/api/v2" \
    SFTPGO_ADMIN=e2e-admin SFTPGO_ADMIN_PASSWORD="$E2E_PASSWORD" \
    SFTPGO_EXEC="docker compose -p $project -f compose.yaml -f e2e/compose.e2e.yaml --project-directory $repo exec -T sftp-gateway" \
    scripts/sftp-gateway.sh $step
done
export E2E_SFTPGO_API_KEY
E2E_SFTPGO_API_KEY=$(cat "$old/gateway/secrets/sftpgo-api-key")
# Everything but the worker first, so that the data is compared before the order that waited
# moves on; then the worker.
compose up --detach --wait api translator connectors sftp-gateway >"$old/up.log" 2>&1 || {
  cat "$old/up.log" >&2
  compose ps --all >&2
  echo "The stack of this version did not start on the data of $from" >&2
  exit 1
}
docker ps --quiet --filter "label=com.docker.compose.project=$project" \
  --filter label=com.docker.compose.service=worker | xargs -r docker rm --force >/dev/null

# 4. Checks.
migrations=$(find packages/db/migrations -name '[0-9]*.sql' | wc -l | tr -d ' ')
applied=$(query "SELECT count(*) FROM libredi_migrations.applied")
[ "$applied" = "$migrations" ] ||
  { echo "$applied migrations applied, this version has $migrations" >&2; exit 1; }
echo "Migrations: $before_migrations before, $applied after (all of this version)."
fingerprint >"$old/after"
diff "$old/before" "$old/after" >&2 ||
  { echo "Data of before changed in the upgrade (above: < before, > after)" >&2; exit 1; }
echo "Data of before, unchanged:"
sed 's/^/  /' "$old/after"
# The flow folders of the old version, imported through the api as docs/upgrades.md says ("Flows
# from files to the database"), with the endpoints the flows deliver to, before the worker starts.
query "INSERT INTO api.endpoints (environment_id, partner_id, name, kind)
  SELECT p.environment_id, NULL, 'erp-orders', 'local-folder' FROM api.partners p
  WHERE p.name = 'Sample Retail' AND NOT EXISTS (SELECT 1 FROM api.endpoints WHERE name = 'erp-orders')
  UNION ALL SELECT p.environment_id, p.id, 'partner-in', 'local-folder' FROM api.partners p
  WHERE p.name = 'Sample Retail' AND NOT EXISTS (SELECT 1 FROM api.endpoints WHERE name = 'partner-in')" >/dev/null
libredi() { LIBREDI_API_TOKEN="$LIBREDI_ADMIN_TOKEN" node packages/cli/src/main.ts "$@"; }
if ! { libredi flow import examples/flows/orders-to-csv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
  --partner 'Sample Retail' --source sftp-gateway --destination erp-orders &&
  libredi flow import examples/flows/csv-to-desadv/flow.yaml --api "http://127.0.0.1:$E2E_API_PORT" \
    --partner 'Sample Retail' --source erp-despatch --destination partner-in; } >"$old/flows.log" 2>&1; then
  cat "$old/flows.log" >&2
  echo "The flows of before could not be imported" >&2
  exit 1
fi
echo "The flow folders of before are imported through the api."
compose up --detach --wait worker >"$old/up.log" 2>&1 || { cat "$old/up.log" >&2; exit 1; }
as_root sh -c 'cd /w/archive && find objects -type f | sort | xargs sha256sum' >"$old/files-after"
missing=$(comm -23 "$old/files-before" "$old/files-after")
[ -z "$missing" ] || { echo "Archive files lost or changed in the upgrade: $missing" >&2; exit 1; }
echo "Archive: the $(wc -l <"$old/files-before" | tr -d ' ') files of before, byte for byte."
host_keys "$old/known_hosts-after" || true
cmp -s "$old/known_hosts-after.keys" "$old/known_hosts.keys" || {
  echo "The SFTP gateway's host keys changed in the upgrade (< before, > after):" >&2
  diff "$old/known_hosts.keys" "$old/known_hosts-after.keys" >&2 || true
  cat "$old/keyscan.log" >&2
  exit 1
}
echo "The SFTP gateway kept its host keys."
tries=0
until [ "$(query "SELECT state FROM api.messages WHERE id = '$waiting'")" = delivered ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "The order that waited was not delivered after the upgrade" >&2; query "SELECT id, state, error FROM api.messages"; exit 1; }
  sleep 1
done
tries=0
# The queues the order goes through; the schedules and the retention send jobs of their own.
until [ "$(query "SELECT coalesce(sum(queue_length), 0) FROM pgmq.metrics_all() WHERE queue_name IN ('messages', 'worker_events', 'connectors_deliver')")" = 0 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { echo "The queues are not empty after the upgrade" >&2; query "SELECT queue_name, queue_length FROM pgmq.metrics_all()"; exit 1; }
  sleep 1
done
dead_after=$(query "SELECT coalesce(sum(queue_length), 0) FROM pgmq.metrics_all() WHERE right(queue_name, 4) = '_dlq'")
[ "$dead_after" = "$dead_before" ] || {
  echo "The upgrade left dead letters: $dead_before before it, $dead_after after" >&2
  query "SELECT queue_name, queue_length FROM pgmq.metrics_all()"
  exit 1
}
echo "The order that waited in the queue is delivered by this version, and the queues are empty (dead letters of before: $dead_before, unchanged)."
# The gateway of before with its new rules (#663): a client that renames its file, which the rules of
# 1.0.0-rc.1 did not take under its real name, and a file whose hook call fails.
sed -e 's/IC000101/IC000302/g' -e 's/PO-0100/PO-0302/' \
  examples/flows/orders-to-csv/fixtures/po-0100.edi >"$old/po-0302.edi"
sed -e 's/IC000101/IC000303/g' -e 's/PO-0100/PO-0303/' \
  examples/flows/orders-to-csv/fixtures/po-0100.edi >"$old/po-0303.edi"
partner() {
  sftp -q -b - -i "$oldwork/partner.key" -P "$LIBREDI_SFTP_PORT" -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$old/known_hosts" -o LogLevel=ERROR retail@127.0.0.1
}
printf '%s\n' "put $old/po-0302.edi in/po-0302.edi.filepart" 'rename in/po-0302.edi.filepart in/po-0302.edi' | partner
# Taken by the rule, not by the sweeper, which takes what stays in in/ for 10 seconds here.
tries=0
until printf '%s\n' 'ls -1 in/.processed' | partner | grep -q -- '-po-0302\.edi$'; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { echo "The renamed file was not taken" >&2; exit 1; }
  sleep 1
done
if compose logs --no-color connectors | grep 'left in the in folder' | grep 'po-0302'; then
  echo "The rules of the gateway did not take the renamed file: the sweeper did" >&2
  exit 1
fi
compose stop connectors >/dev/null 2>&1
printf '%s\n' "put $old/po-0303.edi in/po-0303.edi" | partner
tries=0
until printf '%s\n' 'ls -1 in/.waiting' | partner | grep -q -- '-po-0303\.edi$'; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { echo "The file whose hook call failed does not wait in in/.waiting" >&2; exit 1; }
  sleep 1
done
compose up --detach --wait connectors >"$old/up.log" 2>&1 || { cat "$old/up.log" >&2; exit 1; }
tries=0
until [ "$(query "SELECT count(*) FROM api.messages WHERE state = 'delivered' AND (file_name LIKE '%/in/po-0302.edi' OR file_name LIKE '%/in/po-0303.edi')")" = 2 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || {
    echo "The files of the gateway of before were not taken by its new rules and the sweeper" >&2
    query "SELECT file_name, state FROM api.messages"
    printf '%s\n' 'ls -la in' 'ls -la in/.waiting' | partner >&2 || true
    exit 1
  }
  sleep 1
done
echo "The SFTP gateway of before, its rules and its user brought up to date, takes a renamed file, and one whose hook call failed."
echo "OK: upgrade drill from $from to $(git rev-parse --short HEAD)."
