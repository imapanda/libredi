#!/bin/sh
# Builds the PostgreSQL image of infra/postgres, starts it with a throw-away password, and checks
# that it accepts connections over TCP, that pgmq was installed by its first start, and that a
# message goes through a queue. The part of scripts/smoke-compose.sh that belongs to the image
# alone, for an architecture that Compose is not run on. Used by CI and by developers.
#
#   scripts/smoke-postgres-image.sh
#
# With LIBREDI_SMOKE_PREBUILT=1, it builds nothing and tests the image libredi/postgres:smoke that is
# already there (images.yml builds it with Buildx, as for scripts/smoke-image.sh).
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
tag="libredi/postgres:smoke"

if [ "${LIBREDI_SMOKE_PREBUILT:-}" = 1 ]; then
  docker image inspect "$tag" >/dev/null
else
  docker build --tag "$tag" "$root/infra/postgres"
fi

# Not a secret: it protects a container that lives for a minute and publishes no port.
password=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
container=$(docker run --detach --security-opt no-new-privileges \
  --env POSTGRES_USER=libredi --env POSTGRES_DB=libredi --env POSTGRES_PASSWORD="$password" "$tag")
trap 'docker rm --force --volumes "$container" >/dev/null' EXIT

# While it initialises the data directory (and runs the pgmq script), the server of the entrypoint
# listens on its socket only: an answer over TCP is the answer of the server that stays.
ready=no
for _ in $(seq 1 45); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]; then
    break
  fi
  if docker exec "$container" pg_isready --host 127.0.0.1 --username=libredi --dbname=libredi \
    >/dev/null 2>&1; then
    ready=yes
    break
  fi
  sleep 2
done
if [ "$ready" != yes ]; then
  echo "postgres: not ready" >&2
  docker logs "$container" >&2
  exit 1
fi

# The licences of the third-party code it holds go with it (#649).
docker cp "$container:/licenses/THIRD_PARTY_LICENSES.txt" - | tar -xOf - | grep -q 'each under its own licence' || {
  echo "postgres: no /licenses/THIRD_PARTY_LICENSES.txt in the image" >&2
  exit 1
}

queued=$(docker exec -i "$container" psql --username=libredi --dbname=libredi \
  --set=ON_ERROR_STOP=1 --tuples-only --no-align --quiet <<'SQL'
select pgmq.create('smoke');
select pgmq.send('smoke', '{"hello": "world"}'::jsonb);
select message ->> 'hello' from pgmq.read('smoke', 30, 1);
select pgmq.drop_queue('smoke');
SQL
) || {
  echo "postgres: the pgmq queue could not be used" >&2
  docker logs "$container" >&2
  exit 1
}
if ! echo "$queued" | grep -qx world; then
  echo "postgres: pgmq did not return the message it was sent: $queued" >&2
  exit 1
fi

echo "postgres: accepts connections, and a message goes through a pgmq queue"
