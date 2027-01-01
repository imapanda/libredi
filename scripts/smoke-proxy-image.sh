#!/bin/sh
# Builds the reverse proxy image of infra/caddy, starts it as compose.yaml does (read-only, no
# capability but NET_BIND_SERVICE) with the Caddyfile of the plain proxy, and checks that it answers
# its health check and stops cleanly on SIGTERM. The part of scripts/smoke-compose.sh that belongs to
# the image alone, for an architecture that Compose is not run on. Used by CI and by developers.
#
#   scripts/smoke-proxy-image.sh
#
# With LIBREDI_SMOKE_PREBUILT=1, it builds nothing and tests the image libredi/proxy:smoke that is
# already there (images.yml builds it with Buildx, as for scripts/smoke-image.sh).
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
tag="libredi/proxy:smoke"

if [ "${LIBREDI_SMOKE_PREBUILT:-}" = 1 ]; then
  docker image inspect "$tag" >/dev/null
else
  docker build --tag "$tag" "$root/infra/caddy"
fi

# The services it routes to do not exist here: it looks them up per request, so it starts without
# them, and its own health check does not need them.
container=$(docker run --detach --read-only --tmpfs /data --tmpfs /config \
  --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
  --volume "$root/infra/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
  --volume "$root/infra/caddy/server.caddy:/etc/caddy/server.caddy:ro" \
  --volume "$root/infra/caddy/routes.caddy:/etc/caddy/routes.caddy:ro" "$tag")
trap 'docker rm --force "$container" >/dev/null' EXIT

ready=no
for _ in $(seq 1 20); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]; then
    break
  fi
  if docker exec "$container" wget --quiet --spider http://127.0.0.1/healthz 2>/dev/null; then
    ready=yes
    break
  fi
  sleep 1
done
if [ "$ready" != yes ]; then
  echo "proxy: does not answer its health check" >&2
  docker logs "$container" >&2
  exit 1
fi

# The licences of the third-party code it holds go with it (#649).
docker cp "$container:/licenses/THIRD_PARTY_LICENSES.txt" - | tar -xOf - | grep -q 'each under its own licence' || {
  echo "proxy: no /licenses/THIRD_PARTY_LICENSES.txt in the image" >&2
  exit 1
}

docker stop --time 15 "$container" >/dev/null
exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$container")
if [ "$exit_code" != 0 ]; then
  echo "proxy: exit code $exit_code after SIGTERM, expected a clean 0" >&2
  docker logs "$container" >&2
  exit 1
fi

echo "proxy: answers its health check read-only, and stops cleanly on SIGTERM"
