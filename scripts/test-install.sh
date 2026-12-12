#!/bin/sh
# Tests scripts/install.sh on a fresh machine: a throw-away Docker-in-Docker container, with nothing
# but Docker Engine, Compose and this checkout (read-only, at /src). Used by CI (install.yml) and by
# developers; it needs Docker and the right to run a privileged container.
#
#   scripts/test-install.sh                       installs this checkout, building its images
#   scripts/test-install.sh --version vX.Y.Z      installs that release with its published images
#   scripts/test-install.sh --images <tag>        installs this checkout with the published images
#                                                 of that tag (edge, sha-<commit>)
#
# It installs, checks that the stack is healthy and that the first admin token works, runs the
# install again and checks that nothing changed (.env, the token), checks that a dry run changes
# nothing, and that no password or token of .env appeared in what the script printed. Then it
# removes the container and everything in it. GHCR_TOKEN (and GHCR_USER) log the machine in to
# GitHub Container Registry first, for images whose package is still private.
set -eu

# docker:29-dind, by digest: Dependabot does not see it here, update it by hand.
DIND_IMAGE=docker:29.10.2-dind@sha256:4dda1d83098d4c558ba4699e172b396c85b8c1f93e2f7bd8ad58ab266d902b34
root=$(cd "$(dirname "$0")/.." && pwd)
vm=libredi-test-install-$$
version=""
images=""
usage="usage: scripts/test-install.sh [--version vX.Y.Z | --images <tag>]"

case "${1:-}" in
  "") ;;
  --version) version=${2:?$usage} ;;
  --images) images=${2:?$usage} ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
# They go into a command line of the test machine: letters, digits, '.', '_' and '-' only.
case "$version$images" in
  *[!0-9A-Za-z._-]* | -*) echo "test-install: '$version$images' is not a version or a tag" >&2; exit 2 ;;
esac

fail() {
  echo "test-install: $*" >&2
  exit 1
}
on_vm() { docker exec "$vm" sh -c "$1"; }
out=$(mktemp)
# Runs install.sh on the machine with these options, shows what it prints and keeps it in $out.
run_install() {
  rm -f "$out.status"
  # The status is written whether the run passes or fails: a stale one cannot pass a failed run.
  {
    if docker exec "$vm" sh -c "sh /src/scripts/install.sh $* 2>&1"; then
      echo 0 >"$out.status"
    else
      echo "$?" >"$out.status"
    fi
  } | tee -a "$out"
  [ "$(cat "$out.status" 2>/dev/null)" = 0 ] || fail "install.sh $* failed"
}
# What the second run and the dry run must leave as it was. busybox has no sha256sum --quiet.
unchanged() {
  on_vm 'cd /root/libredi && sha256sum -c /root/sums >/dev/null' || fail "$1 changed .env or the token"
}

trap 'docker rm --force --volumes "$vm" >/dev/null 2>&1 || true; rm -f "$out" "$out.status"' EXIT
trap 'exit 130' INT TERM HUP
docker run --detach --privileged --name "$vm" --volume "$root:/src:ro" "$DIND_IMAGE" >/dev/null
ready=no
for _ in $(seq 1 60); do
  if docker exec "$vm" docker info >/dev/null 2>&1; then ready=yes; break; fi
  sleep 1
done
[ "$ready" = yes ] || fail "the Docker engine of the test machine did not start"
# curl is the one tool the script needs that the image of Docker lacks.
on_vm 'command -v curl >/dev/null || apk add --no-cache curl >/dev/null'
if [ -n "${GHCR_TOKEN:-}" ]; then
  printf '%s' "$GHCR_TOKEN" |
    docker exec -i "$vm" docker login ghcr.io --username "${GHCR_USER:-libredi}" --password-stdin >/dev/null
fi

if [ -n "$version" ]; then
  options="--version $version --dir /root/libredi --port 8080"
elif [ -n "$images" ]; then
  options="--source /src --images $images --dir /root/libredi --port 8080"
else
  options="--source /src --build --dir /root/libredi --port 8080"
fi

echo "--- install"
# shellcheck disable=SC2086 # the options are words
run_install $options
on_vm 'cd /root/libredi && docker compose ps --format "{{.Service}}: {{.State}} {{.Health}}"'
modes=$(on_vm 'cd /root/libredi && stat -c "%a" .env first-admin-token | tr "\n" " "')
[ "$modes" = "600 600 " ] || fail ".env or first-admin-token can be read by others ($modes)"

echo "--- the first admin token works"
# shellcheck disable=SC2016 # expanded on the test machine
code=$(on_vm 'printf "Authorization: Bearer %s\n" "$(cat /root/libredi/first-admin-token)" >/tmp/h &&
  curl --silent --output /dev/null --write-out "%{http_code}" --header @/tmp/h http://127.0.0.1:8080/api/tokens')
[ "$code" = 200 ] || fail "GET /api/tokens with the first admin token answered $code"

echo "--- install again: nothing changes"
on_vm 'cd /root/libredi && sha256sum .env first-admin-token >/root/sums'
# shellcheck disable=SC2086
run_install $options
unchanged "the second install"

echo "--- a dry run changes nothing"
# shellcheck disable=SC2086
run_install $options --domain edi.example.org --sftp --dry-run
unchanged "the dry run"

echo "--- no secret was printed"
secrets=$(on_vm 'cd /root/libredi && { sed -nE "s/^[A-Z_]*(PASSWORD|TOKEN|SECRET|KEY)=//p" .env; cat first-admin-token; } | grep -v "^$"')
[ -n "$secrets" ] || fail "found no secret in .env to look for"
for secret in $secrets; do
  if grep -qF -e "$secret" "$out"; then
    fail "a secret of .env or the admin token was printed"
  fi
done

on_vm 'cd /root/libredi && docker compose down --volumes >/dev/null 2>&1'
echo "test-install: installed, healthy, idempotent, and no secret printed"
