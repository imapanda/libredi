#!/bin/sh
# Writes what a release stores, for the test that reads it with the code of today (README.md, "What
# a release stored"): the rows of its database and the files of its archive, after its own
# end-to-end test and a few more messages, in the states that test does not reach.
#
#   packages/compatibility/capture-data.sh <checkout>
#
# The checkout is a folder at the commit of the release, with its dependencies installed. It needs
# what scripts/e2e-compose.sh needs (docker compose, node, curl, sftp, ssh-keygen). Fictitious data
# only. Writes src/generated/data.sql and src/generated/archive.json, and removes its stack.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
checkout=$(cd "${1:?usage: capture-data.sh <checkout>}" && pwd)
project="${E2E_PROJECT:-libredi-capture}"
case "$project" in
  libredi-capture*) ;;
  *) echo "E2E_PROJECT must start with libredi-capture: its volumes are removed" >&2; exit 2 ;;
esac
log=$(mktemp)
work=""
of_project="label=com.docker.compose.project=$project"
container() { docker ps --quiet --filter "$of_project" --filter "label=com.docker.compose.service=$1" | head -n 1; }
image=""
cleanup() {
  status=$?
  docker ps --all --quiet --filter "$of_project" | xargs -r docker rm --force --volumes >/dev/null 2>&1 || true
  docker volume ls --quiet --filter "$of_project" | xargs -r docker volume rm >/dev/null 2>&1 || true
  docker network ls --quiet --filter "$of_project" | xargs -r docker network rm >/dev/null 2>&1 || true
  # The files that the services wrote are theirs: removed as root.
  if [ -n "$work" ]; then
    docker run --rm --user 0:0 --volume "$work:/w" "$image" sh -c 'rm -rf /w/* /w/.[!.]*' >/dev/null 2>&1 || true
    rm -rf "$work"
  fi
  docker images --format '{{.Repository}}:{{.Tag}}' --filter "reference=$project-*" | xargs -r docker rmi >/dev/null 2>&1 || true
  rm -f "$log"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# A key for the secrets, where the release takes one: what it seals must be read, or listed by the
# checks before an upgrade.
LIBREDI_MASTER_KEYS="capture:$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
export LIBREDI_MASTER_KEYS
echo "Running the end-to-end test of $checkout..."
(cd "$checkout" && E2E_KEEP=1 E2E_PROJECT="$project" scripts/e2e-compose.sh) >"$log" 2>&1 ||
  { tail -n 60 "$log" >&2; echo "The end-to-end test of the release failed" >&2; exit 1; }
work=$(sed -n 's/^Left running as project .*; files in //p' "$log")
[ -d "$work" ] || { echo "Cannot find the files of the run" >&2; exit 1; }
image=$(docker inspect --format '{{.Image}}' "$(container api)")

query() {
  docker exec "$(container postgres)" psql --quiet --tuples-only --no-align --username=libredi --dbname=libredi -c "$1"
}
port=$(docker port "$(container api)" 8080 | head -n 1 | sed 's/.*://')
token=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(container connectors)" |
  sed -n 's/^LIBREDI_CONNECTORS_API_TOKEN=//p')
call() {
  curl --silent --show-error --fail-with-body --header "Authorization: Bearer $token" "$@"
}
field() { node -e "let t = ''; process.stdin.on('data', (d) => { t += d; }).on('end', () => console.log(JSON.parse(t).$1))"; }
post() { call --header 'content-type: application/octet-stream' --data-binary "@$1" "http://127.0.0.1:$port/messages?environment=test&partnerId=1&fileName=$2" | field id; }
json() { call --request "$1" --header 'content-type: application/json' --data "$3" "http://127.0.0.1:$port/$2"; }

echo "Adding messages in the other states, a replay, a token and a secret..."
order="$checkout/examples/flows/orders-to-csv/fixtures/po-0100.edi"
post "$order" again.edi >/dev/null
sed -e 's/IC000101/IC000301/g' -e 's/^UNT+\([0-9]*\)+/UNT+99+/' "$order" >"$work/invalid.edi"
failed=$(post "$work/invalid.edi" invalid.edi)
tries=0
until [ "$(query "SELECT state FROM api.messages WHERE id = '$failed'")" = failed ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "The invalid file did not fail" >&2; exit 1; }
  sleep 1
done
versions=$(query "SELECT json_build_object('mappings', json_agg(json_build_object('mappingId', v.mapping_id::text, 'version', v.version) ORDER BY fm.position))
  FROM api.flow_mappings fm JOIN api.flows f ON f.id = fm.flow_id JOIN api.mapping_versions v ON v.id = fm.mapping_version_id
  WHERE f.environment_id = 1 AND f.message_type = 'ORDERS'")
delivered=$(query "SELECT id FROM api.messages WHERE environment_id = 1 AND direction = 'inbound' AND state = 'delivered' ORDER BY received_at LIMIT 1")
json POST "environments/test/messages/$delivered/replay" "$versions" >/dev/null
endpoint=$(query "SELECT id FROM api.endpoints WHERE environment_id = 1 AND name = 'sftp-gateway'")
json PUT "environments/test/endpoints/$endpoint/secrets/password" '{"value": "a fictitious password"}' >/dev/null
spare=$(json POST tokens '{"name": "a script, revoked", "role": "viewer"}' | field id)
call --request DELETE "http://127.0.0.1:$port/tokens/$spare" >/dev/null

tries=0
until [ "$(query "SELECT count(*) FROM api.messages WHERE state IN ('received', 'parsed', 'validated', 'mapped')")" = 0 ] &&
  [ "$(query "SELECT coalesce(sum(queue_length), 0) FROM pgmq.metrics_all() WHERE queue_name IN ('messages', 'worker_events', 'connectors_deliver')")" = 0 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { query "SELECT id, state, error FROM api.messages" >&2; echo "Some messages are still moving" >&2; exit 1; }
  sleep 1
done
query "SELECT state || ' ' || count(*) FROM api.messages GROUP BY state ORDER BY state"

mkdir -p "$here/src/generated"
# The rows alone: the schema is the one of the migrations of the release.
docker exec "$(container postgres)" pg_dump --username=libredi --dbname=libredi --data-only \
  --inserts --rows-per-insert=20 --no-owner --no-privileges \
  --schema=api --schema=worker --schema=connectors |
  sed -e '/^--/d' -e '/^$/d' -e '/^\\/d' -e '/^SET /d' -e "/^SELECT pg_catalog.set_config/d" >"$here/src/generated/data.sql"
docker run --rm --user 0:0 --volume "$work/archive:/archive:ro" "$image" node -e '
  const { readdirSync, readFileSync } = require("node:fs");
  const files = readdirSync("/archive", { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath}/${entry.name}`)
    .sort();
  // One character per byte: the files are EDIFACT, CSV and JSON, and stay readable.
  const texts = files.map((file) => [file.slice("/archive/".length), readFileSync(file).toString("latin1")]);
  console.log(JSON.stringify(Object.fromEntries(texts), null, 2));
' >"$here/src/generated/archive.json"
wc -c "$here/src/generated/data.sql" "$here/src/generated/archive.json"
