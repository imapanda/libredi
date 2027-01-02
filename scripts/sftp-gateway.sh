#!/bin/sh
# Sets up the SFTP gateway (SFTPGo) for Libredi through its REST API (docs/install.md, "First partner
# over SFTP"; docs/sftp-gateway.md). Each command can be run again: it updates what is there.
#
#   scripts/sftp-gateway.sh rules [--hook <URL>] [--keep-processed <days>] [--keep-out <days>]
#       The event rules of infra/sftpgo/upload-rule.json, which hand each file uploaded into an in/
#       folder to the connectors, with the password of config/secrets/sftpgo-hook-password. --hook is
#       the connectors' hook as the gateway reaches it, when it is not Compose's. --keep-processed
#       adds a rule that deletes, every night, the files of in/.processed uploaded more days ago:
#       copies of what the archive holds, which otherwise stay for ever; and counts again what each
#       user holds, for its quota. --keep-out does the same for the files of out/, which a partner
#       deletes once it took them: those left after so many days, taken or not. With 0, the rule goes.
#   scripts/sftp-gateway.sh sweeper [--new-key]
#       The account of the connectors, libredi-sweeper, which sends again the files whose call failed
#       and delivers the files for a user into its out/ folder: it reaches the in/ and out/ folders
#       only, with an API key only. Its key goes to
#       config/secrets/sftpgo-api-key, unless the file holds a key of the account already. Another
#       key is made when the file holds none, or one that is not the account's, and with --new-key: the
#       key that was there, and every other key of the account, are then deleted from the gateway.
#   scripts/sftp-gateway.sh user <name> [--key <file>] [--address <CIDR>]... [--sessions <n>]
#       [--quota <GB>] [--disable | --enable]
#       The user of a partner, or of the ERP: it logs in with the public keys of the file (one a
#       line), from the addresses given, with at most n sessions at once (2); it puts files in in/ and
#       renames them there, overwrites none, and takes files from out/, and deletes them there. No
#       file is over the 50 MiB that the connectors take, and all of its files, those of in/.processed
#       and out/ included, hold in the quota (0 for none), which also bounds their number: 700,000, the
#       20,000 files a day that the api takes of a partner, for more than a month.
#       A user that exists keeps what is not given. Disabled, or given other keys, its open sessions
#       are closed. One that has a password and no key keeps its password login while
#       LIBREDI_SFTP_PASSWORD_LOGIN is true, until it is given a key. While the sweeper has no account
#       in connectors.json, it acts as the user, which keeps what that takes.
#
# Run it on the machine of the installation, with the gateway's REST API on 127.0.0.1:8090 (or at
# SFTPGO_API) and the password of its administrator (admin, or SFTPGO_ADMIN) in SFTPGO_ADMIN_PASSWORD,
# of .env or the environment. Needs curl and jq, and docker compose for `user` (the user's folders).
# It prints no secret.
set -eu

cd "$(dirname "$0")/.."

usage() {
  echo "Usage: scripts/sftp-gateway.sh rules [--hook <URL>] [--keep-processed <days>] [--keep-out <days>] | sweeper [--new-key] | user <name> [--key <file>] [--address <CIDR>]... [--sessions <n>] [--quota <GB>] [--disable | --enable]" >&2
  exit 2
}
fail() { echo "sftp-gateway: $*" >&2; exit 1; }
[ $# -gt 0 ] || usage
command=$1
shift
for tool in curl jq; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"; done

# A setting: the environment's, or the last line of .env that sets it, without quotes, a comment or a
# carriage return.
setting() {
  value=$(printenv "$1" || true)
  if [ -n "$value" ]; then
    printf '%s\n' "$value"
    return
  fi
  sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1 | tr -d '\r' |
    sed -e 's/[[:space:]][[:space:]]*#.*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\\1/"
}
config=$(setting LIBREDI_CONFIG_PATH)
config=${config:-./config}
secrets=$config/secrets
new_key=$secrets/.sftpgo-api-key.new
api=${SFTPGO_API:-http://127.0.0.1:8090/api/v2}
case "$api" in
  https://* | http://127.0.0.1[:/]* | http://localhost[:/]* | "http://[::1]"[:/]*) ;;
  *) fail "$api: the administrator's password goes over https, or to this machine only" ;;
esac
account=libredi-sweeper
home=/srv/sftpgo

work=$(mktemp -d)
trap 'rm -rf "$work" "$new_key"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 131' QUIT
trap 'exit 143' TERM
umask 077

# The administrator's token, from its password: neither is on a command line.
login() {
  password=$(setting SFTPGO_ADMIN_PASSWORD)
  [ -n "$password" ] || fail "no SFTPGO_ADMIN_PASSWORD in .env: open the gateway's administration first (docs/install.md#first-partner-over-sftp, step 2)"
  printf 'user = "%s:%s"\n' "${SFTPGO_ADMIN:-admin}" "$(printf '%s' "$password" | sed 's/[\\"]/\\&/g')" |
    curl --silent --show-error --fail --max-time 30 --config - --output "$work/token" "$api/token" ||
    fail "the gateway does not answer at $api, or refuses its administrator"
  printf 'Authorization: Bearer %s\n' "$(jq -r .access_token "$work/token")" >"$work/auth"
  rm -f "$work/token"
}
# One call, its body on standard input (none for GET and DELETE): the answer goes to $work/answer and
# its status to $status.
request() {
  method=$1 route=$2
  set -- --silent --show-error --max-time 30 --request "$method" --header "@$work/auth" \
    --output "$work/answer" --write-out '%{http_code}'
  case "$method" in
    GET | DELETE) ;;
    *) set -- "$@" --header 'Content-Type: application/json' --data-binary @- ;;
  esac
  status=$(curl "$@" "$api/$route") || fail "the gateway does not answer at $api"
}
# The same, for a call that must succeed: $3 says what it does.
must() {
  request "$1" "$2"
  case "$status" in
    2*) ;;
    *) fail "cannot $3: HTTP $status, $(jq -r '[.message, .error] | map(select(. != null and . != "")) | join(": ")' "$work/answer" 2>/dev/null || true)" ;;
  esac
}
exists() {
  request GET "$1"
  case "$status" in
    200) return 0 ;;
    404) return 1 ;;
    *) fail "cannot read $1: HTTP $status" ;;
  esac
}
# Creates or replaces the object of $work/body, by its name, in the collection $1; $3 is the query of
# a replacement.
put() {
  collection=$1 name=$2
  if exists "$collection/$name"; then
    must PUT "$collection/$name${3:-}" "update $name" <"$work/body"
  else
    must POST "$collection" "create $name" <"$work/body"
  fi
}

rules() {
  hook="" keep="" keep_out=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --hook) [ $# -ge 2 ] || usage; hook=$2; shift 2 ;;
      --keep-processed) [ $# -ge 2 ] || usage; keep=$2; shift 2 ;;
      --keep-out) [ $# -ge 2 ] || usage; keep_out=$2; shift 2 ;;
      *) usage ;;
    esac
  done
  for days in "$keep" "$keep_out"; do
    case "$days" in *[!0-9]* | 0?* | ??????*) fail "--keep-processed and --keep-out are a number of days, or 0 to keep the files" ;; esac
  done
  file=infra/sftpgo/upload-rule.json
  [ -s "$secrets/sftpgo-hook-password" ] || fail "no $secrets/sftpgo-hook-password: make it first (docs/install.md#first-partner-over-sftp, step 4)"
  login
  # The actions first: a rule names its actions.
  for kind in event_actions event_rules; do
    collection=$(printf '%s' "$kind" | tr -d _)
    must GET "$collection?limit=500" "list the $collection"
    jq -r '.[].name' "$work/answer" >"$work/there"
    # Two lines for each object: its name, and the whole of it.
    jq -r --arg kind "$kind" --arg hook "$hook" --rawfile password "$secrets/sftpgo-hook-password" '
      .[$kind][]
      | if .type == 1 then .options.http_config.password.payload = ($password | rtrimstr("\n"))
          | if $hook != "" then .options.http_config.endpoint = $hook else . end
        else . end
      | .name, tojson' "$file" >"$work/objects"
    while IFS= read -r name && IFS= read -r object; do
      printf '%s' "$object" >"$work/body"
      if grep -qxF -e "$name" "$work/there"; then
        must PUT "$collection/$name" "update $name" <"$work/body"
      else
        must POST "$collection" "create $name" <"$work/body"
      fi
    done <"$work/objects"
    rm -f "$work/objects"
  done
  rm -f "$work/body"
  # Out of step: the files of out/ first, then those of in/.processed, and the count of what is left.
  clean out 2 /out "$keep_out"
  clean processed 3 /in/.processed "$keep"
  echo "The rules $(jq -r '[.event_rules[].name] | join(" and ")' "$file") are set."
}

# Sets, or removes, the rule libredi-clean-$1 that deletes, every night at $2 (UTC), the files of the
# folder $3 written more than $4 days ago; does nothing when $4 is not given.
clean() {
  cleaning=libredi-clean-$1 counting=libredi-count-files
  folder=${3#/}
  if [ "$4" = 0 ]; then
    for object in "eventrules/$cleaning" "eventactions/$cleaning"; do
      ! exists "$object" || must DELETE "$object" "delete $object"
    done
    echo "The files of $folder stay until they are deleted."
  elif [ -n "$4" ]; then
    jq -n --arg name "$cleaning" --arg path "$3" --argjson days "$4" '{name: $name, type: 8,
      description: "Delete the files of \($path) written more than \($days) days ago",
      options: {retention_config: {folders: [{path: $path, retention: ($days * 24)}]}}}' >"$work/body"
    put eventactions "$cleaning"
    # SFTPGo takes off a user what it deletes, and does not add what the connectors write in its out/:
    # a user would end with a quota without end. So it counts again.
    jq -n --arg name "$counting" '{name: $name, type: 5,
      description: "Count again the files of each user, for its quota"}' >"$work/body"
    put eventactions "$counting"
    # Every user but the account of the sweeper.
    jq -n --arg name "$cleaning" --arg count "$counting" --arg hour "$2" --arg path "$3" --arg account "$account" '{
      name: $name, status: 1, trigger: 3, description: "Every night, delete the old files of \($path)",
      conditions: {schedules: [{hour: $hour, day_of_week: "*", day_of_month: "*", month: "*"}],
        options: {names: [{pattern: $account, inverse_match: true}]}},
      actions: [{name: $name, order: 1}, {name: $count, order: 2}]}' >"$work/body"
    put eventrules "$cleaning"
    echo "The files of $folder are deleted $4 days after they were written."
  fi
}

# Leaves the sweeper the key $1 only: the key $2, which was in the file, goes, with the others of the
# account and those of the earlier guide, which could act as any user that let them.
delete_keys_but() {
  must GET "apikeys?limit=500" "list the keys"
  jq -r --arg new "$1" --arg old "$2" --arg user "$account" \
    '.[] | select(.id != $new and (.id == $old or .user == $user or (.name == "libredi-sweep" and (.user // "") == ""))) | .id' \
    "$work/answer" >"$work/keys"
  while IFS= read -r id; do
    must DELETE "apikeys/$id" "delete the key $id"
    echo "The key $id, which the sweeper no longer needs, is deleted from the gateway."
  done <"$work/keys"
}

sweeper() {
  another=""
  case "$#:${1:-}" in
    0:) ;;
    1:--new-key) another=yes ;;
    *) usage ;;
  esac
  [ -d "$secrets" ] || fail "no folder $secrets"
  login
  # The addresses it may come from, when an operator has set them.
  : >"$work/account"
  ! exists "users/$account" || jq -c '.filters.allowed_ip // []' "$work/answer" >"$work/account"
  jq -n --arg name "$account" --arg home "$home" --slurpfile addresses "$work/account" '{
    username: $name, status: 1, home_dir: $home,
    description: "The Libredi connectors: send again the files whose hook call failed, deliver into out/",
    permissions: {"/": ["list"], "/*/in": ["list", "download", "rename_files", "create_dirs"],
      "/*/out": ["list", "download", "upload", "rename_files", "delete_files"]},
    filters: {
      allow_api_key_auth: true,
      denied_protocols: ["SSH", "FTP", "DAV"],
      web_client: ["shares-disabled", "password-change-disabled", "password-reset-disabled", "mfa-disabled",
        "api-key-auth-change-disabled", "info-change-disabled", "publickey-change-disabled"]
    }}
    | if ($addresses[0] // []) == [] then . else .filters.allowed_ip = $addresses[0] end' >"$work/body"
  put users "$account"
  # A key is "<id>.<secret>": the id says whose it is.
  key=$secrets/sftpgo-api-key
  old=""
  if [ -s "$key" ]; then
    old=$(cut -d. -f1 "$key")
    case "$old" in *[!A-Za-z0-9]*) old="" ;; esac
  fi
  if [ -z "$another" ] && [ -n "$old" ] && exists "apikeys/$old" &&
    [ "$(jq -r '.user // ""' "$work/answer")" = "$account" ]; then
    delete_keys_but "$old" ""
    echo "The account $account is set; its key $key stays."
    return
  fi
  jq -n --arg user "$account" '{name: "libredi-sweep", scope: 2, user: $user}' >"$work/body"
  must POST apikeys "make the key of $account" <"$work/body"
  jq -j .key "$work/answer" >"$new_key"
  rm -f "$work/answer"
  new=$(cut -d. -f1 "$new_key")
  [ -n "$new" ] || fail "the gateway gave no key"
  mv "$new_key" "$key"
  delete_keys_but "$new" "$old"
  echo "The account $account is set, its key in $key: name the account in sftpGateway.sweep.account of connectors.json, then restart the connectors."
}

user() {
  [ $# -gt 0 ] || usage
  name=$1
  shift
  case "$name" in
    "" | [!A-Za-z0-9]* | *[!A-Za-z0-9._-]*) fail "a user's name has letters, digits, dots, dashes and underscores only, and starts with a letter or a digit" ;;
    "$account") fail "$account is the sweeper's account" ;;
  esac
  keys="" sessions="" state="" quota=""
  : >"$work/addresses"
  while [ $# -gt 0 ]; do
    case "$1" in
      --disable) state=0; shift; continue ;;
      --enable) state=1; shift; continue ;;
    esac
    [ $# -ge 2 ] || usage
    case "$1" in
      --key) keys=$2 ;;
      --address) printf '%s\n' "$2" >>"$work/addresses" ;;
      --sessions) sessions=$2 ;;
      --quota) quota=$2 ;;
      *) usage ;;
    esac
    shift 2
  done
  case "$sessions" in *[!0-9]* | 0*) fail "--sessions is a number, 1 or more" ;; esac
  case "$quota" in *[!0-9]* | 0?* | ??????*) fail "--quota is a number of gigabytes, or 0 for none" ;; esac
  if [ -n "$keys" ]; then
    grep -v '^[[:space:]]*$' "$keys" >"$work/keys" 2>/dev/null || fail "no public key in $keys"
    ! grep -q 'PRIVATE KEY' "$work/keys" || fail "$keys is a private key: give the public one (.pub)"
  else
    : >"$work/keys"
  fi
  login
  if exists "users/$name"; then
    done_="updated"
    jq 'del(.password)' "$work/answer" >"$work/user"
  else
    [ -s "$work/keys" ] || fail "no user $name yet: --key gives its public key"
    done_="created"
    jq -n --arg name "$name" --arg home "$home/$name" '{username: $name, status: 1, home_dir: $home, max_sessions: 2}' >"$work/user"
  fi
  # A sweeper without an account, as that of an installation of 1.0.0-rc.1, acts as the user: refused,
  # it would not send its files again, and would get the connectors banned (#646).
  acts=$(jq -r '.sftpGateway.sweep // empty | if (.account // "") == "" then "yes" else empty end' \
    "$config/connectors/connectors.json" 2>/dev/null || true)
  # A partner that cannot use a key (docs/sftp-gateway.md#against-password-guessing-and-floods).
  password=""
  if [ ! -s "$work/keys" ] && jq -e '(.public_keys // []) == [] and .has_password == true' "$work/user" >/dev/null &&
    [ "$(setting LIBREDI_SFTP_PASSWORD_LOGIN)" = true ]; then password=yes; fi
  # Keys only, and no API key: the sweeper has its own account. No overwrite: a file waiting in in/ is
  # never replaced (#661). No folder of its own in in/, where nothing would look; and the folders of
  # the rules (in/.processed, in/.waiting, in/.rejected) to read only, unless the sweeper takes files
  # from them as the user (#854).
  jq --rawfile keys "$work/keys" --rawfile addresses "$work/addresses" --arg sessions "$sessions" --arg state "$state" --arg acts "$acts" --arg quota "$quota" --arg password "$password" '
    def lines: split("\n") | map(select(. != ""));
    .permissions = {"/": ["list"], "/in": ["list", "upload", "rename_files"], "/in/*": ["list"], "/out": ["list", "download", "delete_files"]}
    | .filters = (.filters // {}) + {allow_api_key_auth: false,
        denied_login_methods: ["password", "password-over-SSH", "keyboard-interactive"]}
    | if $acts == "" then . else
        .permissions["/in"] += ["download", "create_dirs"] | .permissions["/in/*"] += ["download", "rename_files"]
        | .filters.allow_api_key_auth = true
        | .filters.denied_login_methods -= ["password"] end
    | if $password == "" then . else .filters.denied_login_methods = ["keyboard-interactive"] end
    | if ($keys | lines) != [] then .public_keys = ($keys | lines) else . end
    | if ($addresses | lines) != [] then .filters.allowed_ip = ($addresses | lines) else . end
    | if $quota != "" then .quota_size = ($quota | tonumber * 1000000000) | .quota_files = (if $quota == "0" then 0 else 700000 end) else . end
    | if (.filters.max_upload_file_size // 0) == 0 then .filters.max_upload_file_size = 52428800 else . end
    | if $state != "" then .status = ($state | tonumber) else . end
    | if $sessions != "" then .max_sessions = ($sessions | tonumber)
      elif (.max_sessions // 0) == 0 then .max_sessions = 2 else . end' "$work/user" >"$work/body"
  # Never a user that can log in no more, while the script says that all is well (#854).
  [ -n "$password" ] || jq -e '.status != 1 or (.public_keys // []) != []' "$work/body" >/dev/null ||
    fail "$name has no public key, and could not log in: give its key with --key, or --disable it"
  directory=$(jq -r .home_dir "$work/body")
  [ "$directory" = "$home/$name" ] || fail "the home folder of $name is $directory: the sweeper looks at $home/$name (docs/sftp-gateway.md#the-sweepers-account)"
  closing=""
  if [ "$state" = 0 ] || [ -n "$keys" ]; then closing="?disconnect=1"; fi
  put users "$name" "$closing"
  # Its folders, which the user may not make: with the right to list / only, it cannot.
  # shellcheck disable=SC2086 # a command and its arguments
  ${SFTPGO_EXEC:-docker compose exec -T sftp-gateway} mkdir -p \
    "$directory/in/.processed" "$directory/in/.waiting" "$directory/in/.rejected" "$directory/out" ||
    fail "the user $name is $done_, but not its folders: $directory/in and $directory/out"
  limit=$(jq -r '.quota_size // 0' "$work/body")
  over=""
  if [ "$limit" != 0 ]; then
    # What the user holds, counted again: a file removed on the disk by hand still counts in its quota,
    # and SFTPGo counts nothing for a user that had none.
    request POST "quotas/users/$name/scan" </dev/null
    tries=0
    while request GET quotas/users/scans && [ "$tries" -lt 60 ] &&
      jq -e --arg name "$name" 'type == "array" and any(.[]; .username == $name)' "$work/answer" >/dev/null 2>&1; do
      tries=$((tries + 1))
      sleep 1
    done
    ! exists "users/$name" ||
      over=$(jq -r 'if (.used_quota_size // 0) >= .quota_size or ((.quota_files // 0) > 0 and (.used_quota_files // 0) >= .quota_files)
        then "\(.used_quota_size / 100000000 | ceil / 10) GB in \(.used_quota_files // 0) files" else empty end' "$work/answer")
  fi
  echo "The user $name is $done_: $(jq -r '"\(if .status == 1 then "" else "disabled, " end)\(.public_keys | length) public key(s), \(.max_sessions) session(s) at most, \(if (.filters.allowed_ip // []) == [] then "from any address" else "from " + (.filters.allowed_ip | join(", ")) end), \(if (.quota_size // 0) == 0 then "no quota" else "\(.quota_size / 1000000000 | . * 10 | round / 10) GB at most" end)"' "$work/body")."
  [ -z "$over" ] ||
    echo "$name already holds $over, its whole quota: its uploads are refused until it holds less. Delete the old copies (rules --keep-processed <days>, and --keep-out), which a rule does at night, or give a larger --quota."
  [ -z "$password" ] ||
    echo "$name has no public key and still logs in with its password, which can be guessed: ask it for a key, then give it with --key."
  [ -z "$acts" ] ||
    echo "Without sftpGateway.sweep.account in connectors.json, the sweeper still acts as $name, which keeps what that takes: give the sweeper its account (docs/sftp-gateway.md#the-sweepers-account), then run this again."
}

case "$command" in
  rules | sweeper | user) "$command" "$@" ;;
  *) usage ;;
esac
