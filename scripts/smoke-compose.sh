#!/bin/sh
# Starts the whole stack with three workers and checks the acceptance criteria:
# everything healthy, no service port on the host, routes through the proxy, network
# isolation, pgmq working, the services on PostgreSQL with their login roles, an encrypted backup
# checked and restored, and no secret of the run in any log.
# Runs in its own Compose project, so it never touches a developer's data.
#
#   scripts/smoke-compose.sh            (WORKERS=5 LIBREDI_PORT=18081 to change the defaults)
set -eu

cd "$(dirname "$0")/.."

export COMPOSE_PROJECT_NAME=libredi-smoke
export LIBREDI_PORT="${LIBREDI_PORT:-18080}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}"
# The SFTP gateway (SFTPGo) is behind the "sftp" profile: the smoke test starts it too.
export COMPOSE_PROFILES=sftp
export LIBREDI_SFTP_PORT="${LIBREDI_SFTP_PORT:-12022}"
# The defaults of the gateway's guards, whatever a developer's .env says: the ban check below
# counts on them.
export LIBREDI_SFTP_BAN_SCORE=10 LIBREDI_SFTP_BAN_MINUTES=30 LIBREDI_SFTP_CONNECTIONS_PER_ADDRESS=20
export LIBREDI_SFTP_CONNECTIONS=200 LIBREDI_SFTP_PASSWORD_LOGIN=false
export SFTPGO_DB_PASSWORD="${SFTPGO_DB_PASSWORD:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}"
workers="${WORKERS:-3}"
base="http://127.0.0.1:$LIBREDI_PORT"

# What scripts/init-env.sh prepares for an installation, in a folder of this run: the passwords of
# the services' login roles, the user the services run as, the archive and the configuration.
random() { head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
run=$(mktemp -d "${TMPDIR:-/tmp}/libredi-smoke.XXXXXX")
export LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD LIBREDI_CONNECTORS_DB_PASSWORD
LIBREDI_API_DB_PASSWORD=$(random)
LIBREDI_WORKER_DB_PASSWORD=$(random)
LIBREDI_CONNECTORS_DB_PASSWORD=$(random)
# The other secrets an installation has: the bootstrap admin token, the secret the api and the
# connectors share, and the private key of the stored secrets (its public key is optional).
export LIBREDI_ADMIN_TOKEN CONNECTORS_API_SECRET LIBREDI_SEAL_PRIVATE_KEYS
token_secret="$(random)$(random | cut -c 1-11)"
LIBREDI_ADMIN_TOKEN="libredi_$(random | cut -c 1-16)_$token_secret"
CONNECTORS_API_SECRET=$(random)
seal_key=$(head -c 32 /dev/urandom | base64 | tr -d '\n')
LIBREDI_SEAL_PRIVATE_KEYS="smoke:$seal_key"
unset LIBREDI_SEAL_PUBLIC_KEY
export LIBREDI_UID LIBREDI_GID LIBREDI_ARCHIVE_PATH="$run/archive" LIBREDI_CONFIG_PATH="$run/config"
LIBREDI_UID=$(id -u)
LIBREDI_GID=$(id -g)
mkdir -p "$run/archive" "$run/config/connectors" "$run/config/secrets" \
  "$run/config/registries" "$run/config/alerts" "$run/config/retention"
cp services/connectors/connectors.compose.json "$run/config/connectors/connectors.json"

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker compose ps --all >&2 || true
    docker compose logs --no-color --tail 40 >&2 || true
  fi
  # Every profile: the volumes of the services it ran under a profile (the tls proxy's
  # certificates) go too.
  docker compose --profile tls --profile sftp down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$run"
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

docker compose up --build --detach --scale "worker=$workers" --wait --wait-timeout 180

ps_json=$(docker compose ps --format json)

healthy_workers=$(echo "$ps_json" | jq -s '[.[] | select(.Service == "worker" and .Health == "healthy")] | length')
[ "$healthy_workers" -eq "$workers" ] || fail "expected $workers healthy workers, got $healthy_workers"

unhealthy=$(echo "$ps_json" | jq -rs '[.[] | select(.Health != "healthy") | .Service] | join(" ")')
[ -z "$unhealthy" ] || fail "containers not healthy: $unhealthy"

published=$(echo "$ps_json" | jq -rs '[.[] | select(.Service != "proxy" and .Service != "sftp-gateway") | .Publishers[]? | select(.PublishedPort != 0)] | length')
[ "$published" -eq 0 ] || fail "a service other than the proxy and the SFTP gateway publishes a host port"

exposed=$(echo "$ps_json" | jq -rs '[.[] | select(.Service == "proxy" or .Service == "sftp-gateway") | .Publishers[]? | select(.PublishedPort != 0 and .URL != "127.0.0.1")] | length')
[ "$exposed" -eq 0 ] || fail "the proxy or the SFTP gateway listens on an interface other than 127.0.0.1"

# SFTP gateway: healthy (checked above), answers the SSH handshake with a host key on its
# port, and keeps its users in its own PostgreSQL database.
ssh-keyscan -T 5 -p "$LIBREDI_SFTP_PORT" 127.0.0.1 2>/dev/null | grep -q ' ssh-' ||
  fail "the SFTP gateway did not answer an SSH handshake on 127.0.0.1:$LIBREDI_SFTP_PORT"
sftpgo_tables=$(docker compose exec -T postgres psql --username=libredi --dbname=sftpgo \
  --tuples-only --no-align --command="select count(*) from information_schema.tables where table_schema = 'public'")
[ "${sftpgo_tables:-0}" -gt 0 ] || fail "SFTPGo created no table in its sftpgo database"

# Nobody can claim its administrator's account (#611): no administrator exists in this run, the
# state in which SFTPGo's web admin would offer its setup page, and every page of it answers 404.
# Its health answers, so that the 404s are its own.
gateway_status() {
  docker compose exec -T sftp-gateway wget -S -O /dev/null "$@" 2>&1 |
    sed -n 's|^ *HTTP/[0-9.]* \([0-9]*\).*|\1|p' | head -n 1
}
[ "$(docker compose exec -T postgres psql --username=libredi --dbname=sftpgo --tuples-only \
  --no-align --command="select count(*) from admins")" = 0 ] ||
  fail "the SFTP gateway has an administrator that this run did not create"
[ "$(gateway_status http://127.0.0.1:8080/healthz)" = 200 ] || fail "the SFTP gateway's API does not answer"
for page in /web/admin/setup /web/admin/login /web/admin /web/client/login /openapi/; do
  [ "$(gateway_status "http://127.0.0.1:8080$page")" = 404 ] ||
    fail "the SFTP gateway serves $page: it must not"
done
[ "$(gateway_status --post-data='username=smoke&password=smoke&confirm_password=smoke' \
  http://127.0.0.1:8080/web/admin/setup)" = 404 ] ||
  fail "the SFTP gateway takes a post of its setup page: it must not"

# It takes keys only, and bans an address whose logins fail (#464): four unknown user names, and
# its next connection is refused before any login. Nothing below connects to it over SFTP, which
# the ban would stop.
probe="$run/probe"
mkdir "$probe"
ssh-keygen -q -t ed25519 -N '' -f "$probe/key"
sftp_login() {
  ssh -i "$probe/key" -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -p "$LIBREDI_SFTP_PORT" "$1@127.0.0.1" true 2>&1 || true
}
sftp_login nobody-1 | grep -q 'Permission denied (publickey)' ||
  fail "the SFTP gateway did not answer a login with keys only"
for n in 2 3 4; do sftp_login "nobody-$n" >/dev/null; done
# Banned: the gateway closes the connection before the SSH handshake ends.
case "$(sftp_login nobody-5)" in
  *'Connection closed'* | *'Connection reset'* | *kex_exchange_identification*) ;;
  *) fail "the SFTP gateway did not ban an address after four unknown user names" ;;
esac
# A gateway that crashed would close connections too: SFTPGo must say that it banned the address.
docker compose logs --no-color sftp-gateway 2>&1 | grep -q '"event":"banned"' ||
  fail "the SFTP gateway did not log the ban of an address after four unknown user names"

# The Caddyfile of the profile `tls` is valid, for the default domain and for a real one, with the
# proxy image that the stack builds and with the files that the service mounts. Nothing is started:
# certificates need a domain that points here. --build: an image of an earlier run would be taken
# as it is, without the modules the Caddyfile needs now.
for domain in localhost edi.example.org; do
  docker compose --profile tls run --build --rm --no-deps -T --entrypoint caddy \
    --env "LIBREDI_DOMAIN=$domain" --env "LIBREDI_HOSTS=$domain" proxy-tls \
    validate --config /etc/caddy/Caddyfile.tls --adapter caddyfile >/dev/null 2>&1 ||
    fail "the Caddyfile of the profile tls is not valid for $domain"
done

# Every container has a limit on memory, on CPU and on processes (compose.yaml).
unlimited=$(docker compose ps --quiet | xargs docker inspect --format \
  '{{index .Config.Labels "com.docker.compose.service"}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}}' |
  awk '$2 + 0 <= 0 || $3 + 0 <= 0 || $4 == "<nil>" || $4 + 0 <= 0 { print $1 }' | sort -u | tr '\n' ' ')
[ -z "$unlimited" ] || fail "containers without a limit on memory, CPU or processes: $unlimited"

check_route() {
  path=$1
  expected=$2
  body=$(curl --fail --silent --show-error --max-time 5 "$base$path") || fail "GET $path failed"
  [ "$body" = "$expected" ] || fail "GET $path returned $body, expected $expected"
}
check_route /healthz ok
check_route /api/healthz '{"status":"ok","service":"api"}'
check_route /mcp/healthz '{"status":"ok","service":"mcp"}'

# The console answers every other path with its index page (client-side routing).
for path in / /tokens; do
  page=$(curl --fail --silent --show-error --max-time 5 "$base$path") || fail "GET $path failed"
  case "$page" in
    *'<div id="root">'*) ;;
    *) fail "GET $path did not return the console" ;;
  esac
done

# The console answers every other path with its page, so the check is on the body: the
# worker's own health answer must never come through.
body=$(curl --silent --max-time 5 "$base/worker/healthz")
case "$body" in
  *'"service":"worker"'*) fail "internal service worker is reachable through the proxy" ;;
esac

code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
  --header 'Host: attacker.example' "$base/api/healthz")
[ "$code" = 421 ] || fail "the proxy answered a foreign Host header (HTTP $code), expected 421"

# Who can reach whom (#612), tried from the network of each container: a short-lived container of
# the api's image shares it, since some images have neither a shell nor Node.js.
container_of() { docker compose ps --quiet "$1" | head -n 1; }
node_image=$(docker inspect --format '{{.Image}}' "$(container_of api)")
# probe <service> <JavaScript>: the script exits with 0 for yes, 3 for no; anything else means that
# it did not run.
probe() {
  probe_status=0
  docker run --rm --network "container:$(container_of "$1")" --read-only --cap-drop ALL \
    --entrypoint node "$node_image" -e "$2; setTimeout(() => process.exit(3), 3000);" \
    >/dev/null 2>&1 </dev/null || probe_status=$?
  case "$probe_status" in
    0) return 0 ;;
    3) return 1 ;;
    *) fail "a probe from $1 did not run (exit $probe_status)" ;;
  esac
}
can_connect() {
  probe "$1" "require('node:net').connect($3, '$2').on('connect', () => process.exit(0)).on('error', () => process.exit(3))"
}
can_resolve() {
  probe "$1" "require('node:dns').resolve4('$2', (error) => process.exit(error ? 3 : 0))"
}
while read -r from to port; do
  can_connect "$from" "$to" "$port" || fail "$from cannot reach $to:$port"
done <<'ROUTES'
worker postgres 5432
worker translator 8080
api postgres 5432
api connectors 8080
mcp api 8080
connectors api 8080
connectors sftp-gateway 8080
sftp-gateway postgres 5432
sftp-gateway connectors 8080
ROUTES
while read -r from to port; do
  # By address: a name the service cannot resolve would pass for a closed path.
  for address in $(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' \
    "$(container_of "$to")"); do
    ! can_connect "$from" "$address" "$port" || fail "$from can reach $to:$port: it must not"
  done
done <<'CLOSED'
translator postgres 5432
mcp postgres 5432
web postgres 5432
proxy postgres 5432
sftp-gateway api 8080
sftp-gateway mcp 8080
sftp-gateway web 8080
sftp-gateway proxy 80
CLOSED

# Only the connectors open connections to the Internet (and the proxy of the profile tls, for its
# certificates, which this run does not start), and only they resolve outside names, which could
# carry data out too. The address is looked up here, so that a name that does not resolve cannot
# pass for a connection refused.
outside="${SMOKE_OUTSIDE:-github.com}"
outside_address=$(getent ahostsv4 "$outside" | awk 'NR == 1 { print $1 }')
[ -n "$outside_address" ] || fail "cannot resolve $outside (SMOKE_OUTSIDE names another host)"
can_connect connectors "$outside_address" 443 ||
  fail "connectors cannot reach $outside ($outside_address:443): the checks below would prove nothing (SMOKE_OUTSIDE names another host)"
can_resolve connectors "$outside" ||
  fail "connectors cannot resolve $outside: the checks below would prove nothing (SMOKE_OUTSIDE names another host)"
for service in $(docker compose ps --services | grep -vx connectors); do
  ! can_connect "$service" "$outside_address" 443 ||
    fail "$service can open a connection to the Internet: it must not"
  ! can_resolve "$service" "$outside" || fail "$service can resolve outside names: it must not"
done

# The machine has no address on the internal networks: a process of it reaches PostgreSQL and the
# api through Docker or the proxy only. (No answer at all: curl's 7 and 28.)
for target in postgres:5432 api:8080; do
  for address in $(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' \
    "$(container_of "${target%:*}")"); do
    reached=0
    curl --silent --max-time 2 "http://$address:${target#*:}/" >/dev/null 2>&1 || reached=$?
    case "$reached" in
      7 | 28) ;;
      *) fail "the machine reaches ${target%:*} at $address:${target#*:} (curl $reached): it must not" ;;
    esac
  done
done

queued=$(docker compose exec -T postgres psql --username=libredi --dbname=libredi \
  --set=ON_ERROR_STOP=1 --tuples-only --no-align --quiet <<'SQL'
select pgmq.create('smoke');
select pgmq.send('smoke', '{"hello": "world"}'::jsonb);
select message ->> 'hello' from pgmq.read('smoke', 30, 1);
select pgmq.drop_queue('smoke');
SQL
)
echo "$queued" | grep -qx world || fail "pgmq did not return the message it was sent: $queued"

# The one-shot migrate service applied the migrations and gave each service its login role: the
# api, the workers and the connectors are connected to PostgreSQL, each as its own role. The api
# connects when it needs to: a well-formed token it does not know makes it look in its database,
# and must get 401, not 500.
[ "$(docker compose ps --all --format json migrate | jq -rs 'flatten | .[0].ExitCode')" = 0 ] ||
  fail "the migrate service did not end with exit code 0"
unknown_token="libredi_0123456789abcdef_$(printf '%043d' 0)"
expected="libredi_api_login libredi_connectors_login libredi_worker_login"
logins=""
tries=0
while [ "$tries" -lt 15 ]; do
  code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
    --header "Authorization: Bearer $unknown_token" "$base/api/messages")
  [ "$code" = 401 ] || fail "the api answered $code to an unknown token, expected 401"
  logins=$(docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --tuples-only --no-align --quiet --command="select string_agg(distinct usename, ' ' order by usename)
      from pg_stat_activity where usename like 'libredi\\_%\\_login'")
  [ "$logins" = "$expected" ] && break
  tries=$((tries + 1))
  sleep 1
done
[ "$logins" = "$expected" ] ||
  fail "expected the api, the connectors and the worker connected with their login roles, got: $logins"

# The admin token of the run works through the proxy, and a wrong secret does not: both leave their
# lines in the logs, read at the end.
with_token() {
  printf 'Authorization: Bearer %s\n' "$1" |
    curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 --header @- "$2"
}
[ "$(with_token "$LIBREDI_ADMIN_TOKEN" "$base/api/tokens")" = 200 ] ||
  fail "the api refuses the bootstrap admin token"
wrong_token="${LIBREDI_ADMIN_TOKEN%?????}wrong"
[ "$(with_token "$wrong_token" "$base/api/tokens")" = 401 ] ||
  fail "the api takes a wrong token"
with_token "$LIBREDI_ADMIN_TOKEN" "$base/mcp/" >/dev/null

# Backup, check and restore: a table and an archive object survive their loss. The backup is
# encrypted to a key of this run only, made with the age of the PostgreSQL image, and signed with
# an SSH key of this run.
psql_smoke() {
  docker compose exec -T postgres psql --username=libredi --dbname=libredi \
    --set=ON_ERROR_STOP=1 --tuples-only --no-align --quiet "$@"
}
saved=$(mktemp -d)
mkdir "$saved/key"
image=$(docker compose config --images postgres)
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$saved/key:/key" \
  --entrypoint age-keygen "$image" -o /key/identity.txt 2>/dev/null
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$saved/key:/key:ro" \
  --entrypoint age-keygen "$image" -y /key/identity.txt >"$saved/key/recipients.txt"
ssh-keygen -q -t ed25519 -N '' -C libredi-backup -f "$saved/key/sign"
psql_smoke --command="create table smoke_backup (note text); insert into smoke_backup values ('kept');"
sum=$(printf 'UNB+UNOA:3' | sha256sum | cut -d' ' -f1)
object="$saved/archive/objects/$(echo "$sum" | cut -c1-2)/$(echo "$sum" | cut -c3-4)/$sum"
mkdir -p "$(dirname "$object")"
printf 'UNB+UNOA:3' >"$object"
scripts/backup.sh --recipients "$saved/key/recipients.txt" --sign-key "$saved/key/sign" \
  --out "$saved/backup" --archive "$saved/archive" >/dev/null || fail "scripts/backup.sh failed"
! grep -q -r 'UNB+UNOA' "$saved/backup" || fail "the backup holds plain bytes of the archive"
scripts/verify-backup.sh "$saved/backup" --signer "$saved/key/sign.pub" \
  --identity "$saved/key/identity.txt" >/dev/null ||
  fail "scripts/verify-backup.sh failed"
psql_smoke --command="drop table smoke_backup;"
rm "$object"
# What an upgrade to a newer version leaves in the database (docs/upgrades.md, "Rolling back").
psql_smoke --command="create table api.smoke_newer (note text);
  insert into libredi_migrations.applied (version, name, checksum, duration_ms) values (9999, 'smoke', 'smoke', 0);"
# As docs/backup.md says: the services that write stop during a restore.
docker compose stop api worker connectors sftp-gateway >/dev/null 2>&1
scripts/restore.sh "$saved/backup" --signer "$saved/key/sign.pub" \
  --identity "$saved/key/identity.txt" --archive "$saved/archive" --keep-numbering --yes >/dev/null ||
  fail "scripts/restore.sh failed"
[ "$(psql_smoke --command='select note from smoke_backup;')" = kept ] ||
  fail "the restored database lacks the row it was backed up with"
[ "$(cat "$object")" = 'UNB+UNOA:3' ] || fail "the restored archive lacks its object"
chmod -R u+w "$saved" && rm -r "$saved"
[ "$(psql_smoke --command="select to_regclass('api.smoke_newer') is null
    and not exists (select from libredi_migrations.applied where version = 9999)")" = t ] ||
  fail "the restored database keeps what a newer version added"
aside=$(psql_smoke --command="select datname from pg_database where datname ~ '^libredi_before_[0-9]{14}$'")
[ -n "$aside" ] && [ "$(docker compose exec -T postgres psql --username=libredi --dbname="$aside" \
  --tuples-only --no-align --command="select to_regclass('api.smoke_newer') is not null")" = t ] ||
  fail "the database in use before the restore was not set aside whole"
# The stack starts on the restored database: its migrations, login roles and rights are those of
# before.
docker compose up --detach --scale "worker=$workers" --wait --wait-timeout 180 ||
  fail "the stack does not start on the restored database"
code=$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
  --header "Authorization: Bearer $unknown_token" "$base/api/messages")
[ "$code" = 401 ] || fail "the api answered $code on the restored database, expected 401"

# No log of any container holds a password, a token or a key of the run (ADR 14), from the first
# start to the restore, PostgreSQL's and the gateway's included. The secrets go to grep through a
# file, never its command line; the file is checked to hold them all, or the check proves nothing.
printf '%s\n' "$POSTGRES_PASSWORD" "$LIBREDI_API_DB_PASSWORD" "$LIBREDI_WORKER_DB_PASSWORD" \
  "$LIBREDI_CONNECTORS_DB_PASSWORD" "$SFTPGO_DB_PASSWORD" "$token_secret" "$CONNECTORS_API_SECRET" \
  "$seal_key" "${token_secret%?????}wrong" >"$run/secrets"
[ "$(grep -c '^.\{16,\}$' "$run/secrets")" = 9 ] || fail "a secret of the run is empty or short"
docker compose logs --no-color >"$run/logs" 2>&1
for service in postgres migrate api worker translator connectors mcp web proxy sftp-gateway; do
  grep -q "^$service-" "$run/logs" || fail "no log of $service to check"
done
leaks=$(grep -F -f "$run/secrets" "$run/logs" | cut -d '|' -f 1 | sort | uniq -c | tr -s ' \n' ' ') || true
[ -z "$leaks" ] || fail "secrets of the run are in the logs of:$leaks"

echo "OK: $workers workers healthy, no service port on the host, routes, isolation, pgmq, login roles, encrypted backup checked and restored, no secret in the logs"
