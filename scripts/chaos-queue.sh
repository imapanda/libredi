#!/bin/sh
# The chaos test of the queue (#101): worker replicas consume a real PostgreSQL with pgmq (the image
# of infra/postgres, in a container of its own on a free port, removed with its data afterwards)
# while they are killed, stopped, restarted, added and removed at random. Fails if a job is lost,
# applied twice or dead-lettered. See packages/queue/README.md.
#
#   scripts/chaos-queue.sh [--jobs=3000] [--seconds=90]
set -eu

cd "$(dirname "$0")/.."

name="libredi-chaos-$$"
image="libredi-postgres:chaos"
password=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')

cleanup() {
  docker rm --force --volumes "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker build --quiet --tag "$image" infra/postgres >/dev/null
docker run --detach --name "$name" \
  --env POSTGRES_USER=libredi --env POSTGRES_DB=libredi --env POSTGRES_PASSWORD="$password" \
  --publish 127.0.0.1::5432 "$image" >/dev/null

# Ready when the init scripts (pgmq) have run and the server listens on TCP.
tries=0
until docker exec "$name" pg_isready --username=libredi --dbname=libredi --host=127.0.0.1 >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { docker logs "$name" >&2; echo "PostgreSQL did not start" >&2; exit 1; }
  sleep 1
done
port=$(docker port "$name" 5432/tcp | head -n 1 | sed 's/.*://')

# First the tests of the queue that need a real PostgreSQL (a handler stuck in a query).
LIBREDI_TEST_DATABASE_URL="postgres://libredi:$password@127.0.0.1:$port/libredi" \
  pnpm --filter @libredi/queue exec vitest run src/postgres.test.ts

LIBREDI_CHAOS_DATABASE_URL="postgres://libredi:$password@127.0.0.1:$port/libredi" \
  node packages/queue/chaos/chaos.ts "$@"
