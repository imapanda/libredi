#!/bin/sh
# Builds the image of one service, runs it locked down, and checks that it becomes healthy,
# does not run as root and stops cleanly on SIGTERM. Used by CI and by developers.
#
#   scripts/smoke-image.sh api|worker|translator|mcp|web|connectors
#
# With LIBREDI_SMOKE_PREBUILT=1, it builds nothing and tests the image libredi/<service>:smoke that is
# already there: images.yml builds it with Buildx, so that what it publishes is what was tested.
set -eu

service=${1:?usage: scripts/smoke-image.sh api|worker|translator|mcp|web|connectors}
root=$(cd "$(dirname "$0")/.." && pwd)
tag="libredi/$service:smoke"

case "$service" in
  connectors | api | worker | translator | mcp | web) ;;
  *)
    echo "unknown service: $service" >&2
    exit 2
    ;;
esac
if [ "${LIBREDI_SMOKE_PREBUILT:-}" = 1 ]; then
  docker image inspect "$tag" >/dev/null
elif [ "$service" = connectors ]; then
  docker build --tag "$tag" "$root/services/connectors"
else
  docker build --tag "$tag" --file "$root/services/$service/Dockerfile" "$root"
fi

user=$(docker inspect --format '{{.Config.User}}' "$tag")
case "$user" in
  "" | 0 | 0:* | root | root:*)
    echo "$service: the image runs as root (USER='$user')" >&2
    exit 1
    ;;
esac

# What a service cannot be ready without: its health check asks /readyz.
set --
if [ "$service" = translator ]; then
  set -- --tmpfs /var/lib/libredi/archive:uid=1000,gid=1000 --env ARCHIVE_DIR=/var/lib/libredi/archive
fi
container=$(docker run --detach --read-only --cap-drop ALL \
  --security-opt no-new-privileges "$@" "$tag")
trap 'docker rm --force "$container" >/dev/null' EXIT

status=starting
for _ in $(seq 1 30); do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$container")
  if [ "$status" = healthy ] || [ "$status" = unhealthy ]; then
    break
  fi
  sleep 2
done
if [ "$status" != healthy ]; then
  echo "$service: not healthy (status: $status)" >&2
  docker logs "$container" >&2
  exit 1
fi

# The licences of the third-party code it holds go with it (#649).
docker cp "$container:/licenses/THIRD_PARTY_LICENSES.txt" - | tar -xOf - | grep -q 'each under its own licence' || {
  echo "$service: no /licenses/THIRD_PARTY_LICENSES.txt in the image" >&2
  exit 1
}

# The console serves its own, which its page links. Any other path answers the page itself.
if [ "$service" = web ]; then
  docker exec "$container" node -e 'fetch("http://127.0.0.1:" + process.env.PORT + "/THIRD_PARTY_LICENSES.txt")
    .then((answer) => answer.text())
    .then((text) => process.exit(text.includes("each under its own licence") ? 0 : 1))' || {
    echo "web: /THIRD_PARTY_LICENSES.txt is not served" >&2
    exit 1
  }
fi

docker stop --time 15 "$container" >/dev/null
exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$container")
if [ "$exit_code" != 0 ]; then
  echo "$service: exit code $exit_code after SIGTERM, expected a clean 0" >&2
  docker logs "$container" >&2
  exit 1
fi

echo "$service: healthy, runs as '$user', stops cleanly on SIGTERM"
