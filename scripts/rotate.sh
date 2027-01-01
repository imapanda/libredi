#!/bin/sh
# Changes one of the secrets of a Libredi installation for a new one, without leaving it unusable on
# the way: each step can be stopped (a cut connection, a full disk, a reboot) and the same command run
# again takes up where it was. When and why to change each: docs/security-operations.md#rotations.
#
#   scripts/rotate.sh database-passwords
#       the passwords of PostgreSQL's owner, of the api, the worker, the connectors and the SFTP
#       gateway. The services restart: about half a minute without service, and nothing is lost.
#   scripts/rotate.sh service-secret
#       CONNECTORS_API_SECRET, which the api and the connectors share. Both restart.
#   scripts/rotate.sh connectors-token [--token-file <file>]
#       the api token that the connectors record files with (intake.token of connectors.json, a
#       file). The new one is in use before the old one is revoked.
#   scripts/rotate.sh sealing-keys
#       a new key pair for the stored secrets of the endpoints, every stored value sealed to it. The
#       old private key stays, until:
#   scripts/rotate.sh sealing-keys --finish --old-keys-kept
#       removes the old private keys, once no stored value needs them and you keep them apart for as
#       long as you keep the backups made with them.
#   scripts/rotate.sh backup-key --recipients <file> --add <file>
#       encrypts the next backups to one more age public key, the one in <file>.
#   scripts/rotate.sh backup-key --recipients <file> --remove <public key> --backups <folder>
#       stops encrypting to an old one, once the newest backup is encrypted to another that stays.
#   scripts/rotate.sh sftp-host-keys --prepare | --switch | --cancel | --back
#       new host keys for the SFTP gateway. --prepare makes them and prints their fingerprints, which
#       you send to every partner with a date; the gateway still presents the old ones. --switch, on
#       that date, presents the new ones. --back returns to those before the last switch, --cancel
#       forgets the prepared ones.
#
# --token-file  an admin token of the api, in a file: default first-admin-token
#
# What is under way is kept in the folder .rotation, readable by you only, and removed at the end;
# scripts/diagnose.sh says when one did not end. No secret is printed, or given on a command line.
# Exits 0 when it is done, 1 when it stopped (it says why, and that the same command goes on), 2 on a
# wrong use.
# shellcheck disable=SC2016 # the programs given to other shells and to Node.js expand there
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  cat >&2 <<'EOF'
Usage: scripts/rotate.sh <what>
  scripts/rotate.sh database-passwords
  scripts/rotate.sh service-secret
  scripts/rotate.sh connectors-token [--token-file <file>]
  scripts/rotate.sh sealing-keys [--finish --old-keys-kept]
  scripts/rotate.sh backup-key --recipients <file> (--add <file> | --remove <public key> --backups <folder>)
  scripts/rotate.sh sftp-host-keys --prepare | --switch | --cancel | --back
EOF
}
wrong() {
  echo "rotate: $*" >&2
  usage
  exit 2
}
what=""
token_file=""
recipients=""
add=""
remove=""
backups=""
finish=""
kept=""
action=""
while [ $# -gt 0 ]; do
  case "$1" in
    database-passwords | service-secret | connectors-token | sealing-keys | backup-key | sftp-host-keys)
      [ -z "$what" ] || wrong "one rotation at a time: $what, then $1"
      what=$1
      shift
      ;;
    --token-file | --recipients | --add | --remove | --backups)
      [ $# -ge 2 ] || wrong "$1 needs a value"
      case "$1" in
        --token-file) token_file=$2 ;;
        --recipients) recipients=$2 ;;
        --add) add=$2 ;;
        --remove) remove=$2 ;;
        --backups) backups=$2 ;;
      esac
      shift 2
      ;;
    --finish) finish=1; shift ;;
    --old-keys-kept) kept=1; shift ;;
    --prepare | --switch | --cancel | --back)
      [ -z "$action" ] || wrong "give one of --prepare, --switch, --cancel and --back"
      action=${1#--}
      shift
      ;;
    -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) wrong "unknown argument $1" ;;
  esac
done
[ -n "$what" ] || wrong "say what to rotate"
# An option of another rotation is a mistake, not something to pass over.
[ -z "$token_file" ] || [ "$what" = connectors-token ] || wrong "--token-file is for connectors-token"
[ -z "$recipients$add$remove$backups" ] || [ "$what" = backup-key ] || wrong "--recipients, --add, --remove and --backups are for backup-key"
[ -z "$finish$kept" ] || [ "$what" = sealing-keys ] || wrong "--finish and --old-keys-kept are for sealing-keys"
[ -z "$action" ] || [ "$what" = sftp-host-keys ] || wrong "--$action is for sftp-host-keys"
[ "$what" != sftp-host-keys ] || [ -n "$action" ] || wrong "sftp-host-keys needs --prepare, --switch, --cancel or --back"
if [ "$what" = backup-key ]; then
  [ -n "$recipients" ] || wrong "backup-key needs --recipients, the file of backup.sh"
  { [ -n "$add" ] && [ -z "$remove" ]; } || { [ -z "$add" ] && [ -n "$remove" ]; } || wrong "backup-key needs one of --add and --remove"
  [ -z "$remove" ] || [ -n "$backups" ] || wrong "--remove needs --backups, to see that the newest backup opens with another key"
  # By absolute path: the rest runs from the folder of the installation.
  for file in "$recipients" ${add:+"$add"}; do
    [ -f "$file" ] && [ -r "$file" ] || wrong "cannot read $file"
  done
  recipients=$(cd "$(dirname "$recipients")" && pwd)/$(basename "$recipients")
  [ -z "$add" ] || add=$(cd "$(dirname "$add")" && pwd)/$(basename "$add")
  if [ -n "$backups" ]; then
    [ -d "$backups" ] || wrong "no folder $backups"
    backups=$(cd "$backups" && pwd)
  fi
fi
if [ -n "$token_file" ]; then
  [ -f "$token_file" ] && [ -r "$token_file" ] || wrong "cannot read $token_file"
  token_file=$(cd "$(dirname "$token_file")" && pwd)/$(basename "$token_file")
fi

cd "$repo"
umask 077
tab=$(printf '\t')
for tool in docker awk sed od flock; do
  command -v "$tool" >/dev/null 2>&1 || { echo "rotate: $tool is needed" >&2; exit 2; }
done
step() { echo "==> $*"; }
fail() {
  echo "rotate: $*" >&2
  [ ! -e ".rotation/$what" ] || echo "rotate: nothing is lost: once that is fixed, run the same command again, and it goes on from there" >&2
  exit 1
}
[ -f .env ] || fail "there is no .env in $repo: is it an installation?"
[ -w .env ] || fail "you cannot write .env: run this as its owner, $(stat -c %U .env)"
mkdir -p .rotation
chmod 700 .rotation
# One rotation at a time: two would write .env over each other. The lock goes with the process.
exec 9>.rotation/lock
flock -n 9 || fail "another rotation is running"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- What every rotation uses ------------------------------------------------------------------------

compose() { docker compose "$@"; }
random() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
# A setting of .env: the last line that sets it, without quotes or a carriage return.
setting() {
  sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/"
}
# The value of NAME=value in the file of a rotation under way.
pending() { sed -n "s/^$1=//p" ".rotation/$what" | head -n 1; }
# Writes its input as the state of this rotation: whole, or not at all.
begin() {
  cat >".rotation/$what.new"
  mv ".rotation/$what.new" ".rotation/$what"
}
end() { rm -f ".rotation/$what"; }
# Sets in .env every NAME=value of a file, in one step: a reader of .env sees all of the old values or
# all of the new ones. No value goes on a command line, which ps shows to every user.
put_settings() {
  awk -v values="$1" '
    BEGIN {
      while ((getline line <values) > 0) {
        name = substr(line, 1, index(line, "=") - 1)
        if (name != "") { value[name] = line; order[++n] = name }
      }
      close(values)
    }
    {
      name = substr($0, 1, index($0, "=") - 1)
      if (name in value) { print value[name]; done[name] = 1 } else print
    }
    END { for (i = 1; i <= n; i++) if (!(order[i] in done)) print value[order[i]] }' .env >.env.new ||
    { rm -f .env.new; fail "cannot write .env.new: is the disk full?"; }
  chmod 600 .env.new
  mv .env.new .env
}
# A variable of this shell wins over .env in Compose: the new value would not be the one used.
not_in_shell() {
  for name in "$@"; do
    [ -z "$(printenv "$name" || true)" ] ||
      fail "$name is set in this shell, and wins over .env: unset $name, then run this again"
  done
}
services=$(compose config --services 2>/dev/null) ||
  fail "Compose cannot read the stack of $repo: scripts/diagnose.sh says why"
runs() { printf '%s\n' "$services" | grep -qx "$1"; }
# Starts what changed, and waits until it is healthy: with the replicas each service has now, which
# `up` would otherwise bring back to one.
up() {
  set --
  for service in $services; do
    replicas=$(compose ps --quiet "$service" 2>/dev/null | grep -c . || true)
    [ "$replicas" -le 1 ] || set -- "$@" --scale "$service=$replicas"
  done
  compose up --detach --wait --wait-timeout 300 "$@" >"$work/up" 2>&1 || {
    tail -n 5 "$work/up" >&2
    fail "the services did not all start again: docker compose ps, and docker compose logs of the one that is not healthy"
  }
}
need_postgres() {
  compose exec -T postgres pg_isready --username=libredi --dbname=libredi >/dev/null 2>&1 ||
    fail "PostgreSQL does not answer: docker compose ps postgres"
}
# SQL on its input, as the superuser over the local socket, which asks for no password.
psql() {
  compose exec -T postgres psql --username=libredi --dbname="${1:-libredi}" --set=ON_ERROR_STOP=1 \
    --quiet --tuples-only --no-align
}

# --- The passwords of the database ------------------------------------------------------------------

# Whether a role logs in over the network with a password, which goes through the environment.
logs_in() {
  id=$(compose ps --quiet postgres | head -n 1)
  PGPASSWORD=$2 docker exec --env PGPASSWORD --env PGCONNECT_TIMEOUT=5 "$id" psql --host=postgres \
    --username="$1" --dbname="$3" --no-password --quiet --command="SELECT 1" >/dev/null 2>&1
}
database_passwords() {
  set -- POSTGRES_PASSWORD LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD LIBREDI_CONNECTORS_DB_PASSWORD
  need_postgres
  gateway=$(echo "SELECT count(*) FROM pg_roles WHERE rolname = 'sftpgo'" | psql) || fail "cannot read the roles of PostgreSQL"
  [ "$gateway" = 0 ] || set -- "$@" SFTPGO_DB_PASSWORD
  not_in_shell "$@"
  # A gateway started with --profile, and not by .env, would keep the old password.
  if [ "$gateway" != 0 ] && ! runs sftp-gateway &&
    [ -n "$(docker ps --quiet --filter "label=com.docker.compose.service=sftp-gateway" --filter "label=com.docker.compose.project=$(project)")" ]; then
    fail "the SFTP gateway runs, and .env does not name its profile: set COMPOSE_PROFILES in .env first (docs/sftp-gateway.md#running-it-with-compose)"
  fi
  if [ ! -f .rotation/database-passwords ]; then
    for name in "$@"; do printf '%s=%s\n' "$name" "$(random 24)"; done | begin
  else
    step "Going on with the change that did not end"
  fi
  # .env first. Stopped here, the running services still log in, and after a reboot too: their
  # containers keep the settings they were made with. Only `docker compose up` needs the rest.
  step "Writing the new passwords to .env"
  put_settings .rotation/database-passwords
  # All the roles in one transaction: none, or all of them. Nothing of it in the log of PostgreSQL,
  # which writes the statement of an error.
  step "Changing them in PostgreSQL"
  {
    echo "SET log_statement = 'none'; SET log_min_error_statement = 'panic'; SET log_min_duration_statement = -1;"
    echo "SET password_encryption = 'scram-sha-256';"
    echo "BEGIN;"
    while IFS='=' read -r name value; do
      case "$name" in
        POSTGRES_PASSWORD) role=libredi ;;
        LIBREDI_API_DB_PASSWORD) role=libredi_api_login ;;
        LIBREDI_WORKER_DB_PASSWORD) role=libredi_worker_login ;;
        LIBREDI_CONNECTORS_DB_PASSWORD) role=libredi_connectors_login ;;
        SFTPGO_DB_PASSWORD) role=sftpgo ;;
        *) continue ;;
      esac
      # Letters and digits only, made above.
      printf "ALTER ROLE %s PASSWORD '%s';\n" "$role" "$value"
    done <.rotation/database-passwords
    echo "COMMIT;"
  } | psql >/dev/null 2>"$work/error" || fail "PostgreSQL refused the new passwords: $(grep -m 1 -o 'ERROR:.*' "$work/error" | cut -c1-200)"
  step "Starting the services again with them"
  up
  step "Checking that each role logs in"
  logs_in libredi "$(pending POSTGRES_PASSWORD)" libredi || fail "the owner (POSTGRES_PASSWORD) cannot log in"
  for service in API WORKER CONNECTORS; do
    role=libredi_$(printf '%s' "$service" | tr '[:upper:]' '[:lower:]')_login
    logs_in "$role" "$(pending "LIBREDI_${service}_DB_PASSWORD")" libredi || fail "$role cannot log in"
  done
  [ "$gateway" = 0 ] || logs_in sftpgo "$(pending SFTPGO_DB_PASSWORD)" sftpgo || fail "sftpgo cannot log in"
  end
  echo "Done: every role of the database has a new password, in .env and in PostgreSQL."
  echo "Keep a copy of .env in your password manager: the one you have no longer opens the database."
}
project() { compose config 2>/dev/null | sed -n 's/^name: *//p' | head -n 1; }

# --- The secret the api and the connectors share ------------------------------------------------------

service_secret() {
  not_in_shell CONNECTORS_API_SECRET
  if [ ! -f .rotation/service-secret ]; then
    printf 'CONNECTORS_API_SECRET=%s\n' "$(random 32)" | begin
  else
    step "Going on with the change that did not end"
  fi
  step "Writing the new secret to .env"
  put_settings .rotation/service-secret
  step "Starting the api and the connectors again with it"
  up
  step "Checking that the connectors take the calls of the api"
  # A test of nothing: 400 once the secret is right, 401 when it is not.
  code=$(compose exec -T api node -e '
    fetch("http://connectors:8080/v1/endpoints/test", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CONNECTORS_API_SECRET}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(10000),
    }).then((r) => console.log(r.status), () => console.log("none"))' 2>/dev/null | tr -d '\r') || code=""
  [ "$code" = 400 ] || fail "the connectors answered ${code:-nothing} to the api with the new secret, and not 400"
  end
  echo "Done: the api and the connectors share a new CONNECTORS_API_SECRET."
}

# --- The token of the connectors ------------------------------------------------------------------------

connectors_token() {
  for tool in curl jq; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"; done
  config=$(setting LIBREDI_CONFIG_PATH)
  config=${config:-./config}
  connectors=$config/connectors/connectors.json
  inside=$(jq -r '.intake.token.file // empty' "$connectors" 2>/dev/null) || fail "cannot read $connectors"
  case "$inside" in
    /etc/libredi/secrets/*) ;;
    "") fail "the connectors do not take their token from a file (intake.token.file of $connectors): change the variable it names by hand (docs/operations.md#api-tokens)" ;;
    *) fail "the token of the connectors is in $inside, which is not in the secrets folder of the installation: change it by hand (docs/operations.md#api-tokens)" ;;
  esac
  file=$config/secrets/${inside#/etc/libredi/secrets/}
  [ -f "$file" ] && [ -w "$file" ] && [ -w "$(dirname "$file")" ] || fail "cannot write $file"
  token_file=${token_file:-first-admin-token}
  [ -r "$token_file" ] || fail "no admin token in $token_file: give one with --token-file"
  api="http://$(compose port proxy 80 2>/dev/null | head -n 1 | sed 's/^0\.0\.0\.0:/127.0.0.1:/')/api"
  host=$(setting LIBREDI_HOSTS)
  host=${host%% *}
  # bearer <file>: the options of curl with the token of a file, never on a command line.
  bearer() {
    token=$(tr -d '\r\n' <"$1")
    case "$token" in libredi_????????????????_*) ;; *) fail "$1 does not hold an api token" ;; esac
    case "$token" in *[!A-Za-z0-9_-]*) fail "$1 does not hold an api token" ;; esac
    printf 'header = "Authorization: Bearer %s"\nheader = "Host: %s"\n' "$token" "${host:-localhost}"
  }
  # ask <method> <path> <curl options file>: the answer in $work/answer, its status printed.
  ask() {
    curl --silent --max-time 30 --config "$3" --request "$1" --output "$work/answer" \
      --write-out '%{http_code}' --header 'content-type: application/json' ${4:+--data-binary "@$4"} "$api$2" 2>/dev/null || true
  }
  bearer "$token_file" >"$work/admin"
  status=$(ask GET /auth/me "$work/admin")
  [ "$status" = 200 ] || fail "the api answers $status to the token of $token_file"
  [ "$(jq -r .role "$work/answer")" = admin ] || fail "the token of $token_file is not an admin's"

  if [ ! -f .rotation/connectors-token ]; then
    old=$(tr -d '\r\n' <"$file" | cut -d_ -f2)
    step "Making a new token like the one in use ($old)"
    status=$(ask GET /tokens "$work/admin")
    [ "$status" = 200 ] || fail "the api answers $status to the list of the tokens"
    # The same name, role, environments and duration; the one in use still works, expired or not.
    jq -e --arg id "$old" 'first(.items[] | select(.id == $id)) |
      {name, role, environments, expiresInDays: (if .expiresAt == null then 365 else
        (((.expiresAt | sub("\\.[0-9]+"; "") | fromdateiso8601) - (.createdAt | sub("\\.[0-9]+"; "") | fromdateiso8601)) / 86400 | round |
          if . < 1 then 1 elif . > 3650 then 3650 else . end) end)}' "$work/answer" >"$work/wanted" ||
      fail "the api does not know the token of $file ($old), or your admin token does not have its environments: make one by hand (docs/operations.md#api-tokens)"
    status=$(ask POST /tokens "$work/admin" "$work/wanted")
    [ "$status" = 201 ] || fail "the api answers $status to the new token: $(jq -r '.title // empty' "$work/answer" 2>/dev/null | cut -c1-200)"
    # Kept before anything uses it. Stopped just before this line, a token that nobody knows is left,
    # which the list of the console shows unused: the one in use still works, and the next run
    # makes another.
    jq -r --arg old "$old" '"OLD=\($old)\nNEW=\(.token.id)\nSECRET=\(.secret)"' "$work/answer" | begin
  else
    step "Going on with the change that did not end"
  fi
  old=$(pending OLD)
  step "Giving it to the connectors"
  pending SECRET | tr -d '\n' >"$file.new"
  chmod "$(stat -c %a "$file")" "$file.new"
  [ "$(id -u)" != 0 ] || chown "$(stat -c %u:%g "$file")" "$file.new"
  mv "$file.new" "$file"
  # They read their files when they start.
  compose restart connectors >/dev/null 2>&1 || fail "the connectors did not restart: docker compose logs connectors"
  up
  step "Checking that the api takes it from them"
  compose exec -T connectors /connectors check-endpoints >"$work/checked" 2>/dev/null || true
  grep -q "^[a-z]*${tab}intake/" "$work/checked" || fail "the connectors did not say whether the api takes their token"
  ! grep -q "^fail${tab}intake/" "$work/checked" ||
    fail "the api does not take the files of the connectors: $(grep -m 1 "^fail${tab}intake/" "$work/checked" | cut -f 2,3)"
  # Only now: until here, either token records files.
  step "Revoking the old one ($old)"
  status=$(ask DELETE "/tokens/$old" "$work/admin")
  case "$status" in 204 | 404) ;; *) fail "the api answers $status to the revocation of $old" ;; esac
  end
  echo "Done: the connectors record files with the token $(cut -d_ -f2 "$file"), and $old is revoked."
}

# --- The sealing keys of the stored secrets ---------------------------------------------------------------

# How many stored secrets are not sealed to a key: those of an older key, and of a format before.
sealed_otherwise() {
  echo "SELECT count(*) FROM api.endpoint_secrets WHERE split_part(sealed, '.', 2) <> '$1' OR sealed NOT LIKE 'lsec2.%'" | psql
}
sealing_keys() {
  not_in_shell LIBREDI_SEAL_PRIVATE_KEYS LIBREDI_SEAL_PUBLIC_KEY
  need_postgres
  keys=$(setting LIBREDI_SEAL_PRIVATE_KEYS)
  [ -n "$keys" ] || fail "there is no sealing key in .env: scripts/init-env.sh makes the first one"
  if [ -n "$finish" ]; then
    [ ! -f .rotation/sealing-keys ] || fail "the new key is not in place yet: run scripts/rotate.sh sealing-keys first"
    current=${keys%%,*}
    id=${current%%:*}
    case "$id" in '' | *[!a-z0-9-]*) fail "the id of the first sealing key of .env cannot be used" ;; esac
    [ "$current" != "$keys" ] || { echo "Nothing to do: .env holds one sealing key, $id."; return 0; }
    left=$(sealed_otherwise "$id") || fail "cannot read the stored secrets"
    [ "$left" = 0 ] || fail "$left stored secrets are sealed to another key than $id: run scripts/rotate.sh sealing-keys again, or store them again (docs/operations.md#the-sealing-keys-of-the-secrets)"
    old=$(printf '%s' "${keys#*,}" | tr ',' '\n' | cut -d: -f1 | tr '\n' ' ')
    if [ -z "$kept" ]; then
      fail "the backups made before the rotation hold secrets that only the old keys open (${old% }). Copy LIBREDI_SEAL_PRIVATE_KEYS of .env to your password manager, for as long as you keep those backups, then add --old-keys-kept"
    fi
    step "Removing the old private keys from .env: ${old% }"
    printf 'LIBREDI_SEAL_PRIVATE_KEYS=%s\n' "$current" >"$work/settings"
    put_settings "$work/settings"
    up
    echo "Done: .env holds one sealing key, $id."
    return 0
  fi
  [ -z "$kept" ] || wrong "--old-keys-kept goes with --finish"
  if [ ! -f .rotation/sealing-keys ]; then
    id=$(date -u +%Y-%m-%d)
    n=1
    while printf ',%s' "$keys" | grep -q ",$id:"; do
      n=$((n + 1))
      id=$(date -u +%Y-%m-%d)-$n
    done
    step "Making a new key pair, $id"
    LIBREDI_SEAL_PRIVATE_KEYS="$id:$(head -c 32 /dev/urandom | base64 | tr -d '\n'),$keys"
    export LIBREDI_SEAL_PRIVATE_KEYS
    # Its public key, as the connectors themselves read it: the value goes through the environment.
    public=$(compose run --rm --no-deps -T connectors seal-public-key 2>/dev/null |
      sed -n 's/^LIBREDI_SEAL_PUBLIC_KEY=//p' | tr -d '\r') || public=""
    case "$public" in "$id:"*) ;; *) fail "the connectors did not give the public key of the new key: docker compose run --rm --no-deps connectors seal-public-key" ;; esac
    printf 'LIBREDI_SEAL_PRIVATE_KEYS=%s\nLIBREDI_SEAL_PUBLIC_KEY=%s\n' "$LIBREDI_SEAL_PRIVATE_KEYS" "$public" | begin
    # The shell would win over .env from here on.
    unset LIBREDI_SEAL_PRIVATE_KEYS
  else
    step "Going on with the change that did not end"
  fi
  id=$(pending LIBREDI_SEAL_PUBLIC_KEY)
  id=${id%%:*}
  # Both lines at once: a public key whose private key the connectors do not have would stop them.
  step "Writing the pair to .env, before the keys in use: whatever they sealed still opens"
  put_settings .rotation/sealing-keys
  step "Starting the api and the connectors again with it"
  up
  step "Sealing the stored secrets again, to $id"
  tries=0
  while :; do
    compose run --rm -T connectors rewrap-secrets >"$work/rewrap" 2>&1 ||
      fail "some stored secrets could not be sealed again: $(grep -m 1 -o '"msg":.*' "$work/rewrap" | cut -c1-300). Store them again (docs/operations.md#the-sealing-keys-of-the-secrets)"
    left=$(sealed_otherwise "$id") || fail "cannot read the stored secrets"
    [ "$left" != 0 ] || break
    # An admin stored one meanwhile, through an api that still had the old key.
    tries=$((tries + 1))
    [ "$tries" -lt 5 ] || fail "$left stored secrets are still sealed to another key"
    sleep 2
  done
  end
  echo "Done: every stored secret is sealed to the new key $id, and the old private key still opens what was."
  echo "Next:"
  echo "  1. copy LIBREDI_SEAL_PRIVATE_KEYS of .env to your password manager, old keys included: the backups"
  echo "     made until now open with them only;"
  echo "  2. make a backup (scripts/backup.sh);"
  echo "  3. scripts/rotate.sh sealing-keys --finish --old-keys-kept, which removes the old keys from .env."
}

# --- The age key of the backups ------------------------------------------------------------------------------

public_keys() { grep -v -E '^[[:space:]]*(#|$)' "$1" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'; }
# Writes the recipients file from $work/recipients, after a trial: a line that age does not take would
# fail the backup of the night. Its comments stay.
write_recipients() {
  image=$(compose config --images postgres 2>/dev/null | grep postgres | head -n 1)
  echo trial | docker run --rm --interactive --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --user "$(id -u):$(id -g)" \
    --volume "$work/recipients:/run/libredi/recipients:ro" --entrypoint age "$image" \
    --encrypt --recipients-file /run/libredi/recipients >/dev/null 2>"$work/error" ||
    fail "age does not take these keys: $(tail -n 1 "$work/error" | cut -c1-200)"
  [ -w "$recipients" ] && [ -w "$(dirname "$recipients")" ] ||
    fail "you cannot write $recipients: run this as its owner, $(stat -c %U "$recipients")"
  cp "$work/recipients" "$recipients.new"
  chmod "$(stat -c %a "$recipients")" "$recipients.new"
  [ "$(id -u)" != 0 ] || chown "$(stat -c %u:%g "$recipients")" "$recipients.new"
  mv "$recipients.new" "$recipients"
}
backup_key() {
  case "$recipients" in *:* | *,*) fail "the path of the recipients file may not hold ':' or ','" ;; esac
  ! grep -q 'AGE-SECRET-KEY-' "$recipients" ${add:+"$add"} ||
    fail "one of these files holds a private key: give public keys only (age-keygen -y), and keep the private key off this machine"
  cp "$recipients" "$work/recipients"
  if [ -n "$add" ]; then
    new=$(public_keys "$add")
    [ "$(printf '%s\n' "$new" | grep -c .)" = 1 ] || fail "$add must hold one public key, on a line of its own"
    case "$new" in age1*) ;; *) fail "$add does not hold an age public key (age1...)" ;; esac
    if public_keys "$recipients" | grep -qxF "$new"; then
      echo "Nothing to do: $recipients has this key already."
      return 0
    fi
    [ -z "$(tail -c 1 "$work/recipients")" ] || echo >>"$work/recipients"
    printf '%s\n' "$new" >>"$work/recipients"
    write_recipients
    echo "Done: the next backups open with the new private key, and with those before it."
    echo "Next:"
    echo "  1. make a backup (scripts/backup.sh), and check it with the new private key where that is"
    echo "     (scripts/verify-backup.sh --identity): a key that opens nothing shows then, not in a disaster;"
    echo "  2. remove the old public key: scripts/rotate.sh backup-key --recipients $recipients --remove <old key> --backups <folder>."
    return 0
  fi
  public_keys "$recipients" | grep -qxF "$remove" || fail "$recipients does not have this key"
  public_keys "$recipients" | grep -vxF "$remove" >"$work/stay" || fail "it is the only key of $recipients: add the new one first (--add)"
  newest=$(find "$backups" -mindepth 2 -maxdepth 2 -name backup.txt 2>/dev/null | while IFS= read -r file; do
    printf '%s %s\n' "$(sed -n 's/^created: //p' "$file")" "$file"
  done | sort | tail -n 1 | cut -d' ' -f2-)
  [ -n "$newest" ] || fail "no backup in $backups"
  # Otherwise no backup would open without the key that is removed.
  sed 's/^[[:space:]]*//' "$newest" | grep -qxF -f "$work/stay" ||
    fail "the newest backup ($(basename "$(dirname "$newest")")) is not encrypted to a key that stays: make a backup first, and check it with the new private key"
  awk -v gone="$remove" '{ line = $0; gsub(/^[ \t]+|[ \t\r]+$/, "", line) } line != gone' "$recipients" >"$work/recipients"
  write_recipients
  echo "Done: the next backups no longer open with that key. Keep its private key for as long as you keep the backups made before."
}

# --- The host keys of the SFTP gateway -----------------------------------------------------------------------

# In the volume of the gateway: next/, the keys prepared, and previous/, those before the last switch.
# next/ holds the file `switching` from the moment the keys in use are kept, and `back` when it is
# made by --back. It goes at the end, in one step: as long as it is there, the switch goes on. The
# running gateway holds its keys in memory: what changes here counts when it restarts.
host_keys='id_rsa id_ecdsa id_ed25519'
# A command in a container of the gateway's image, as its user, with its volume and no network.
in_volume() {
  docker run --rm --interactive --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --volume "$volume:/keys" --workdir /keys \
    --env "KEYS=$host_keys" --entrypoint sh "$image" -euc "$1"
}
fingerprints() { ssh-keygen -lf "$1" | grep -o 'SHA256:[A-Za-z0-9+/]*' | sort -u; }
sftp_host_keys() {
  for tool in ssh-keygen ssh-keyscan; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed: install openssh-client"; done
  runs sftp-gateway || fail "this stack has no SFTP gateway (COMPOSE_PROFILES of .env)"
  config=$(setting LIBREDI_CONFIG_PATH)
  config=${config:-./config}
  image=$(compose config --images sftp-gateway 2>/dev/null | grep sftpgo | head -n 1)
  volume=$(docker volume ls --quiet --filter "label=com.docker.compose.project=$(project)" --filter "label=com.docker.compose.volume=sftpgo-keys")
  [ -n "$volume" ] || fail "the gateway has no volume of host keys: start it once"
  state=$(in_volume 'for name in next previous next/switching next/back gone; do [ ! -e "$name" ] || echo "${name#next/}"; done; for key in $KEYS; do [ -s "$key" ] || echo missing; done' | sort -u | tr '\n' ' ') ||
    fail "cannot read the volume of the gateway's host keys"
  # A switch stopped on its last step: all is in place, and only the folder it emptied is left.
  case "$state" in
    *gone*)
      in_volume 'rm -rf gone' || fail "cannot write in the volume of the gateway"
      case "$action:$state" in
        switch:*next* | back:*next* | prepare:* | cancel:*) ;;
        *) echo "Done already: the gateway presents the host keys of $config/sftp-host-keys."; return 0 ;;
      esac
      ;;
  esac
  case "$action" in
    prepare)
      case "$state" in *switching*) fail "a switch did not end: scripts/rotate.sh sftp-host-keys --switch goes on with it" ;; esac
      case "$state" in *next*) fail "new keys are prepared already ($config/sftp-host-keys.next): --switch to them, or --cancel them" ;; esac
      case "$state" in *missing*) fail "the gateway does not have its three host keys yet: start it once, and wait until it is healthy" ;; esac
      step "Making new host keys"
      mkdir "$work/next"
      ssh-keygen -q -t rsa -b 3072 -N '' -C '' -f "$work/next/id_rsa"
      ssh-keygen -q -t ecdsa -b 256 -N '' -C '' -f "$work/next/id_ecdsa"
      ssh-keygen -q -t ed25519 -N '' -C '' -f "$work/next/id_ed25519"
      # Whole or not at all: the folder gets its name once every key is in it.
      tar -C "$work/next" -cf - . | in_volume 'rm -rf next.new; mkdir next.new; tar -C next.new -xf -; for key in $KEYS; do [ -s "next.new/$key" ]; chmod 600 "next.new/$key"; done; mv next.new next' ||
        fail "cannot write the new keys in the volume of the gateway"
      for key in $host_keys; do ssh-keygen -lf "$work/next/$key.pub"; done >"$config/sftp-host-keys.next"
      echo "Done: the gateway still presents its old keys. The fingerprints of the new ones, also in $config/sftp-host-keys.next:"
      sed 's/^/  /' "$config/sftp-host-keys.next"
      echo "Next: send them to every partner with the date of the change, by another way than SFTP"
      echo "(docs/security-operations.md#new-host-keys-for-the-sftp-gateway has the text), then, on that date:"
      echo "  scripts/rotate.sh sftp-host-keys --switch"
      return 0
      ;;
    cancel)
      case "$state" in *switching*) fail "a switch did not end: scripts/rotate.sh sftp-host-keys --switch goes on with it" ;; esac
      in_volume 'rm -rf next next.new' || fail "cannot write in the volume of the gateway"
      rm -f "$config/sftp-host-keys.next"
      echo "Done: no new host keys are prepared. Tell the partners you wrote to."
      return 0
      ;;
    back)
      case "$state" in
        *switching* | *back*) ;;
        *next*) fail "new keys are prepared: --cancel them first" ;;
        *previous*) in_volume 'rm -rf next.new; cp -a previous next.new; : >next.new/back; mv next.new next' || fail "cannot write in the volume of the gateway" ;;
        *) fail "there are no keys before these" ;;
      esac
      ;;
    switch) case "$state" in *next*) ;; *) fail "no new keys are prepared: --prepare makes them" ;; esac ;;
  esac
  # The keys in use are kept once, before the first of them is replaced: a second run, after one that
  # stopped half-way, would otherwise keep a mix of both.
  step "Putting the keys in place"
  in_volume '
    if [ ! -e next/switching ]; then
      rm -rf previous.new; mkdir previous.new
      for key in $KEYS; do cp -p "$key" previous.new/; [ ! -e "$key.pub" ] || cp -p "$key.pub" previous.new/; done
      rm -rf previous; mv previous.new previous
      : >next/switching
    fi
    for key in $KEYS; do
      for file in "$key" "$key.pub"; do
        [ -e "next/$file" ] || continue
        cp -p "next/$file" "$file.new"; mv -f "$file.new" "$file"
      done
    done' || fail "cannot write in the volume of the gateway"
  in_volume 'for key in $KEYS; do cat "next/$key.pub"; done' >"$work/presented.pub" || fail "cannot read the new public keys"
  while IFS= read -r line; do
    printf '%s\n' "$line" >"$work/one.pub"
    ssh-keygen -lf "$work/one.pub"
  done <"$work/presented.pub" >"$work/expected"
  step "Starting the gateway again"
  compose restart sftp-gateway >/dev/null 2>&1 || fail "the gateway did not restart: docker compose logs sftp-gateway"
  up
  at=$(compose port sftp-gateway 2022 2>/dev/null | head -n 1)
  port=${at##*:}
  address=${at%:*}
  case "$address" in 0.0.0.0) address=127.0.0.1 ;; "[::]" | "::") address=::1 ;; esac
  ssh-keyscan -T 10 -p "$port" "$address" 2>/dev/null >"$work/scan" || true
  ssh-keygen -lf "$work/scan" 2>/dev/null | grep -o 'SHA256:[A-Za-z0-9+/]*' | sort -u >"$work/shown" || true
  grep -o 'SHA256:[A-Za-z0-9+/]*' "$work/expected" | sort -u >"$work/wanted"
  [ -z "$(grep -vxF -f "$work/shown" "$work/wanted" || true)" ] && [ -s "$work/shown" ] ||
    fail "the gateway does not present the keys put in place, on port $port"
  cp "$work/expected" "$config/sftp-host-keys.new"
  mv "$config/sftp-host-keys.new" "$config/sftp-host-keys"
  rm -f "$config/sftp-host-keys.next"
  in_volume 'rm -rf gone; mv next gone; rm -rf gone' || fail "cannot write in the volume of the gateway"
  echo "Done: the gateway presents these host keys, recorded in $config/sftp-host-keys:"
  sed 's/^/  /' "$config/sftp-host-keys"
  echo "A partner that pinned the others is refused by its own program until it takes these. The keys"
  echo "before them are kept: scripts/rotate.sh sftp-host-keys --back returns to them."
}

case "$what" in
  database-passwords) database_passwords ;;
  service-secret) service_secret ;;
  connectors-token) connectors_token ;;
  sealing-keys) sealing_keys ;;
  backup-key) backup_key ;;
  sftp-host-keys) sftp_host_keys ;;
esac
