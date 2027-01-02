#!/bin/sh
# Tests what a partner's upload becomes on the real gateway: SFTPGo, the image of compose.yaml, with
# the limits compose.yaml gives it, its rules, the sweeper's account and the partners' users made by
# scripts/sftp-gateway.sh, in front of the connectors' hook and sweeper
# (services/connectors/internal/sftpgateway/gateway_test.go).
#
#   scripts/test-sftp-intake.sh [arguments of go test]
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
SFTPGO_ADMIN_PASSWORD=$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')
export SFTPGO_ADMIN_PASSWORD
free_port() { node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"; }
hook_port=$(free_port)
docker run --detach --name "$name" --add-host connectors:host-gateway --env-file "$work/settings" \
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
  scripts/sftp-gateway.sh rules --hook "http://connectors:$hook_port/hooks/sftpgo/upload"
  scripts/sftp-gateway.sh sweeper
done
for user in renames fixed-name lost-answer no-overwrite; do
  scripts/sftp-gateway.sh user "$user" --key "$work/partner.pub"
done
scripts/sftp-gateway.sh user one-session --key "$work/partner.pub"
scripts/sftp-gateway.sh user one-session --sessions 1
# A partner whose address is not that of the tests, with a file that waits.
scripts/sftp-gateway.sh user elsewhere --key "$work/partner.pub" --address 198.51.100.10/32
docker exec "$name" sh -c 'echo UNB >/srv/sftpgo/elsewhere/in/.waiting/1797048895164265382-orders.edi'
docker exec "$name" sh -c 'echo secret >/srv/sftpgo/renames/out/secret.edi'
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

export LIBREDI_TEST_GATEWAY_SFTP LIBREDI_TEST_GATEWAY_API="${SFTPGO_API%/api/v2}" LIBREDI_TEST_GATEWAY_HOOK="$hook_port" \
  LIBREDI_TEST_GATEWAY_KEY="$work/config/secrets/sftpgo-api-key" LIBREDI_TEST_GATEWAY_ADMIN="$work/admin" \
  LIBREDI_TEST_GATEWAY_SSH="$work/partner"
LIBREDI_TEST_GATEWAY_SFTP=$(published 2022)
cd services/connectors
go test -count=1 -timeout 15m -run 'TestGateway' -v "$@" ./internal/sftpgateway/ >"$work/log" 2>&1 || {
  cat "$work/log"
  exit 1
}
grep -E '^(--- |ok|PASS|FAIL)' "$work/log"
# Without the gateway these tests are skipped: here, none may be.
! grep -q '^--- SKIP' "$work/log" || { echo "a test was skipped" >&2; exit 1; }
