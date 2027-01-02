#!/bin/sh
# Every rotation of scripts/rotate.sh on an installation that works (docs/security-operations.md,
# "Rotations"): a folder laid out as install.sh leaves one, with its own .env, and a stack built from
# this checkout. A partner drops a fictitious order every second, which goes to the ERP's folder,
# while each secret is changed in turn; one rotation is killed in the middle, and run again.
#
#   scripts/test-rotations.sh             runs, checks, and removes the stack, its volumes and its images
#   KEEP=1 scripts/test-rotations.sh      leaves the stack running to look at it
#
# It fails when an order is lost, refused or delivered twice; when a rotation fails, or prints a secret;
# when the workers are not as many as before; when a stored secret does not open any more; and when
# scripts/diagnose.sh finds something wrong at the end. It prints how long an order waited at most, from
# the partner's folder to the ERP's.
#
# Needs docker compose, node and pnpm install (for libredi flow import and the registries), curl, jq,
# ssh-keyscan and ssh-keygen. Fictitious data only.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/libredi-rotations.XXXXXX")
install="$work/libredi"
project="${ROTATIONS_PROJECT:-libredi-rotations}"
# In the environment too, which wins over .env: whatever the shell of the caller has, and from the first
# moment, nothing here can reach the stack of another installation (compose.yaml is named libredi).
export COMPOSE_PROJECT_NAME="$project" COMPOSE_FILE=compose.yaml:compose.rotations.yaml COMPOSE_PROFILES=sftp
workers=2
traffic=""
erp=""

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
cleanup() {
  status=$?
  touch "$work/stop" "$work/stop-erp"
  # shellcheck disable=SC2086 # the two loops, when they run
  wait $traffic $erp 2>/dev/null || true
  # Interrupted before there was anything to start.
  if ! cd "$install" 2>/dev/null || [ ! -f compose.rotations.yaml ]; then
    rm -rf "$work"
    exit "$status"
  fi
  if [ "$status" -ne 0 ]; then
    for log in "$work"/rotation-*.log; do
      [ ! -e "$log" ] || { echo "--- $(basename "$log")"; tail -n 15 "$log"; } >&2
    done
    docker compose ps --all >&2 || true
    docker compose logs --no-color --tail 30 migrate api worker connectors sftp-gateway >&2 || true
  fi
  if [ -n "${KEEP:-}" ]; then
    echo "Left running: cd $install && docker compose ps"
  else
    docker compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
    rm -rf "$work"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

free_port() { node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"; }

# 1. The installation: the files of this checkout, and the settings init-env.sh makes.
mkdir "$install"
git -C "$repo" ls-files -z | tar -C "$repo" --null --files-from=- -cf - | tar -C "$install" -xf -
cd "$install"
scripts/init-env.sh >/dev/null
port=$(free_port)
sftp_port=$(free_port)
cat >>.env <<EOF
COMPOSE_PROJECT_NAME=$project
COMPOSE_FILE=compose.yaml:compose.rotations.yaml
COMPOSE_PROFILES=sftp
LIBREDI_PORT=$port
LIBREDI_SFTP_PORT=$sftp_port
SFTPGO_DB_PASSWORD=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')
EOF
mkdir -p traffic/partner/out traffic/erp/in config/registries
cat >compose.rotations.yaml <<'EOF'
services:
  connectors:
    volumes:
      - ./traffic/partner:/srv/partner
      - ./traffic/erp:/srv/erp
EOF
node --input-type=module -e "
  import { writeFileSync } from 'node:fs';
  import { corpusRegistries } from '$repo/packages/edifact/src/testing/corpus-registry.ts';
  corpusRegistries.forEach((registry, i) => writeFileSync('config/registries/' + i + '.json', JSON.stringify(registry)));
"
# What a run that was killed left under this name.
docker compose down --volumes --remove-orphans >/dev/null 2>&1 || true
echo "Building and starting the stack..."
docker compose up --build --detach --wait --wait-timeout 300 --scale "worker=$workers" >"$work/up" 2>&1 ||
  { tail -n 30 "$work/up" >&2; fail "the stack does not start"; }

# 2. What an operator sets up: an admin token of their own, the connectors' one, a partner, the folders
# its orders come from and go to, an endpoint with a stored secret, and the flow.
api="http://127.0.0.1:$port/api"
setting() { sed -n "s/^$1=//p" .env | tail -n 1; }
# ask <path> <options of curl>, with the token of the file $as.
ask() {
  path=$1
  printf 'header = "Authorization: Bearer %s"\n' "$(cat "$as")" >"$work/curl"
  shift
  curl --silent --show-error --fail-with-body --max-time 30 --config "$work/curl" \
    --header 'content-type: application/json' "$@" "$api$path"
}
token() {
  ask /tokens --data "{\"name\":\"$1\",\"role\":\"$2\",\"environments\":[\"test\",\"production\"],\"expiresInDays\":90}" | jq -er .secret
}
umask 077
setting LIBREDI_ADMIN_TOKEN >"$work/bootstrap"
as="$work/bootstrap"
token "first admin" admin >first-admin-token || fail "no admin token"
as=first-admin-token
token "connectors intake" operator >config/secrets/intake-token || fail "no token for the connectors"
umask 022
partner=$(ask /environments/test/partners \
  --data '{"name":"Sample Retail","identifiers":[{"scheme":"gln","qualifier":"14","value":"9520000000011"}]}' | jq -er .id) ||
  fail "no partner"
endpoint() { ask /environments/test/endpoints --data "$1" | jq -er .id; }
endpoint "{\"name\":\"partner-drop\",\"kind\":\"local-folder\",\"partnerId\":\"$partner\"}" >/dev/null || fail "no endpoint partner-drop"
endpoint '{"name":"erp-orders","kind":"local-folder"}' >/dev/null || fail "no endpoint erp-orders"
# Nobody answers there, and nothing is sent to it: its password is what the sealing keys seal.
sealed=$(endpoint "{\"name\":\"retail-sftp\",\"kind\":\"sftp-remote\",\"partnerId\":\"$partner\",\"settings\":{\"host\":\"sftp.retail.invalid\",\"user\":\"libredi\",\"password\":{\"stored\":\"password\"}}}") ||
  fail "no endpoint retail-sftp"
ask "/environments/test/endpoints/$sealed/secrets/password" --request PUT --data '{"value":"sealed-again-4711"}' >/dev/null ||
  fail "the secret was not stored"
cat >config/connectors/connectors.json <<EOF
{
  "database": { "env": "LIBREDI_DATABASE_URL" },
  "archiveDir": "/var/lib/libredi/archive",
  "intake": { "url": "http://api:8080", "token": { "file": "/etc/libredi/secrets/intake-token" }, "environment": "test" },
  "deliver": { "queue": "connectors_deliver", "concurrency": 2 },
  "endpoints": [
    { "name": "partner-drop", "kind": "folder", "partner": "$partner", "folder": { "dir": "/srv/partner/out", "pattern": "*.edi" }, "poll": { "interval": "2s" } },
    { "name": "erp-orders", "kind": "folder", "folder": { "dir": "/srv/erp/in" } },
    { "name": "retail-sftp", "id": "$sealed", "kind": "sftp", "push": { "dir": "/in" },
      "sftp": { "host": "sftp.retail.invalid", "user": "libredi", "password": { "stored": "password" }, "hostKeyFingerprint": "SHA256:AAAA (ED25519)" } }
  ]
}
EOF
docker compose restart connectors >/dev/null 2>&1
docker compose up --detach --wait --wait-timeout 120 --scale "worker=$workers" >"$work/up" 2>&1 ||
  { tail -n 10 "$work/up" >&2; fail "the connectors do not start with their endpoints"; }
LIBREDI_API_TOKEN=$(cat first-admin-token) node "$repo/packages/cli/src/main.ts" flow import \
  "$repo/examples/flows/orders-to-csv/flow.yaml" --api "$api" \
  --partner 'Sample Retail' --source partner-drop --destination erp-orders >/dev/null || fail "no flow"

# 3. The traffic: a new order every second, and an ERP that takes each file as soon as it is there.
mkdir "$work/taken"
(
  i=0
  while [ ! -e "$work/stop" ]; do
    n=$(printf '8%05d' "$i")
    sed -e "s/IC000101/IC$n/g" -e "s/PO-0100/PO-$n/" \
      "$repo/examples/flows/orders-to-csv/fixtures/po-0100.edi" >"$work/order"
    chmod 644 "$work/order"
    mv "$work/order" "traffic/partner/out/po-$n.edi"
    echo "PO-$n $(date +%s)" >>"$work/drops"
    i=$((i + 1))
    echo "$i" >"$work/dropped"
    sleep 1
  done
) &
traffic=$!
(
  k=0
  while [ ! -e "$work/stop-erp" ]; do
    for f in traffic/erp/in/*.csv; do
      [ -e "$f" ] || continue
      k=$((k + 1))
      mv "$f" "$work/taken/$k.csv" 2>/dev/null || true
    done
    sleep 0.2
  done
) &
erp=$!
query() {
  docker compose exec -T postgres psql --quiet --tuples-only --no-align --username=libredi --dbname=libredi --command="$1" </dev/null
}
delivered() { query "SELECT count(*) FROM api.messages WHERE direction = 'inbound' AND state = 'delivered'"; }
# Waits until an order dropped from now on is delivered.
flowing() {
  from=$(query "SELECT now()")
  tries=0
  until [ "$(query "SELECT count(*) FROM api.messages WHERE direction = 'inbound' AND state = 'delivered' AND received_at > '$from'")" -gt 0 ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 90 ] || fail "no order goes through $1: $(query "SELECT state || ' ' || count(*) FROM api.messages GROUP BY state" | tr '\n' ' ')"
    sleep 1
  done
}
flowing "before any rotation"

# 4. Each rotation, with the secrets of before kept to look for them in what it prints.
secrets() {
  # The values of .env that are secrets, those of the lists one by one.
  sed -n 's/^[A-Z_]*\(PASSWORD\|SECRET\|PRIVATE_KEYS\|TOKEN\)=\(..*\)$/\2/p' .env | tr ',' '\n' | sed 's/^[0-9]\{4\}-[0-9a-z-]*://'
  cat config/secrets/intake-token first-admin-token
  echo
}
secrets >"$work/secrets"
# The logs so far: those of a container go with it, and a rotation replaces most of them.
keep_logs() { docker compose logs --no-color >>"$work/logs" 2>"$work/logs.error" || fail "the logs cannot be read: $(tail -n 1 "$work/logs.error")"; }
rotations=0
rotation() {
  keep_logs
  rotations=$((rotations + 1))
  log="$work/rotation-$rotations.log"
  # What is rotated, without the paths and the public keys.
  name=""
  for word; do case "$word" in */* | age1*) ;; *) name="$name $word" ;; esac; done
  began=$(date +%s)
  # shellcheck disable=SC2024 # its own log
  scripts/rotate.sh "$@" </dev/null >"$log" 2>&1 || fail "scripts/rotate.sh $* failed"
  secrets >>"$work/secrets"
  echo " $name: $(($(date +%s) - began)) s, $(cat "$work/dropped") orders dropped, $(delivered) delivered"
  flowing "after $*"
}
echo "Changing each secret, with an order every second..."
rotation database-passwords
rotation service-secret
rotation connectors-token

# Killed: no handler runs, and the commands it had started end by themselves. The same command goes on,
# once they have, as it says until then that another rotation is running.
keep_logs
scripts/rotate.sh sealing-keys </dev/null >"$work/rotation-killed.log" 2>&1 &
killed=$!
tries=0
until [ -f .rotation/sealing-keys ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 300 ] || fail "scripts/rotate.sh sealing-keys did not begin"
  sleep 0.1
done
kill -KILL "$killed"
wait "$killed" 2>/dev/null || true
secrets >>"$work/secrets"
flock -w 180 .rotation/lock true || fail "what the rotation had started does not end"
scripts/diagnose.sh --quiet --skip-endpoints >"$work/diagnosis" 2>&1 || true
grep -q 'rotation: stopped before its end: sealing-keys' "$work/diagnosis" ||
  fail "scripts/diagnose.sh does not say that the rotation was stopped"
rotation sealing-keys
rotation sealing-keys --finish --old-keys-kept
rotation sftp-host-keys --prepare
rotation sftp-host-keys --switch
# The key of the backups: a second one, a backup that both open, then the first one goes.
image=$(docker compose config --images postgres | grep postgres | head -n 1)
mkdir "$work/backups"
for key in first second; do
  (umask 077 && docker run --rm --network none --entrypoint age-keygen "$image" 2>/dev/null >"$work/$key.key")
  docker run --rm --interactive --network none --entrypoint age-keygen "$image" -y <"$work/$key.key" >"$work/$key.pub"
  grep '^AGE-SECRET-KEY-' "$work/$key.key" >>"$work/secrets"
done
cp "$work/first.pub" "$work/recipients"
rotation backup-key --recipients "$work/recipients" --add "$work/second.pub"
scripts/backup.sh --recipients "$work/recipients" --out "$work/backups/one" --archive ./data/archive >"$work/backup.log" 2>&1 ||
  { cat "$work/backup.log" >&2; fail "the backup to both keys failed"; }
rotation backup-key --recipients "$work/recipients" --remove "$(cat "$work/first.pub")" --backups "$work/backups"
[ "$(grep '^age1' "$work/recipients")" = "$(cat "$work/second.pub")" ] ||
  fail "the next backups are not encrypted to the second key only"

# 5. Every order is there once, and the installation is whole.
touch "$work/stop"
wait "$traffic" || true
traffic=""
dropped=$(cat "$work/dropped")
tries=0
until [ "$(delivered)" -ge "$dropped" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 120 ] || break
  sleep 1
done
tries=0
while [ "$(find "$work/taken" -name '*.csv' | wc -l)" -lt "$dropped" ] && [ "$tries" -lt 30 ]; do
  tries=$((tries + 1))
  sleep 1
done
sleep 3 # and a file too many, if there is one
touch "$work/stop-erp"
wait "$erp" || true
erp=""
states=$(query "SELECT state || ' ' || count(*) FROM api.messages WHERE direction = 'inbound' GROUP BY state ORDER BY state" | tr '\n' ' ')
echo "  Orders dropped: $dropped. Messages: $states"
[ "$states" = "delivered $dropped " ] || fail "not every order is a message that is delivered"
find "$work/taken" -name '*.csv' -exec cat {} + | tr -d '\r' | awk -F';' '$1 ~ /H$/ { print $4 }' | sort >"$work/orders"
files=$(wc -l <"$work/orders" | tr -d ' ')
unique=$(sort -u "$work/orders" | wc -l | tr -d ' ')
echo "  Files the ERP took: $files, distinct orders among them: $unique"
[ "$files" = "$dropped" ] && [ "$unique" = "$dropped" ] || fail "an order was lost, or delivered twice"
# The file of an order has the time of its delivery, which the move kept.
for f in "$work"/taken/*.csv; do
  echo "$(awk -F';' '$1 ~ /H$/ { sub(/\r$/, "", $4); print $4; exit }' "$f") $(stat -c %Y "$f")"
done | sort >"$work/arrivals"
sort "$work/drops" | join - "$work/arrivals" | awk '{ print $3 - $2, $1 }' | sort -n >"$work/waits"
[ "$(wc -l <"$work/waits" | tr -d ' ')" = "$dropped" ] || fail "the time of every order is not known"
echo "  From the partner's folder to the ERP's: $(tail -n 1 "$work/waits" | cut -d ' ' -f 1) s at most, $(sed -n "$(((dropped + 1) / 2))p" "$work/waits" | cut -d ' ' -f 1) s for half of them"

[ "$(docker compose ps --quiet worker | wc -l | tr -d ' ')" = "$workers" ] || fail "the workers are not as many as before"
grep . "$work/secrets" | sort -u >"$work/known"
# Five passwords and the secret of the api, each before and after, two sealing keys, three tokens.
[ "$(wc -l <"$work/known")" -ge 15 ] || fail "the secrets to look for were not kept"
held=$(grep -lF -f "$work/known" "$work"/rotation-*.log || true)
[ -z "$held" ] || fail "a rotation printed a secret: $held"
keep_logs
leaked=$(grep -cF -f "$work/known" "$work/logs" || true)
[ "$leaked" = 0 ] || fail "$leaked lines of the logs hold a secret"
scripts/diagnose.sh --json >"$work/diagnosis.json" || true
# The backup it never had, the disk of this machine, and the partner that does not exist.
wrong=$(jq -r '.checks[] | select((.status == "fail" or .check == "rotation") and .check != "backups" and .check != "storage" and .check != "endpoint test/retail-sftp") | "\(.check): \(.message)"' \
  "$work/diagnosis.json") || fail "scripts/diagnose.sh --json did not write its document"
[ -z "$wrong" ] || fail "scripts/diagnose.sh found: $wrong"
left=$(find .rotation -mindepth 1 ! -name lock)
[ -z "$left" ] || fail "the rotations left files: $left"
# What is stored opens with the new key: the connection test gets as far as the address of the partner.
jq -e 'any(.checks[]; .check == "endpoint test/retail-sftp" and (.message | test("DNS_FAILED")))' "$work/diagnosis.json" >/dev/null ||
  fail "the stored secret does not open: $(jq -r '.checks[] | select(.check == "endpoint test/retail-sftp") | .message' "$work/diagnosis.json")"

echo "OK: every secret was changed while $dropped orders went through, each received and delivered once"
