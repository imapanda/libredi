#!/bin/sh
# Runs the resilience tests of the connectors (services/connectors/internal/remote,
# resilience_test.go and containers_test.go) against a real SFTP server, OpenSSH in a container,
# behind Toxiproxy, which cuts and slows the network on demand:
#
# - a partition (Toxiproxy's timeout toxic: every byte dropped, the connections left open)
#   before the connection, after it, in the middle of a download and of an upload: each ends
#   within the endpoint's timeout, delivers nothing, and leaves no goroutine stuck;
# - a server slower than the poll's timeout;
# - a host key that is not the pinned one: the poller stops;
# - a folder of 10,000 files: each poll takes 500 of them, in bounded time and memory;
# - one of 60,000, more than a listing may hold: its first files are taken all the same.
#
# The same tests run in memory, in front of the SFTP and FTPS servers of the Go tests, with
# `go test ./...`.
#
#   scripts/test-connectors-resilience.sh
#
# Needs docker. Go runs in the golang image of the Dockerfile. Removes its containers and its
# network, whatever happens. Fictitious data only.
set -eu

cd "$(dirname "$0")/.."

sftp_image="atmoz/sftp:alpine@sha256:20b882ac9063f3e27f7598cabb5e06d1451ca6b9ca89de0a33e845d4686c2023"
toxiproxy_image="ghcr.io/shopify/toxiproxy:2.12.0@sha256:9378ed52a28bc50edc1350f936f518f31fa95f0d15917d6eb40b8e376d1a214e"
go_image=$(sed -n 's/^FROM \(golang:[^ ]*\).*/\1/p' services/connectors/Dockerfile | head -n 1)

run="libredi-resilience-$$"
log=$(mktemp)
net=$run-net
password=$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker logs --tail 30 "$run-sftp" 2>&1 | tail -n 30 >&2 || true; fi
  docker rm --force --volumes "$run-sftp" "$run-toxiproxy" "$run-go" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -f "$log"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker network create "$net" >/dev/null
# The user edi, chrooted in its home, with a folder "in" it may write.
docker run --detach --name "$run-sftp" --network "$net" --network-alias sftp "$sftp_image" "edi:$password:::in" >/dev/null
docker run --detach --name "$run-toxiproxy" --network "$net" --network-alias toxiproxy "$toxiproxy_image" >/dev/null

tries=0
until docker exec "$run-sftp" sh -c 'test -s /etc/ssh/ssh_host_ed25519_key.pub && pgrep -x sshd' >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "the SFTP server did not start" >&2; exit 1; }
  sleep 1
done
fingerprint=$(docker exec "$run-sftp" ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | cut -d ' ' -f 2)

# A folder of 10,000 small files and one of 60,000, made on the server's disk.
docker exec "$run-sftp" sh -c '
  fill() {
    mkdir -p "/home/edi/in/$1" && cd "/home/edi/in/$1" &&
    i=0; while [ $i -lt "$2" ]; do printf "UNB+UNOA:3+SENDER+RECEIVER+%05d'"'"'" $i > "po-$(printf %05d $i).edi"; i=$((i + 1)); done
  }
  fill big 10000 && fill huge 60000 && chown -R edi /home/edi/in'

# The proxy in front of the server, set up from a container of the network: Toxiproxy's API
# listens on 8474, the proxy on 2222.
docker run --rm --network "$net" "$go_image" sh -c '
  for i in $(seq 1 30); do wget -q -O /dev/null http://toxiproxy:8474/version && break; sleep 1; done
  wget -q -O - --post-data "{\"name\":\"sftp\",\"listen\":\"0.0.0.0:2222\",\"upstream\":\"sftp:22\"}" \
    --header "Content-Type: application/json" http://toxiproxy:8474/proxies' >/dev/null

status=0
# Passed to the tests by name. The SFTP container takes it as an argument, so it shows in
# docker inspect while the run lasts: random, fictitious, and gone with the container.
export LIBREDI_TEST_SFTP_PASSWORD="$password"
docker run --rm --name "$run-go" --network "$net" \
  -v "$PWD":/repo:ro -w /repo/services/connectors \
  -e LIBREDI_TEST_TOXIPROXY=http://toxiproxy:8474 \
  -e LIBREDI_TEST_SFTP_HOST=toxiproxy -e LIBREDI_TEST_SFTP_PORT=2222 \
  -e LIBREDI_TEST_TOXIPROXY_UPSTREAM_HOST=sftp -e LIBREDI_TEST_TOXIPROXY_UPSTREAM_PORT=22 \
  -e LIBREDI_TEST_SFTP_PASSWORD -e LIBREDI_TEST_SFTP_FINGERPRINT="$fingerprint" \
  -e GOCACHE=/tmp/gocache -e GOMODCACHE=/tmp/gomod \
  "$go_image" go test -count=1 -timeout 600s -v \
  -run 'NetworkGoesAway|SlowServer|ChangedHostKey|RealFolder' ./internal/remote/ >"$log" 2>&1 || status=$?
grep -E '^(=== RUN|--- |PASS|FAIL|ok)|_test.go' "$log" || cat "$log"
exit "$status"
