#!/bin/sh
# Runs the tests of packages/db, the worker and the api against a real PostgreSQL, and compares the
# model of PostgreSQL of packages/simulation with it: the image of infra/postgres (with pgmq), in a
# container of its own on a free port, removed with its data afterwards.
#
#   scripts/test-database.sh
set -eu

cd "$(dirname "$0")/.."

name="libredi-db-test-$$"
image="libredi-postgres:db-test"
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

LIBREDI_TEST_DATABASE_URL="postgres://libredi:$password@127.0.0.1:$port/libredi"
export LIBREDI_TEST_DATABASE_URL
pnpm --filter @libredi/db --filter @libredi/worker --filter @libredi/api test
pnpm --filter @libredi/simulation test:database
