#!/bin/sh
# Installs Libredi on a fresh Linux server, with Docker Compose: checks what it needs, gets the
# code, creates .env, builds and starts the stack, and checks that it answers.
#
#   sh install.sh [--dir <folder>] [--version <tag or branch>] [--port <port>] [--check]
#
# --check only checks the prerequisites. Nothing is installed system-wide and nothing runs as
# root: install Docker first, and run this as a user allowed to use it. See docs/install.md.
set -eu

repository="https://github.com/imapanda/libredi.git"
dir="$HOME/libredi"
version=""
port=""
check_only=""

usage() {
  echo "Usage: sh install.sh [--dir <folder>] [--version <tag or branch>] [--port <port>] [--check]" >&2
  exit 2
}
fail() {
  echo "install: $*" >&2
  exit 1
}
step() {
  echo "==> $*"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || usage; dir=$2; shift 2 ;;
    --version) [ $# -ge 2 ] || usage; version=$2; shift 2 ;;
    --port) [ $# -ge 2 ] || usage; port=$2; shift 2 ;;
    --check) check_only=1; shift ;;
    -h | --help) usage ;;
    *) echo "install: unknown argument $1" >&2; usage ;;
  esac
done

if [ -n "$port" ]; then
  case "$port" in
    '' | *[!0-9]*) fail "--port expects a number, not $port" ;;
  esac
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || fail "--port must be between 1 and 65535"
fi

# 1. Prerequisites.
step "Checking the prerequisites"
[ "$(uname -s)" = Linux ] || fail "this script installs on Linux; see docs/development.md for other systems"
case "$(uname -m)" in
  x86_64 | amd64 | aarch64 | arm64) ;;
  *) fail "unsupported processor $(uname -m): Libredi is built for amd64 and arm64" ;;
esac
for tool in git curl docker; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is missing: install it first"
done
docker_version=$(docker version --format '{{.Server.Version}}' 2>/dev/null) ||
  fail "cannot talk to Docker: is it running, and may this user use it (group docker)?"
docker_major=${docker_version%%.*}
case "$docker_major" in
  '' | *[!0-9]*) fail "cannot read the version of Docker: $docker_version" ;;
esac
[ "$docker_major" -ge 28 ] ||
  fail "Docker $docker_version is too old: Libredi needs Docker Engine 28 or later"
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is missing (docker compose)"
echo "Linux $(uname -m), Docker $docker_version, $(docker compose version --short 2>/dev/null || echo 'Compose v2')"
if [ -n "$check_only" ]; then
  echo "Everything Libredi needs is here."
  exit 0
fi

# 2. The code.
[ ! -e "$dir" ] || fail "$dir already exists: choose another --dir, or upgrade it (docs/upgrades.md)"
if [ -z "$version" ]; then
  # The latest release, or main while there is none.
  version=$(git ls-remote --tags --refs --sort=-v:refname "$repository" 'v*' 2>/dev/null |
    head -n 1 | sed 's#.*refs/tags/##')
  [ -n "$version" ] || version=main
fi
step "Getting Libredi $version into $dir"
git clone --quiet --depth 1 --branch "$version" "$repository" "$dir" ||
  fail "cannot get version $version of $repository"
cd "$dir"

# 3. Configuration.
step "Creating .env"
scripts/init-env.sh
if [ -n "$port" ]; then
  sed "s/^LIBREDI_PORT=.*/LIBREDI_PORT=$port/" .env >.env.new && mv .env.new .env
fi
chmod 600 .env

# 4. Start.
step "Building and starting the stack (the first build takes several minutes)"
docker compose up --build --detach --wait --wait-timeout 600 ||
  fail "the stack did not start: docker compose logs, in $dir, says why"
listen=$(sed -n 's/^LIBREDI_PORT=//p' .env)
curl --fail --silent --show-error --max-time 10 "http://127.0.0.1:${listen:-8080}/api/healthz" >/dev/null ||
  fail "the stack started but the API does not answer on port ${listen:-8080}"

cat <<EOF

Libredi $version is running in $dir, on http://127.0.0.1:${listen:-8080} (this machine only).
Next:
  - keep a copy of $dir/.env: it holds the database password;
  - back up with scripts/backup.sh (docs/backup.md);
  - to reach it from elsewhere, put a proxy with TLS in front (docs/install.md).
EOF
