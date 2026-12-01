#!/bin/sh
# Runs the archive conformance suite against a real S3-compatible server: Versity S3 Gateway
# (versitygw, Apache-2.0) on its POSIX backend, in a container of its own on a free port, removed
# afterwards. The test uses the AWS SDK v3 `S3` client, as production does.
#
# Why versitygw: it honours `If-None-Match: *` (412, and one winner among concurrent writers) and
# `x-amz-checksum-sha256` (400 BadDigest), which the archive relies on. S3Mock ignores the first;
# MinIO publishes no image any more.
#
#   scripts/test-archive-s3.sh
set -eu

cd "$(dirname "$0")/.."

name="libredi-archive-s3-$$"
image="versity/versitygw:v1.10.0@sha256:89cad13cc981986ee284cbafea4613f9533ce6fd5f37a2c96c4c4fb8adb3a316"
access_key=libredi
secret_key=libredi-secret

cleanup() {
  docker rm --force --volumes "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --detach --name "$name" \
  --env ROOT_ACCESS_KEY="$access_key" --env ROOT_SECRET_KEY="$secret_key" \
  --tmpfs /data --publish 127.0.0.1::7070 "$image" posix /data >/dev/null
port=$(docker port "$name" 7070/tcp | head -n 1 | sed 's/.*://')

# Ready when it answers HTTP at all (403 without a signature is fine).
tries=0
until curl --silent --output /dev/null "http://127.0.0.1:$port/"; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { docker logs "$name" >&2; echo "versitygw did not start" >&2; exit 1; }
  sleep 1
done
LIBREDI_TEST_S3_ENDPOINT="http://127.0.0.1:$port" \
  LIBREDI_TEST_S3_ACCESS_KEY="$access_key" LIBREDI_TEST_S3_SECRET_KEY="$secret_key" \
  pnpm --filter @libredi/archive exec vitest run src/s3-server.test.ts
