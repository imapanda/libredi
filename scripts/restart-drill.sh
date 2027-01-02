#!/bin/sh
# The restart drill: two replicas of the api and two of the worker, restarted one after the other
# with SIGTERM while files come in, on a real PostgreSQL (the image of infra/postgres, in a container
# of its own on a free port, removed with its data afterwards). Fails if a file is lost, recorded or
# mapped twice, or its delivery asked twice, or if a service does not stop by itself. See
# docs/operations.md, "Stopping and starting", and e2e/restart-drill.mts.
#
#   scripts/restart-drill.sh            (LIBREDI_DRILL_FILES=240 LIBREDI_DRILL_ROUNDS=2 by default)
#
# scripts/overload-drill.sh runs e2e/overload-drill.mts on the same database.
set -eu

drill="${1:-restart}"

cd "$(dirname "$0")/.."

name="libredi-$drill-drill-$$"
image="libredi-postgres:drill"
password=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')

cleanup() {
  docker rm --force --volumes "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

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

LIBREDI_DRILL_DATABASE_URL="postgres://libredi:$password@127.0.0.1:$port/libredi" \
  node "e2e/$drill-drill.mts"
