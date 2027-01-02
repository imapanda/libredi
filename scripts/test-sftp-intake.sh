#!/bin/sh
# Tests what a partner's upload becomes on the real gateway: SFTPGo, the image of compose.yaml, with
# the limits compose.yaml gives it, its rules, the sweeper's account and the partners' users made by
# scripts/sftp-gateway.sh, in front of the connectors' hook and sweeper
# (services/connectors/internal/sftpgateway/gateway_test.go), and the connection test of a partner's account
# (services/connectors/internal/conntest/gateway_test.go).
#
#   scripts/test-sftp-intake.sh [arguments of go test]
#
# LIBREDI_TEST_GATEWAY_LOAD=full runs its load tests with 200 partners at once and one partner's 10,000
# files (some minutes), rather than the 20 and 300 of the CI.
#
# One container, whose data is in memory. Needs docker, go, node, curl, jq and ssh-keygen. Removes the
# container, whatever happens. Fictitious data only.
set -eu

cd "$(dirname "$0")/.."

name="libredi-sftp-intake-$$"
work=$(mktemp -d)
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker logs --tail 40 "$name" >&2 2>&1 || true; fi
  docker rm --force --volumes "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

image=$(sed -n 's/^ *image: \(drakkan\/sftpgo:.*\)$/\1/p' compose.yaml | head -n 1)
[ -n "$image" ] || { echo "no SFTPGo image in compose.yaml" >&2; exit 1; }
# Its settings are those of compose.yaml, but for where it keeps its users, and its log.
jq --version >/dev/null
sed -n 's/^ *\(SFTPGO_COMMON__[A-Z0-9_]*\|SFTPGO_SFTPD__[A-Z0-9_]*\): *"\{0,1\}\([^"#]*\)"\{0,1\}.*$/\1=\2/p' compose.yaml |
  sed -e 's/\${[A-Z_]*:-\([^}]*\)}/\1/' -e 's/ *$//' >"$work/settings"
grep -q '^SFTPGO_COMMON__UPLOAD_MODE=1$' "$work/settings" || { echo "cannot read the gateway's settings in compose.yaml" >&2; exit 1; }
# The partners of this test share one address, which the gateway's caps for an address would stop: the
# cap in all stays.
sed -i -e 's/^\(SFTPGO_COMMON__MAX_PER_HOST_CONNECTIONS\)=.*/\1=0/' \
  -e 's/^\(SFTPGO_COMMON__RATE_LIMITERS__0__AVERAGE\)=.*/\1=1000/' \
  -e 's/^\(SFTPGO_COMMON__RATE_LIMITERS__0__BURST\)=.*/\1=1000/' "$work/settings"
SFTPGO_ADMIN_PASSWORD=$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')
export SFTPGO_ADMIN_PASSWORD
free_port() { node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"; }
hook_port=$(free_port)
# The memory and the processor of compose.yaml too: what the load tests ask of it must fit in them.
docker run --detach --name "$name" --add-host connectors:host-gateway --env-file "$work/settings" \
  --memory 512m --memory-swap 512m --cpus 1 --pids-limit 1024 \
  --env SFTPGO_DATA_PROVIDER__DRIVER=memory --env SFTPGO_DATA_PROVIDER__CREATE_DEFAULT_ADMIN=true \
  --env SFTPGO_DEFAULT_ADMIN_USERNAME=admin --env SFTPGO_DEFAULT_ADMIN_PASSWORD="$SFTPGO_ADMIN_PASSWORD" \
  --publish 127.0.0.1::2022 --publish 127.0.0.1::8080 "$image" >/dev/null
published() { docker port "$name" "$1" | head -n 1; }
export SFTPGO_API SFTPGO_EXEC="docker exec $name" LIBREDI_CONFIG_PATH="$work/config"
SFTPGO_API="http://$(published 8080)/api/v2"
tries=0
until printf 'user = "admin:%s"\n' "$SFTPGO_ADMIN_PASSWORD" |
  curl --silent --fail --config - --output "$work/token" "$SFTPGO_API/token"; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "SFTPGo did not start" >&2; exit 1; }
  sleep 1
done
printf 'Bearer %s' "$(jq -r .access_token "$work/token")" >"$work/admin"

mkdir -p "$work/config/secrets"
printf 'fictitious-hook-password\n' >"$work/config/secrets/sftpgo-hook-password"
ssh-keygen -q -t ed25519 -N '' -C partner -f "$work/partner"
# What an installation does, each step twice: a step done again changes nothing.
for _ in 1 2; do
  scripts/sftp-gateway.sh rules --hook "http://connectors:$hook_port/hooks/sftpgo/upload" --keep-processed 30 --keep-out 90
  scripts/sftp-gateway.sh sweeper
done
for user in renames fixed-name lost-answer no-overwrite collects apart never-collects gives-up tested; do
  scripts/sftp-gateway.sh user "$user" --key "$work/partner.pub"
done
scripts/sftp-gateway.sh user one-session --key "$work/partner.pub"
scripts/sftp-gateway.sh user one-session --sessions 1
# A quota under what the user holds already: the script says it. The file takes no room (sparse).
scripts/sftp-gateway.sh user full --key "$work/partner.pub" >/dev/null
docker exec "$name" truncate -s 2G /srv/sftpgo/full/in/.processed/1797048895164265382-large.edi
scripts/sftp-gateway.sh user full --quota 1 | grep -q '^full already holds 2.2 GB in 1 files, its whole quota' ||
  { echo "the script does not say that a user holds more than its new quota" >&2; exit 1; }
# A user set up while the sweeper has no account in connectors.json, and acts as it: 1.0.0-rc.1's.
mkdir "$work/config/connectors"
echo '{"sftpGateway": {"sweep": {"url": "http://sftp-gateway:8080"}}}' >"$work/config/connectors/connectors.json"
scripts/sftp-gateway.sh user acted-as --key "$work/partner.pub" >/dev/null
rm "$work/config/connectors/connectors.json"
# A partner whose address is not that of the tests, with a file that waits.
scripts/sftp-gateway.sh user elsewhere --key "$work/partner.pub" --address 198.51.100.10/32
docker exec "$name" sh -c 'echo UNB >/srv/sftpgo/elsewhere/in/.waiting/1797048895164265382-orders.edi'
docker exec "$name" sh -c 'cd /srv/sftpgo/apart && mkdir aside && echo secret >aside/secret.edi &&
  echo UNB >in/.waiting/1797048895164265382-kept.edi'
# Links from two partners' folders to another's file and folder, old enough to be swept.
for user in target links linked-waiting; do
  scripts/sftp-gateway.sh user "$user" --key "$work/partner.pub"
done
docker exec "$name" sh -c 'set -e; cd /srv/sftpgo
  echo UNB >target/in/.waiting/1797048895164265382-orders.edi
  ln -s ../../target/in/.waiting/1797048895164265382-orders.edi links/in/orders.edi
  ln -s ../../../target/in/.waiting/1797048895164265382-orders.edi links/in/.waiting/1797048895164265382-orders.edi
  rmdir linked-waiting/in/.waiting && ln -s ../../target/in/.waiting linked-waiting/in/.waiting
  touch -h -d "2026-12-01 00:00:00" links/in/orders.edi links/in/.waiting/* linked-waiting/in/.waiting'

# The load tests: their busy partners, the folders of the others (whose users the tests make), and a
# partner with a long history.
for user in busy outage disconnects history old-files; do
  scripts/sftp-gateway.sh user "$user" --key "$work/partner.pub"
done
docker exec "$name" sh -c 'set -e; cd /srv/sftpgo
  for i in $(seq 0 199); do
    for p in p q r; do mkdir -p $p$i/in/.processed $p$i/in/.waiting $p$i/in/.rejected $p$i/out; done
  done
  for u in small-disk keeps-times counted; do mkdir -p $u/in/.processed $u/in/.waiting $u/in/.rejected $u/out; done
  (cd old-files/in && touch .processed/2-new.edi &&
    touch -d "2026-01-01 00:00:00" .processed/1-old.edi .waiting/1-old.edi .rejected/1-old.edi old.tmp &&
    cd ../out && touch 2-new.edi && touch -d "2026-01-01 00:00:00" 1-old.edi)
  cd history/in/.processed && seq 1 20000 | sed "s/.*/1797048895164265382-po-&.edi/" | xargs touch'

export LIBREDI_TEST_GATEWAY_SFTP LIBREDI_TEST_GATEWAY_API="${SFTPGO_API%/api/v2}" LIBREDI_TEST_GATEWAY_HOOK="$hook_port" \
  LIBREDI_TEST_GATEWAY_KEY="$work/config/secrets/sftpgo-api-key" LIBREDI_TEST_GATEWAY_ADMIN="$work/admin" \
  LIBREDI_TEST_GATEWAY_SSH="$work/partner"
LIBREDI_TEST_GATEWAY_SFTP=$(published 2022)
cd services/connectors
go test -count=1 -timeout 60m -run 'TestGateway' -p 1 -v "$@" ./internal/sftpgateway/ ./internal/conntest/ >"$work/log" 2>&1 || {
  cat "$work/log"
  exit 1
}
grep -E '^(--- |ok|PASS|FAIL|    gateway_load_test.go)' "$work/log"
# What the gateway took at most, of the limits of compose.yaml.
docker exec "$name" sh -c 'cd /sys/fs/cgroup && [ ! -f pids.peak ] || [ ! -f memory.peak ] ||
  echo "The gateway took $(($(cat memory.peak) / 1048576)) MiB of $(($(cat memory.max) / 1048576)) and $(cat pids.peak) threads of $(cat pids.max) at most."'
# Without the gateway these tests are skipped: here, none may be.
! grep -q '^--- SKIP' "$work/log" || { echo "a test was skipped" >&2; exit 1; }
