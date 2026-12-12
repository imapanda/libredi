#!/bin/sh
# Prepares a Compose installation (compose.yaml, docs/install.md), and never overwrites what exists:
#
# - .env, from .env.example, with random passwords for PostgreSQL and for the login roles of the
#   api, the worker and the connectors, a first admin API token (libredi_<16 hex>_<43 base64url>, the
#   format services/api/src/auth/tokens.ts reads), a random secret shared by the api and the
#   connectors, a first master key of the endpoints' secrets, and the user and group the services
#   run as;
# - in a .env made by an earlier version, the required settings it lacks, generated the same way
#   (a setting it has is left as it is);
# - the archive folder and the configuration folder, with a configuration of the connectors that
#   has no endpoint yet (services/connectors/connectors.compose.json);
# - for compose.monitoring.yaml (docs/monitoring.md): the configuration of Alertmanager, from
#   infra/observability/alertmanager/alertmanager.example.yml, its data folder, and the folder that
#   node_exporter reads the scripts' figures from.
#
# Run it again after an upgrade: it only adds what is missing.
set -eu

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
trap 'rm -f .env.new' EXIT
# A master key of the endpoints' secrets: 32 random bytes in standard base64, named after the month
# (docs/operations.md, the master key of the secrets).
master_key() { printf '%s:%s' "$(date +%Y-%m)" "$(head -c 32 /dev/urandom | base64 | tr -d '\n')"; }

if [ ! -e .env ]; then
  token_id=$(hex 8)
  # 33 random bytes give 44 base64 characters without padding; the token keeps 43 (256 bits).
  token_secret=$(head -c 33 /dev/urandom | base64 | tr -d '\n' | tr '+/' '-_' | cut -c 1-43)
  sed -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(hex 24)/" \
    -e "s/^LIBREDI_API_DB_PASSWORD=.*/LIBREDI_API_DB_PASSWORD=$(hex 24)/" \
    -e "s/^LIBREDI_WORKER_DB_PASSWORD=.*/LIBREDI_WORKER_DB_PASSWORD=$(hex 24)/" \
    -e "s/^LIBREDI_CONNECTORS_DB_PASSWORD=.*/LIBREDI_CONNECTORS_DB_PASSWORD=$(hex 24)/" \
    -e "s/^LIBREDI_UID=.*/LIBREDI_UID=$uid/" \
    -e "s/^LIBREDI_GID=.*/LIBREDI_GID=$gid/" \
    -e "s/^LIBREDI_ADMIN_TOKEN=.*/LIBREDI_ADMIN_TOKEN=libredi_${token_id}_${token_secret}/" \
    -e "s/^CONNECTORS_API_SECRET=.*/CONNECTORS_API_SECRET=$(hex 32)/" \
    -e "s|^LIBREDI_MASTER_KEYS=.*|LIBREDI_MASTER_KEYS=$(master_key)|" \
    .env.example >.env
  echo "Created .env with random passwords (PostgreSQL and the services' login roles), a first admin API token (LIBREDI_ADMIN_TOKEN), the connectors' service secret (CONNECTORS_API_SECRET), a master key of the endpoints' secrets (LIBREDI_MASTER_KEYS: keep a copy apart from the backups), and LIBREDI_UID=$uid, LIBREDI_GID=$gid."
else
  # A .env of an earlier version: give the required settings it lacks a value, as a new one would
  # have. A setting with a value is never changed; one present but empty is filled in place.
  add() {
    if grep -q "^$1=..*" .env; then
      return 0
    fi
    if grep -q "^$1=\$" .env; then
      # | as the delimiter: a value may hold a / (a master key is base64).
      sed "s|^$1=\$|$1=$2|" .env >.env.new
      cat .env.new >.env
      rm -f .env.new
    else
      # A .env edited by hand may not end with a new line: the setting must not join the last one.
      [ -z "$(tail -c 1 .env)" ] || echo >>.env
      printf '%s=%s\n' "$1" "$2" >>.env
    fi
    echo "Added $1 to .env."
  }
  add LIBREDI_API_DB_PASSWORD "$(hex 24)"
  add LIBREDI_WORKER_DB_PASSWORD "$(hex 24)"
  add LIBREDI_CONNECTORS_DB_PASSWORD "$(hex 24)"
  add LIBREDI_UID "$uid"
  add LIBREDI_GID "$gid"
  add LIBREDI_MASTER_KEYS "$(master_key)"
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
echo "The archive is in $archive and the configuration in $config."
