#!/bin/sh
# Runs the tests of packages/archive with an S3 server: S3Mock (Adobe, Apache-2.0), a server that
# speaks the S3 API, in a container of its own on a free port, removed afterwards. The filesystem
# driver is tested without it; both drivers pass the same suite.
#
#   scripts/test-archive.sh
set -eu

cd "$(dirname "$0")/.."

name="libredi-archive-test-$$"
image="adobe/s3mock:5.2.3@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92"

cleanup() {
  docker rm --force --volumes "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --detach --name "$name" --env COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=libredi \
  --publish 127.0.0.1::9090 "$image" >/dev/null
port=$(docker port "$name" 9090/tcp | head -n 1 | sed 's/.*://')

# Ready when the bucket answers.
tries=0
until curl --silent --fail --output /dev/null "http://127.0.0.1:$port/libredi"; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { docker logs "$name" >&2; echo "S3Mock did not start" >&2; exit 1; }
  sleep 1
done

LIBREDI_TEST_S3_ENDPOINT="http://127.0.0.1:$port" pnpm --filter @libredi/archive test
