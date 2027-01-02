#!/bin/sh
# Tests scripts/install.sh on a fresh machine: a throw-away Docker-in-Docker container, with nothing
# but Docker Engine, Compose and this checkout (read-only, at /src). Used by CI (install.yml) and by
# developers; it needs Docker and the right to run a privileged container.
#
#   scripts/test-install.sh                       installs this checkout, building its images
#   scripts/test-install.sh --version vX.Y.Z      installs that release with its published images
#   scripts/test-install.sh --images <tag>        installs this checkout with the published images
#                                                 of that tag (edge, sha-<commit>)
#   scripts/test-install.sh --upgrade-from <vX.Y.Z | tag> [--version vX.Y.Z | --images <tag>]
#       instead: installs that release (vX.Y.Z), or this checkout with the published images of a
#       tag, adds a partner, then upgrades it (install.sh --upgrade) to the release of --version,
#       the images of --images, or images built from this checkout, and checks that the partner
#       and a checked backup are there after; then goes back to it as docs/upgrades.md says
#       ("Rolling back"), and checks that what came before the upgrade is there, and that what came
#       after is in the database set aside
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
upgrade_from=""
usage="usage: scripts/test-install.sh [--version vX.Y.Z | --images <tag>] [--upgrade-from <tag>]"

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version=${2:?$usage}; shift 2 ;;
    --images) images=${2:?$usage}; shift 2 ;;
    --upgrade-from) upgrade_from=${2:?$usage}; shift 2 ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
done
[ -z "$upgrade_from" ] || { [ "$upgrade_from" != "$images" ] && [ "$upgrade_from" != "$version" ]; } ||
  { echo "test-install: --upgrade-from names what it upgrades to: nothing to upgrade" >&2; exit 2; }
# They go into a command line of the test machine: letters, digits, '.', '_' and '-' only.
for value in "$version" "$images" "$upgrade_from"; do
  case "$value" in
    *[!0-9A-Za-z._-]* | -*) echo "test-install: '$value' is not a version or a tag" >&2; exit 2 ;;
  esac
done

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
# The same, but says whether install.sh passed instead of failing the test.
try_install() {
  rm -f "$out.status"
  {
    if docker exec "$vm" sh -c "sh /src/scripts/install.sh $* 2>&1"; then
      echo 0 >"$out.status"
    else
      echo "$?" >"$out.status"
    fi
  } | tee -a "$out"
  [ "$(cat "$out.status" 2>/dev/null)" = 0 ]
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

# The upgrade, on this fresh machine: the images of before, a partner, then the upgrade.
if [ -n "$upgrade_from" ]; then
  echo "--- install $upgrade_from, then put a partner in"
  case "$upgrade_from" in
    v[0-9]*) run_install --version "$upgrade_from" --dir /root/libredi --port 8080 ;;
    *) run_install --source /src --images "$upgrade_from" --dir /root/libredi --port 8080 ;;
  esac
  # shellcheck disable=SC2016 # expanded on the test machine
  code=$(on_vm 'printf "Authorization: Bearer %s\n" "$(cat /root/libredi/first-admin-token)" >/tmp/h &&
    curl --silent --output /tmp/partner.json --write-out "%{http_code}" --header @/tmp/h \
      --header "content-type: application/json" --data "{\"name\":\"Before the upgrade\"}" \
      http://127.0.0.1:8080/api/environments/test/partners')
  [ "$code" = 201 ] || { on_vm 'cat /tmp/partner.json' >&2; fail "adding a partner before the upgrade answered $code"; }
  echo "--- an upgrade whose backup fails: nothing is migrated, the old version runs again"
  on_vm 'echo "not an age key" >/tmp/bad-recipients'
  # shellcheck disable=SC2086
  if try_install $options --upgrade --backup-recipients /tmp/bad-recipients; then
    fail "an upgrade whose backup cannot be taken went on"
  fi
  running=$(on_vm 'cd /root/libredi && docker compose ps --format "{{.Service}} {{.Image}}" api worker connectors')
  echo "$running"
  # The images of the release vX.Y.Z have the tag X.Y.Z.
  [ "$(echo "$running" | grep -cF -e ":${upgrade_from#v}")" = 3 ] ||
    fail "the services of $upgrade_from did not start again after the failed backup"
  # Started again, not waited for: the api answers after a moment.
  # shellcheck disable=SC2016
  on_vm 'tries=0
    until curl --silent --fail --header @/tmp/h "http://127.0.0.1:8080/api/environments/test/partners" |
      grep -q "Before the upgrade"; do
      tries=$((tries + 1))
      [ "$tries" -lt 60 ] || exit 1
      sleep 1
    done' || fail "the partner is gone after the failed backup"
  echo "--- upgrade to $options"
  # shellcheck disable=SC2086
  run_install $options --upgrade --backup-plaintext
  on_vm 'cd /root/libredi && docker compose ps --format "{{.Service}}: {{.State}} {{.Health}}"'
  on_vm 'curl --silent --fail --header @/tmp/h "http://127.0.0.1:8080/api/environments/test/partners" |
    grep -q "Before the upgrade"' || fail "the partner of before the upgrade is gone"
  on_vm 'cd /root/libredi && grep -q "^state=complete$" .libredi-install && ! grep -q "^previous=" .libredi-install' ||
    fail "the upgrade did not complete"
  # shellcheck disable=SC2016
  on_vm 'ls -d /root/libredi/backups/before-*/ && test -n "$(ls -A /root/libredi/backups/before-*/)"' ||
    fail "no backup was taken before the upgrade"
  on_vm 'cd /root/libredi && docker compose logs migrate 2>&1 | tail -n 5'

  echo "--- back to $upgrade_from"
  # shellcheck disable=SC2016 # expanded on the test machine
  code=$(on_vm 'curl --silent --output /tmp/partner.json --write-out "%{http_code}" --header @/tmp/h \
      --header "content-type: application/json" --data "{\"name\":\"After the upgrade\"}" \
      http://127.0.0.1:8080/api/environments/test/partners')
  [ "$code" = 201 ] || { on_vm 'cat /tmp/partner.json' >&2; fail "adding a partner after the upgrade answered $code"; }
  case "$upgrade_from" in
    v[0-9]*) back="--version $upgrade_from --dir /root/libredi --port 8080" ;;
    *) back="--source /src --images $upgrade_from --dir /root/libredi --port 8080" ;;
  esac
  migrations() {
    on_vm 'cd /root/libredi && docker compose exec -T postgres psql --username=libredi --dbname=libredi \
      --tuples-only --no-align --command="select max(version) from libredi_migrations.applied"'
  }
  migrated=$(migrations)
  # A release brings its own migrations; the files of this checkout are the same for two tags.
  case "$upgrade_from" in
    v[0-9]*)
      # shellcheck disable=SC2086
      if try_install $back --upgrade --allow-downgrade --backup-plaintext; then
        fail "$upgrade_from started on the database of the newer version"
      fi
      grep -q "the database has the migration $migrated" "$out" ||
        fail "install.sh did not say that the database is the newer version's"
      ;;
  esac
  # shellcheck disable=SC2016
  on_vm 'cd /root/libredi && docker compose stop api worker connectors >/dev/null 2>&1 &&
    sh scripts/restore.sh "$(ls -d backups/before-*/ | tail -n 1)" --unsigned --no-config --keep-numbering --yes' ||
    fail "the backup of before the upgrade does not restore"
  # shellcheck disable=SC2086
  run_install $back --upgrade --allow-downgrade --backup-plaintext
  partners=$(on_vm 'curl --silent --fail --header @/tmp/h "http://127.0.0.1:8080/api/environments/test/partners"')
  case "$partners" in
    *"After the upgrade"*) fail "the restored database has what came after the backup" ;;
    *"Before the upgrade"*) ;;
    *) fail "the partner of before the upgrade is gone after the rollback" ;;
  esac
  running=$(on_vm 'cd /root/libredi && docker compose ps --format "{{.Service}} {{.Image}}" api worker connectors')
  [ "$(echo "$running" | grep -cF -e ":${upgrade_from#v}")" = 3 ] ||
    fail "the services of $upgrade_from do not run after the rollback: $running"
  # shellcheck disable=SC2016
  on_vm 'cd /root/libredi && aside=$(docker compose exec -T postgres psql --username=libredi --dbname=postgres \
      --tuples-only --no-align --command="select datname from pg_database where datname like '"'libredi_before_%'"'") &&
    docker compose exec -T postgres psql --username=libredi --dbname="$aside" --tuples-only --no-align \
      --command="select name from api.partners"' | grep -q "After the upgrade" ||
    fail "what came after the backup is not in the database set aside"
  on_vm 'cd /root/libredi && docker compose down --volumes >/dev/null 2>&1'
  echo "test-install: upgraded from $upgrade_from to $options, with its data and a checked backup, and back (migration $migrated to the one of $upgrade_from)"
  exit 0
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
secrets=$(on_vm 'cd /root/libredi && { sed -nE "s/^[A-Z_]*(PASSWORD|TOKEN|SECRET|KEYS?)=//p" .env; cat first-admin-token; } | grep -v "^$"')
[ -n "$secrets" ] || fail "found no secret in .env to look for"
for secret in $secrets; do
  if grep -qF -e "$secret" "$out"; then
    fail "a secret of .env or the admin token was printed"
  fi
done

on_vm 'cd /root/libredi && docker compose down --volumes >/dev/null 2>&1'
echo "test-install: installed, healthy, idempotent, and no secret printed"
