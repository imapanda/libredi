#!/bin/sh
# Prepares a Compose installation (compose.yaml, docs/install.md), and never overwrites what exists:
#
# - .env, from .env.example, with random passwords for PostgreSQL and for the login roles of the
#   api, the worker and the connectors, a first admin API token (libredi_<16 hex>_<43 base64url>, the
#   format services/api/src/auth/tokens.ts reads), a random secret shared by the api and the
#   connectors, a first sealing key pair of the endpoints' secrets, and the user and group the
#   services run as;
# - in a .env made by an earlier version, the required settings it lacks, generated the same way
#   (a setting it has is left as it is);
# - the archive folder and the configuration folder, with a configuration of the connectors that
#   has no endpoint yet (services/connectors/connectors.compose.json);
# - for compose.monitoring.yaml (docs/monitoring.md): the configuration of Alertmanager, from
#   infra/observability/alertmanager/alertmanager.example.yml, its data folder, and the folder that
#   node_exporter reads the scripts' figures from.
#
# It takes no argument: scripts/init-env.sh. Run it again after an upgrade: it only adds what is missing.
set -eu

case "${1:-}" in
  "") ;;
  -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
  *) echo "init-env: it takes no argument, not $1" >&2; echo "Usage: scripts/init-env.sh" >&2; exit 2 ;;
esac

cd "$(dirname "$0")/.."

hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# The services run as the user who runs this script, so that it owns the folders they write in.
# Never as root: run by root, the script gives them the user 10001 and the folders to it.
uid=$(id -u)
gid=$(id -g)
if [ "$uid" = 0 ]; then
  uid=10001
  gid=10001
fi

umask 077
# The file the settings are written to: .env, or, while it is first made, a file beside it that
# takes its name once it has every secret. A run stopped halfway leaves no .env, and the next one
# starts again: a .env with half of its secrets would pass for the one of an installation.
env=.env
trap 'rm -f .env.new ".env.making.$$"' EXIT
trap 'rm -f .env.new ".env.making.$$"; exit 130' INT TERM HUP
# A private sealing key of the endpoints' secrets, for the connectors: an X25519 private key, 32
# random bytes in standard base64, named after the month (docs/operations.md, the sealing keys).
seal_private_key() { printf '%s:%s' "$(date +%Y-%m)" "$(head -c 32 /dev/urandom | base64 | tr -d '\n')"; }
# Its public key, which the api seals to (id:base64, the first key of the list), with openssl:
# the raw key in a PKCS#8 header, the public key the last 32 bytes of its DER form. Empty without
# openssl: `docker compose run --rm --no-deps connectors seal-public-key` prints it.
seal_public_key() {
  command -v openssl >/dev/null 2>&1 || return 0
  first=${1%%,*}
  public=$({
    printf '\060\056\002\001\000\060\005\006\003\053\145\156\004\042\004\040'
    printf '%s' "${first#*:}" | base64 -d
  } | openssl pkey -inform DER -pubout -outform DER 2>/dev/null | tail -c 32 | base64 | tr -d '\n')
  [ -z "$public" ] || printf '%s:%s' "${first%%:*}" "$public"
}

# Sets the line NAME= of .env to a value, or adds it: `put NAME VALUE`. The value reaches awk
# through its environment (ENVIRON), never on a command line, which ps shows to every user;
# printf is a builtin of the shell.
put() {
  if grep -q "^$1=" "$env"; then
    NAME=$1 VALUE=$2 awk 'index($0, ENVIRON["NAME"] "=") == 1 {
      print ENVIRON["NAME"] "=" ENVIRON["VALUE"]
      next
    }
    { print }' "$env" >.env.new
    # Renamed, never copied over: a full disk or a stop halfway leaves .env whole.
    mv .env.new "$env"
  else
    # A .env edited by hand may not end with a new line: the setting must not join the last one.
    [ -z "$(tail -c 1 "$env")" ] || echo >>"$env"
    printf '%s=%s\n' "$1" "$2" >>"$env"
  fi
}

if [ ! -e .env ]; then
  seal_private=$(seal_private_key)
  seal_public=$(seal_public_key "$seal_private")
  token_id=$(hex 8)
  # 33 random bytes give 44 base64 characters without padding; the token keeps 43 (256 bits).
  token_secret=$(head -c 33 /dev/urandom | base64 | tr -d '\n' | tr '+/' '-_' | cut -c 1-43)
  env=.env.making.$$
  cp .env.example "$env"
  put POSTGRES_PASSWORD "$(hex 24)"
  put LIBREDI_API_DB_PASSWORD "$(hex 24)"
  put LIBREDI_WORKER_DB_PASSWORD "$(hex 24)"
  put LIBREDI_CONNECTORS_DB_PASSWORD "$(hex 24)"
  put LIBREDI_UID "$uid"
  put LIBREDI_GID "$gid"
  put LIBREDI_ADMIN_TOKEN "libredi_${token_id}_${token_secret}"
  put CONNECTORS_API_SECRET "$(hex 32)"
  put LIBREDI_SEAL_PRIVATE_KEYS "$seal_private"
  put LIBREDI_SEAL_PUBLIC_KEY "$seal_public"
  # A command that failed inside a value leaves it empty: no .env then.
  for name in POSTGRES_PASSWORD LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD \
    LIBREDI_CONNECTORS_DB_PASSWORD LIBREDI_ADMIN_TOKEN CONNECTORS_API_SECRET LIBREDI_SEAL_PRIVATE_KEYS; do
    grep -Eq "^$name=.{32,}$" "$env" || {
      echo "Could not make $name (/dev/urandom, od, base64): no .env was created." >&2
      exit 1
    }
  done
  # Another run may have made one meanwhile, and a service started with its passwords.
  [ ! -e .env ] || { echo ".env appeared while this was making one: kept. Run this again." >&2; exit 1; }
  mv "$env" .env
  env=.env
  echo "Created .env with random passwords (PostgreSQL and the services' login roles), a first admin API token (LIBREDI_ADMIN_TOKEN), the connectors' service secret (CONNECTORS_API_SECRET), a sealing key pair of the endpoints' secrets (LIBREDI_SEAL_PRIVATE_KEYS: keep a copy apart from the backups; LIBREDI_SEAL_PUBLIC_KEY), and LIBREDI_UID=$uid, LIBREDI_GID=$gid."
  [ -n "$seal_public" ] || echo "Without openssl, LIBREDI_SEAL_PUBLIC_KEY is empty: set it to what 'docker compose run --rm --no-deps connectors seal-public-key' prints."
else
  # A .env of an earlier version: give the required settings it lacks a value, as a new one would
  # have. A setting with a value is never changed; one present but empty is filled in place.
  add() {
    if grep -q "^$1=..*" .env; then
      return 0
    fi
    put "$1" "$2"
    echo "Added $1 to .env."
  }
  # Empty in a copy of .env.example: nothing can have started with it.
  add POSTGRES_PASSWORD "$(hex 24)"
  add LIBREDI_API_DB_PASSWORD "$(hex 24)"
  add LIBREDI_WORKER_DB_PASSWORD "$(hex 24)"
  add LIBREDI_CONNECTORS_DB_PASSWORD "$(hex 24)"
  add LIBREDI_UID "$uid"
  add LIBREDI_GID "$gid"
  add LIBREDI_SEAL_PRIVATE_KEYS "$(seal_private_key)"
  seal_public=$(seal_public_key "$(sed -n 's/^LIBREDI_SEAL_PRIVATE_KEYS=//p' .env)")
  [ -z "$seal_public" ] || add LIBREDI_SEAL_PUBLIC_KEY "$seal_public"
  # The master keys of an earlier version: nothing reads them, but with a dump they still open
  # the secrets sealed with them.
  if grep -q '^LIBREDI_MASTER_KEYS=..*' .env; then
    echo "Warning: LIBREDI_MASTER_KEYS in .env is no longer read: the secrets of the endpoints are sealed to LIBREDI_SEAL_PUBLIC_KEY now. Store again each secret stored before, then remove that line and destroy every copy of the old key (docs/operations.md, the sealing keys)." >&2
  fi
  echo ".env already exists: kept, with the settings it had."
fi
# It holds the passwords: only its owner reads it, whatever an earlier version or a copy left.
chmod 600 .env

# A setting of .env, without the quotes Compose would remove.
setting() { sed -n "s/^$1=//p" .env | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/"; }

# The services must not run as root: refuse ids that are not numbers, or 0.
for name in LIBREDI_UID LIBREDI_GID; do
  case "$(setting "$name")" in
    '' | 0 | *[!0-9]*)
      echo "$name in .env must be the number of a user other than root, not '$(setting "$name")'." >&2
      exit 1
      ;;
  esac
done
if [ "$(id -u)" != 0 ] && [ "$(setting LIBREDI_UID)" != "$(id -u)" ]; then
  echo "Warning: the services run as LIBREDI_UID=$(setting LIBREDI_UID), not as you ($(id -u)):" \
    "the folders below must belong to that user." >&2
fi

# The folders, where .env says (the defaults of compose.yaml otherwise).
archive=$(setting LIBREDI_ARCHIVE_PATH)
archive=${archive:-./data/archive}
config=$(setting LIBREDI_CONFIG_PATH)
config=${config:-./config}
owner="$(setting LIBREDI_UID):$(setting LIBREDI_GID)"

mkdir -p "$archive" "$config/connectors" "$config/secrets" "$config/registries" \
  "$config/alerts" "$config/retention"
if [ ! -e "$config/connectors/connectors.json" ]; then
  cp services/connectors/connectors.compose.json "$config/connectors/connectors.json"
  echo "Created $config/connectors/connectors.json, without endpoints: see docs/connectors.md."
fi
if [ "$(id -u)" = 0 ]; then
  # The archive keeps its content's owners: only its folder is given.
  chown "$owner" "$archive"
  chown -R "$owner" "$config"
fi

# For compose.monitoring.yaml. Its data is the user's, like the archive.
alertmanager_data=$(setting LIBREDI_ALERTMANAGER_DATA_PATH)
alertmanager_data=${alertmanager_data:-./data/alertmanager}
metrics=$(setting LIBREDI_METRICS_PATH)
metrics=${metrics:-./data/metrics}
mkdir -p "$config/alertmanager" "$alertmanager_data" "$metrics"
if [ ! -e "$config/alertmanager/alertmanager.yml" ]; then
  cp infra/observability/alertmanager/alertmanager.example.yml "$config/alertmanager/alertmanager.yml"
  echo "Created $config/alertmanager/alertmanager.yml: set its receivers to use compose.monitoring.yaml (docs/monitoring.md)."
fi
# Its secrets, beside it, stay the user's: the folder is closed to the others.
chmod 700 "$config/alertmanager"
# With compose.monitoring.yaml, a copy still as shipped sends to nobody: say so at each run.
case ":$(setting COMPOSE_FILE):" in
  *:compose.monitoring.yaml:*)
    # Not the comments: the example's own say example.com.
    if grep -v '^[[:space:]]*#' "$config/alertmanager/alertmanager.yml" | grep -q 'example\.com'; then
      echo "Warning: $config/alertmanager/alertmanager.yml still sends to example.com: no alert reaches you until you set its receivers (docs/monitoring.md#receivers)." >&2
    fi
    # The heartbeat receiver with no integration (a list item, or a flow list that is not empty,
    # under a *_configs key): the dead man's switch watches nothing. A heuristic on the shapes the
    # example and its edits take, the same as scripts/check-stack.sh, not a YAML parser.
    if ! awk '
      /^[[:space:]]*-[[:space:]]*name:[[:space:]]*["'"'"']?heartbeat["'"'"']?[[:space:]]*(#.*)?$/ { inside = 1; next }
      inside && (/^[[:space:]]*-[[:space:]]*name:/ || /^[a-z]/) { inside = 0 }
      inside && /^[[:space:]]*[a-z_]+_configs:[[:space:]]*\[[[:space:]]*[^][:space:]]/ { found = 1 }
      inside && /^[[:space:]]*[a-z_]+_configs:[[:space:]]*(#.*)?$/ { pending = 1; next }
      inside && pending && /^[[:space:]]*#/ { next }
      inside && pending && /^[[:space:]]*-[[:space:]]/ { found = 1 }
      inside && pending && /^[[:space:]]*[a-z_]+:/ && !/^[[:space:]]*-/ { pending = 0 }
      END { exit !found }' "$config/alertmanager/alertmanager.yml"; then
      echo "Warning: the heartbeat receiver of $config/alertmanager/alertmanager.yml is empty: nothing outside this machine notices when it stops (docs/monitoring.md#the-dead-mans-switch)." >&2
    fi
    ;;
esac
if [ "$(id -u)" = 0 ]; then
  chown -R "$owner" "$alertmanager_data" "$config/alertmanager" "$metrics"
fi
# For compose.as2.yaml: the messages on their way, for the connectors and the AS2 gateway only.
case ":$(setting COMPOSE_FILE):" in
  *:compose.as2.yaml:*)
    as2=$(setting LIBREDI_AS2_PATH)
    as2=${as2:-./data/as2}
    mkdir -p "$as2"
    chmod 700 "$as2"
    if [ "$(id -u)" = 0 ]; then
      chown "$owner" "$as2"
    fi
    case "$(setting LIBREDI_AS2_PUBLIC_URL)" in
      https://?* | http://?*) ;;
      *) echo "Warning: set LIBREDI_AS2_PUBLIC_URL in .env, the address partners reach this installation at (docs/as2-gateway.md)." >&2 ;;
    esac
    ;;
esac
echo "The archive is in $archive and the configuration in $config."
