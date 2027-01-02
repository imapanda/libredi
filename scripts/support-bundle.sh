#!/bin/sh
# Makes one archive that the person who runs a Libredi installation can send to someone who helps
# them: the diagnosis (scripts/diagnose.sh), the versions, the recent logs of every container, the
# configuration and a few counts of the database, with every secret, name, address and piece of a
# document removed. See docs/operations.md#a-support-bundle.
#
#   scripts/support-bundle.sh [--out <folder>] [--since <time>] [--tail <lines>]
#                             [--skip-endpoints] [--backups <folder>]
#
# --out             where to write it; default the current folder
# --since           how far back the logs go, as `docker logs --since` takes it: 24h by default
# --tail            the most lines kept of each service, the last ones: 5000 by default, 100000 at most
# --skip-endpoints  the diagnosis connects to no partner (diagnose.sh --skip-endpoints)
# --backups         the folder of the backups, for the diagnosis
#
# It writes two files, readable by you only:
#   libredi-support-<time>.tar.gz   the bundle: read it, then send it
#   libredi-support-<time>.names    what each pseudonym of the bundle stands for ([partner-3]). It
#                                   names your partners: keep it, and send it to nobody
#
# The rules are those of packages/support-bundle, run in the image of the api, in a container without
# a network: what the installation knows (the values of its settings and secret files, its partners,
# their identifiers, its endpoints, hosts and accounts) is replaced wherever it is; a log line keeps
# only the fields of a list; whatever has the shape of a secret, an address or a document goes. Then
# the files are read once more, and the command fails, leaving no bundle, if one still holds any of it.
# Nothing is sent anywhere. Exits 0 when the bundle is written, 1 when it could not be made, 2 on a
# wrong option or a missing tool.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
out=.
since=24h
tail=5000
skip=""
backups=""

usage() {
  echo "Usage: scripts/support-bundle.sh [--out <folder>] [--since <time>] [--tail <lines>] [--skip-endpoints] [--backups <folder>]" >&2
}
wrong() {
  echo "support-bundle: $*" >&2
  usage
  exit 2
}
fail() {
  echo "support-bundle: $*" >&2
  exit 1
}
while [ $# -gt 0 ]; do
  case "$1" in
    --out | --since | --tail | --backups)
      [ $# -ge 2 ] || wrong "$1 needs a value"
      case "$1" in
        --out) out=$2 ;;
        --since) since=$2 ;;
        --tail) tail=$2 ;;
        --backups) backups=$2 ;;
      esac
      shift 2
      ;;
    --skip-endpoints) skip=1; shift ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) wrong "unknown argument $1" ;;
  esac
done
[ -d "$out" ] && [ -w "$out" ] || wrong "--out: cannot write in the folder $out"
[ -z "$backups" ] || [ -d "$backups" ] || wrong "--backups: no folder $backups"
case "$since" in '' | -* | *[!A-Za-z0-9:.+-]*) wrong "--since takes a duration (24h) or a date (2030-10-14T02:00:00), not $since" ;; esac
case "$tail" in '' | *[!0-9]* | 0*) wrong "--tail takes a number of lines, not $tail" ;; esac
[ "${#tail}" -le 6 ] && [ "$tail" -le 100000 ] || wrong "--tail takes at most 100000 lines"
for tool in docker tar awk od timeout find; do
  command -v "$tool" >/dev/null 2>&1 || { echo "support-bundle: $tool is needed" >&2; exit 2; }
done
tar --version 2>/dev/null | grep -q GNU || { echo "support-bundle: GNU tar is needed" >&2; exit 2; }
out=$(cd "$out" && pwd)
[ -z "$backups" ] || backups=$(cd "$backups" && pwd)
# They are mounted: --mount splits on ','.
case "$repo$out" in *,*) fail "the folders may not hold a comma: $repo, $out" ;; esac

cd "$repo"
umask 077
work=$(mktemp -d)
made=""
parts=""
cleanup() {
  status=$?
  rm -rf "$work"
  # Half a bundle, or one that did not pass its last check, is never left behind.
  [ -z "$parts" ] || rm -rf "$parts"
  if [ -n "$made" ]; then
    [ "$status" -eq 0 ] || rm -f "$made.tar.gz" "$made.names"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
limit=${CHECK_STACK_TIMEOUT:-20}
compose() { timeout -k 10 "$limit" docker compose "$@"; }

# --- The image that redacts, and what the installation knows ------------------------------------------

timeout "$limit" docker version >/dev/null 2>&1 ||
  fail "Docker does not answer: the bundle is redacted in a container (docs/troubleshooting.md#installing)"
# Its error can end with the text it could not read, which can be a password: diagnose.sh names the
# setting without that text.
stack=$(compose config 2>/dev/null) ||
  fail "Compose cannot read the stack of $repo: send what scripts/diagnose.sh says, which names the setting to fix"
# The image of the api, which has Node.js: of its container, or else the one the settings name.
image=""
container=$(compose ps --all --quiet api 2>/dev/null | head -n 1)
[ -z "$container" ] || image=$(timeout "$limit" docker inspect --format '{{.Image}}' "$container" 2>/dev/null || true)
if [ -z "$image" ]; then
  image=$(printf '%s\n' "$stack" | awk '
    /^name:/ { project = $2 }
    /^  [^ ]/ { service = $1 }
    service == "api:" && /^    image:/ { print $2; found = 1; exit }
    END { if (!found) print project "-api" }')
fi
timeout "$limit" docker image inspect "$image" >/dev/null 2>&1 ||
  fail "the image of the api ($image) is not on this machine: docker compose pull api, or build it"

config=${LIBREDI_CONFIG_PATH:-$(sed -n 's/^LIBREDI_CONFIG_PATH=//p' .env 2>/dev/null | tail -n 1 |
  sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/")}
config=${config:-./config}
case "$config" in *,*) fail "the folders may not hold a comma: $config" ;; esac
# A secret that cannot be read cannot be looked for.
closed=$(find "$config/secrets" "$config/alertmanager" "$config/connectors" "$config/alerts" .env ! -readable 2>/dev/null | head -n 3 | tr '\n' ' ')
[ -z "$closed" ] || fail "you cannot read $closed: run this as their owner, or with sudo"
mkdir -p "$work/known/config" "$work/known/files" "$work/bundle/config" "$work/bundle/logs"

# The values of the secret settings: those the containers get (.env, the override files and the
# environment of this shell), and those of .env that no container gets. One on each line.
secret_name='(PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|KEY|CREDENTIAL|DATABASE_URL|DSN|AUTH|HEADERS)'
{
  printf '%s\n' "$stack" | awk -v secret="$secret_name" '
    /^    [^ ]/ { environment = ($1 == "environment:"); next }
    # A value of several lines, as a block: each is a secret.
    block && /^        / { sub(/^ */, ""); print; next }
    { block = 0 }
    environment && /^      [^ ]/ && $1 ~ secret { sub(/^ *[^ ]+ ?/, ""); if ($0 ~ /^[|>]/) block = 1; else print }' |
    # As the containers get them: `config` writes a $ as $$, and quotes as YAML does.
    sed -e '/^"/{s/^"\(.*\)"$/\1/;s/\\\(["\\]\)/\1/g;}' -e "/^'/{s/^'\\(.*\\)'\$/\\1/;s/''/'/g;}" -e 's/\$\$/$/g'
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)=\(.*\)\$/\2 \3/p" .env 2>/dev/null |
    awk -v secret="$secret_name" '$1 ~ secret { sub(/^[^ ]+ /, ""); print; if (sub(/ +#.*$/, "")) print }'
} | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/" >"$work/known/settings"

# Who and what the installation names: `<kind>|<value>`. Read-only queries, of the running database.
query() {
  compose exec -T -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=${limit}000" postgres \
    psql --username=libredi --dbname="$1" --set=ON_ERROR_STOP=1 --quiet --tuples-only --no-align 2>/dev/null
}
notes=""
note() { notes="$notes- $*
"; }
database=""
if query libredi >"$work/names" <<'SQL'; then
SELECT n.kind || '|' || translate(n.value, E'\n\r', '  ') FROM (
  SELECT 'partner' AS kind, name AS value FROM api.partners
  UNION SELECT 'identifier', value FROM api.partner_identifiers
  UNION SELECT 'endpoint', name FROM api.endpoints
  UNION SELECT 'flow', name FROM api.flows
  UNION SELECT 'mapping', name FROM api.mappings
  UNION SELECT 'token', name FROM api.tokens WHERE NOT bootstrap
  UNION SELECT CASE f.key WHEN 'dir' THEN 'folder' ELSE f.key END, f.value
    FROM api.endpoints e, jsonb_each_text(e.settings) AS f
    WHERE f.key IN ('host', 'user', 'dir', 'url') AND length(f.value) > 3
) AS n;
SQL
  database=1
else
  # What a query cut short had written is no list.
  : >"$work/names"
  note "The database did not answer: the partners that only it knows are not in the names replaced. The logs hold no other field than those of the list either way."
fi
# The gateway's users, when the stack has a gateway: in its database.
[ -z "$database" ] || echo "SELECT 'sftp-user|' || username FROM users" | query sftpgo >>"$work/names" || true
{
  cat "$work/names"
  for name in $(printf '%s\n' "$stack" | awk '/^      LIBREDI_(DOMAIN|HOSTS):/ { sub(/^ *[^ ]+ /, ""); gsub(/"/, ""); print }') \
    "$(hostname 2>/dev/null || true)"; do
    case "$name" in '' | localhost | 127.0.0.1) ;; *) echo "host|$name" ;; esac
  done
  # The folders, and their last part, which Compose takes for the name of the project.
  for path in "$repo" "$config" ${backups:+"$backups"}; do
    case "$path" in /*) echo "folder|$path" ;; esac
    echo "folder|${path##*/}"
  done
  printf '%s\n' "$stack" | sed -n 's/^name: */folder|/p'
  # The user of a cloud image names nobody, and is a word of many sentences.
  case "$(id -un)" in root | admin | ubuntu | debian | rocky | fedora | ec2-user | azureuser | libredi) ;; *) echo "user|$(id -un)" ;; esac
} >"$work/known/names"

# redact <mode> [<argument>]: its input, redacted, on its output (packages/support-bundle/src/main.ts).
# The salt makes the pseudonyms of this bundle, and goes with this run.
SUPPORT_SALT=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
export SUPPORT_SALT
set -- --mount "type=bind,source=$repo/packages/support-bundle,target=/redact,readonly" \
  --mount "type=bind,source=$work/known,target=/known,readonly"
if [ -d "$config" ]; then
  set -- "$@" --mount "type=bind,source=$(cd "$config" && pwd),target=/known/config,readonly"
fi
for file in first-admin-token .auth .sftpgo-auth .rotation/*; do
  [ -f "$file" ] || continue
  mkdir -p "$work/known/files/$(dirname "$file")"
  : >"$work/known/files/$file"
  set -- "$@" --mount "type=bind,source=$repo/$file,target=/known/files/$file,readonly"
done
# Run by root, it may read the files of LIBREDI_UID, and nothing more.
[ "$(id -u)" != 0 ] || set -- "$@" --cap-add DAC_READ_SEARCH
# The command as a file, each option quoted: a function of sh has one list of arguments, its own.
{
  printf 'exec docker run'
  # --init: Node.js as process 1 would not stop on the signal of `timeout`.
  for option in --rm --init --interactive --network none --read-only --cap-drop ALL --memory 512m \
    --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" --env SUPPORT_SALT \
    --env SUPPORT_KNOWN=/known "$@" --mount "type=bind,source=$work/bundle,target=/bundle,readonly" \
    --entrypoint node "$image" /redact/src/main.ts; do
    printf " '%s'" "$(printf '%s' "$option" | sed "s/'/'\\\\''/g")"
  done
  printf ' "$@"\n'
} >"$work/redact.sh"
# Ten minutes are far more than it takes: without an end, a Docker that hangs would hold this for ever.
redact() { timeout -k 10 600 sh "$work/redact.sh" "$@"; }

# --- What goes in the bundle --------------------------------------------------------------------------

# put <file> <mode> [<argument>]: its input, redacted, in a file of the bundle. Nothing is written
# there any other way. sh has no pipefail: a failure is noted in a file.
put() {
  file=$1
  shift
  redact "$@" >"$work/bundle/$file" 2>>"$work/errors" || echo "$file" >>"$work/failed"
}
progress() { echo "support-bundle: $*" >&2; }

progress "the diagnosis"
set --
[ -z "$skip" ] || set -- "$@" --skip-endpoints
[ -z "$backups" ] || set -- "$@" --backups "$backups"
{ scripts/diagnose.sh "$@" 2>&1 || true; } | put diagnosis.txt text

progress "the versions, the containers and the configuration"
{
  echo "Libredi: $(sed -n 's/^version=//p' .libredi-install 2>/dev/null | head -n 1)"
  sed -n -e 's/^from=/installed from: /p' -e 's/^state=/state: /p' -e 's/^previous=/upgrade from: /p' .libredi-install 2>/dev/null || true
  git rev-parse HEAD 2>/dev/null | sed 's/^\(.\{12\}\).*/commit: \1/' || true
  echo "system: $(uname -srm) ($(sed -n 's/^PRETTY_NAME="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' /etc/os-release 2>/dev/null))"
  echo "processors: $(getconf _NPROCESSORS_ONLN 2>/dev/null || echo unknown)"
  awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ { printf "%s %d MiB\n", $1, $2 / 1024 }' /proc/meminfo 2>/dev/null || true
  echo "load: $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
  timeout "$limit" docker version --format 'Docker: {{.Client.Version}} (client), {{.Server.Version}} (engine)' 2>&1 || true
  echo "Compose: $(compose version --short 2>&1 || true)"
  echo "images:"
  printf '%s\n' "$stack" | awk '/^    image:/ { print "  " $2 }' | sort -u
} 2>&1 | put versions.txt text
{
  compose ps --all --format 'table {{.Service}}\t{{.State}}\t{{.Health}}\t{{.ExitCode}}\t{{.Status}}\t{{.Image}}' 2>&1 || true
  echo
  containers=$(compose ps --quiet 2>/dev/null || true)
  # shellcheck disable=SC2086 # a list of ids
  [ -z "$containers" ] || timeout "$limit" docker stats --no-stream \
    --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.PIDs}}\t{{.BlockIO}}' $containers 2>&1 || true
} | put containers.txt text

if [ -f .env ]; then put config/env.txt env <.env; fi
if [ -f compose.override.yaml ]; then put config/compose.override.yaml yaml <compose.override.yaml; fi
for file in connectors/connectors.json alerts/alerts.json retention/retention.json; do
  [ -r "$config/$file" ] || continue
  put "config/${file##*/}" json <"$config/$file"
done

if [ -n "$database" ]; then
  query libredi >"$work/figures" <<'SQL' || note "The counts of the database could not all be read: figures.txt is cut short."
\pset footer off
\pset tuples_only off
\pset format aligned
\echo Messages by environment and state
SELECT e.key AS environment, m.state, count(*) AS messages, max(m.updated_at)::timestamp(0) AS latest
  FROM api.messages m JOIN api.environments e ON e.id = m.environment_id GROUP BY 1, 2 ORDER BY 1, 2;
\echo Configuration by environment
SELECT e.key AS environment,
  (SELECT count(*) FROM api.partners p WHERE p.environment_id = e.id) AS partners,
  (SELECT count(*) FROM api.endpoints p WHERE p.environment_id = e.id) AS endpoints,
  (SELECT count(*) FROM api.flows f WHERE f.environment_id = e.id) AS flows,
  (SELECT count(*) FROM api.flows f WHERE f.environment_id = e.id AND f.enabled) AS enabled_flows
  FROM api.environments e ORDER BY 1;
\echo Queues
SELECT queue_name, queue_length, oldest_msg_age_sec, newest_msg_age_sec FROM pgmq.metrics_all() ORDER BY 1;
\echo Schedules
SELECT name, enabled, next_run_at::timestamp(0) FROM worker.schedules ORDER BY 1;
\echo Migrations
SELECT count(*) AS applied, max(version) AS latest, max(applied_at)::timestamp(0) AS at FROM libredi_migrations.applied;
\echo Largest tables
SELECT schemaname || '.' || relname AS table, pg_size_pretty(pg_total_relation_size(relid)) AS size, n_live_tup AS rows,
  n_dead_tup AS dead, greatest(last_vacuum, last_autovacuum)::timestamp(0) AS vacuumed
  FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 20;
\echo Connections
SELECT usename AS role, state, count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' GROUP BY 1, 2 ORDER BY 1, 2;
SQL
  put figures.txt text <"$work/figures"
fi

for service in $(printf '%s\n' "$stack" | awk '/^[a-z]/ { top = $1; next } top == "services:" && /^  [^ ]/ { sub(/:$/, "", $1); print $1 }'); do
  progress "the logs of $service"
  # A time limit of their own: a day of logs is read from the disk of a machine that may be in trouble.
  { timeout $((limit * 6)) docker compose logs --no-color --no-log-prefix --since "$since" --tail "$tail" "$service" \
    2>/dev/null || echo "support-bundle: the logs end here: docker compose logs did not" >>"$work/cut"; } |
    put "logs/$service.log" log "$service"
  [ ! -s "$work/cut" ] || { note "The logs of $service could not be read to their end."; rm -f "$work/cut"; }
done

{
  cat <<TEXT
Libredi support bundle, made on $(date -u +%Y-%m-%dT%H:%M:%SZ) by scripts/support-bundle.sh.

  diagnosis.txt    what scripts/diagnose.sh found
  versions.txt     Libredi, the system, Docker, the images
  containers.txt   the state of each container, and what it uses
  figures.txt      counts of the database: messages by state, queues, tables (when it answered)
  config/          which settings of .env are set, and the configuration files, without their secrets
  logs/            the last $tail lines at most of each service, since $since

What was removed is marked: [secret], [removed], [document], [number], [opaque], [path]. What named
someone has a pseudonym, the same in every file: [partner-1], [endpoint-2], [host-3f2a1b]. The person
who made the bundle keeps the list of those with a number: ask them about a pseudonym, not for the list.

$notes
TEXT
} | put README.txt text

# The last words of the redaction that broke: its own, and never what it was reading.
errors() { tail -n 3 "$work/errors" 2>/dev/null | LC_ALL=C tr -d '\000-\010\013-\037\177' >&2 || true; }
if [ -s "$work/failed" ]; then
  errors
  fail "these could not be redacted, so there is no bundle: $(tr '\n' ' ' <"$work/failed")"
fi

# --- The last look, and the archive ---------------------------------------------------------------------

progress "checking that nothing is left"
status=0
redact scan /bundle >"$work/left" 2>>"$work/errors" || status=$?
if [ "$status" -eq 3 ]; then
  echo "support-bundle: these places still hold something that looks like a secret, a name or a document:" >&2
  head -n 20 "$work/left" >&2
  fail "no bundle was written. Please report it, without the text itself (https://github.com/imapanda/libredi/issues)"
elif [ "$status" -ne 0 ]; then
  errors
  fail "the last check did not end ($status), so there is no bundle"
fi

made="$out/libredi-support-$(date -u +%Y%m%dT%H%M%SZ)"
[ ! -e "$made.tar.gz" ] && [ ! -e "$made.names" ] || { taken=$made; made=""; fail "$taken.tar.gz exists already"; }
mv "$work/bundle" "$work/${made##*/}"
# In a folder of the caller only: others may write beside, and wait for a name they can guess.
parts=$(mktemp -d "$out/.libredi-support.XXXXXX") || fail "cannot write in $out"
# Without the name of the user who made it.
tar -C "$work" --owner=0 --group=0 --numeric-owner -czf "$parts/bundle" "${made##*/}" || fail "cannot write $made.tar.gz"
mkdir "$work/bundle"
redact names >"$parts/names" || fail "cannot write $made.names"
# Under their names only once they are whole, and in the place of whatever has the name by then (-T).
mv -fT "$parts/names" "$made.names" || fail "cannot write $made.names"
mv -fT "$parts/bundle" "$made.tar.gz" || fail "cannot write $made.tar.gz"

echo "Wrote $made.tar.gz ($(($(wc -c <"$made.tar.gz") / 1024)) KiB): read it before you send it:"
echo "  tar -xzf $made.tar.gz -C /tmp"
echo "and $made.names, what its pseudonyms stand for: keep it, and send it to nobody."
