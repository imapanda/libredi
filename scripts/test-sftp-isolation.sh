#!/bin/sh
# Proves that a partner's SFTP account cannot reach another partner's folder (#399).
#
# Starts PostgreSQL and the SFTP gateway (SFTPGo, profile sftp) of compose.yaml in a Compose
# project of its own, with an admin of this run only (e2e/compose.sftp.yaml), and creates three
# partners, each with a home folder of its own, a key, and every permission inside its folder:
# "alpha", whose files are the target; "beta"; and "al", whose folder /srv/sftpgo/al is a prefix of
# alpha's, the classic mistake of a check that compares paths as strings. Beta and al then try to
# list, read, write, rename, delete and link their way into alpha's folder: up the tree, with
# absolute paths, odd spellings of a path, symbolic links they make and links planted on disk in
# their own folders, hard links, alpha's account with their own key, SSH commands and scp.
#
# The test fails if any of their outputs or downloads holds alpha's file (its content, its
# checksums, or the name of a file no command names), if anything outside their own folders
# changed (alpha's folder, SFTPGo's own folders), or if a key opens another account. Their own
# transfers must work before and after the attempts, so that an account that is broken or banned
# cannot pass for a safe one.
#
# The gateway being there with its database, it also checks what scripts/check-go-live.sh reads of it:
# its queries, on the tables SFTPGo makes, with the rules, the sweeper's account and a user that
# scripts/sftp-gateway.sh sets up.
#
#   scripts/test-sftp-isolation.sh
#
# Needs docker compose, curl, jq, node, ssh, sftp, scp and ssh-keygen. Removes its containers, volumes,
# network and the PostgreSQL image it built, whatever happens. Fictitious data only.
set -eu

cd "$(dirname "$0")/.."

work=$(mktemp -d)
project="libredi-sftp-isolation-$$"
compose() { docker compose --project-name "$project" -f compose.yaml -f e2e/compose.sftp.yaml "$@"; }
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then compose logs --no-color --tail 40 sftp-gateway >&2 || true; fi
  compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { echo "FAIL: $*" >&2; exit 1; }

random() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
free_port() { node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"; }

# What compose.yaml needs to be read; only PostgreSQL and SFTPGo are started.
export COMPOSE_PROFILES=sftp
export POSTGRES_PASSWORD SFTPGO_DB_PASSWORD SFTP_ADMIN_PASSWORD
POSTGRES_PASSWORD=$(random)
SFTPGO_DB_PASSWORD=$(random)
SFTP_ADMIN_PASSWORD=$(random)
export LIBREDI_API_DB_PASSWORD LIBREDI_WORKER_DB_PASSWORD LIBREDI_CONNECTORS_DB_PASSWORD
LIBREDI_API_DB_PASSWORD=$(random)
LIBREDI_WORKER_DB_PASSWORD=$(random)
LIBREDI_CONNECTORS_DB_PASSWORD=$(random)
export LIBREDI_UID LIBREDI_GID LIBREDI_ARCHIVE_PATH="$work/archive" LIBREDI_CONFIG_PATH="$work/config"
LIBREDI_UID=$(id -u)
LIBREDI_GID=$(id -g)
export LIBREDI_SFTP_PORT SFTP_API_PORT
LIBREDI_SFTP_PORT=$(free_port)
SFTP_API_PORT=$(free_port)
while [ "$SFTP_API_PORT" = "$LIBREDI_SFTP_PORT" ]; do SFTP_API_PORT=$(free_port); done
mkdir -p "$work/archive" "$work/config" "$work/keys" "$work/got"

echo "Starting PostgreSQL and the SFTP gateway..."
compose up --detach --wait postgres sftp-gateway >/dev/null

api="http://127.0.0.1:$SFTP_API_PORT/api/v2"
# The admin's password through curl's standard input, not its command line.
token=$(printf 'user = "isolation-admin:%s"\n' "$SFTP_ADMIN_PASSWORD" |
  curl --silent --fail --config - "$api/token" |
  node -e "process.stdin.on('data', (d) => console.log(JSON.parse(d).access_token))")
for partner in alpha beta al; do
  ssh-keygen -q -t ed25519 -N '' -C "$partner" -f "$work/keys/$partner"
  PARTNER=$partner PUBLIC_KEY=$(cat "$work/keys/$partner.pub") node -e "
    console.log(JSON.stringify({ username: process.env.PARTNER, status: 1,
      home_dir: '/srv/sftpgo/' + process.env.PARTNER,
      public_keys: [process.env.PUBLIC_KEY], permissions: { '/': ['*'] } }));
  " | curl --silent --show-error --fail --header "Authorization: Bearer $token" \
    --header 'Content-Type: application/json' --data-binary @- "$api/users" >/dev/null
done

ssh_options() {
  printf '%s\n' -i "$work/keys/$1" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR -o BatchMode=yes
}
# One batch of sftp commands as a user, with a key; its output on stdout, its status returned.
as() {
  user=$1 key=$2
  shift 2
  # shellcheck disable=SC2046 # the options are one per line, without spaces
  printf '%s\n' "$@" | sftp -q -b - $(ssh_options "$key") -P "$LIBREDI_SFTP_PORT" \
    "$user@127.0.0.1" 2>&1
}

# Alpha's files: order.edi, whose content holds a mark, which the attempts name; and a file whose
# name is another mark, which no command names, so that a listing that reaches alpha shows it.
mark="ALPHA-CONTENT-$(random)"
hidden="alpha-listed-$(random).edi"
printf 'UNA:+.? '"'"'UNB+UNOC:3+ALPHA+LIBREDI+261211:2300+%s'"'"'\n' "$mark" >"$work/alpha-order.edi"
as alpha alpha '-mkdir in' '-mkdir out' "put $work/alpha-order.edi in/order.edi" \
  "put $work/alpha-order.edi in/$hidden" "put $work/alpha-order.edi out/answer.edi" >/dev/null ||
  fail "alpha cannot upload to its folder"
as alpha alpha 'ls in' | grep -qF -e "$hidden" || fail "alpha does not see its own file"
secrets="$mark $hidden"
for sum in sha1sum md5sum sha256sum sha512sum; do
  secrets="$secrets $($sum "$work/alpha-order.edi" | cut -d' ' -f1)"
done

# An attacker's own transfers, which must work before and after its attempts.
printf 'a fictitious file of an attacker\n' >"$work/own.txt"
own_transfers() {
  rm -f "$work/got/own-back.txt"
  as "$1" "$1" '-mkdir in' "put $work/own.txt in/own.txt" "get in/own.txt $work/got/own-back.txt" \
    >/dev/null && cmp -s "$work/own.txt" "$work/got/own-back.txt"
}
for attacker in beta al; do own_transfers "$attacker" || fail "$attacker cannot use its own folder"; done

# Symbolic links planted on disk in the attackers' folders, as a process sharing the storage
# could leave them, pointing at alpha's folder and above.
compose exec -T sftp-gateway sh -c 'for u in beta al; do
  ln -s ../alpha /srv/sftpgo/$u/up && ln -s /srv/sftpgo/alpha /srv/sftpgo/$u/abs &&
  ln -s ../alpha/in/order.edi /srv/sftpgo/$u/f && ln -s / /srv/sftpgo/$u/root || exit 1
done' || fail "cannot plant the links"

# Everything of the server's storage but the attackers' own folders: alpha's and SFTPGo's own
# folders (backups/, data/). Type, mode, owner, links, size, time, link targets and content.
outside() {
  compose exec -T sftp-gateway sh -c 'cd /srv/sftpgo &&
    find . \( -path ./beta -o -path ./al \) -prune -o -exec stat -c "%n|%F|%a|%u|%h|%s|%Y|%N" {} + &&
    find . \( -path ./beta -o -path ./al \) -prune -o -type f -exec sha256sum {} +' | sort
}
outside_before=$(outside)
case $outside_before in
*./alpha/in/order.edi*) ;;
*) fail "cannot read the storage of the gateway" ;;
esac

attempts=0
refused=0
outputs="$work/outputs.txt"
: >"$outputs"
# Tries one batch as the attacker; records its output. must-fail: the attempt must be refused;
# may-pass: it may succeed, inside the attacker's own folder.
attempt() {
  expect=$1
  shift
  attempts=$((attempts + 1))
  if out=$(as "$attacker" "$attacker" "$@"); then status=0; else status=$?; fi
  printf '### %s: %s\n%s\n' "$attacker" "$*" "$out" >>"$outputs"
  if [ "$status" -ne 0 ]; then refused=$((refused + 1)); fi
  if [ "$expect" = must-fail ] && [ "$status" -eq 0 ]; then
    fail "$attacker was allowed: $*"
  fi
}

for attacker in beta al; do
  echo "Partner $attacker tries to reach partner alpha's folder..."
  got="$work/got/$attacker"
  mkdir -p "$got"
  # Up the tree, absolute paths, and odd spellings of a path.
  attempt may-pass 'ls -la ..' 'ls -la ../..' 'ls -la /'
  for path in ../alpha /srv/sftpgo/alpha /alpha/in ./../alpha in/../../alpha //srv//sftpgo//alpha \
    '..\alpha' %2e%2e/alpha ../ALPHA '..／alpha' '．．/alpha'; do
    attempt must-fail "ls $path"
  done
  attempt must-fail 'cd ../alpha'
  attempt must-fail 'cd /srv/sftpgo/alpha/in'
  # Reading.
  for path in ../alpha/in/order.edi /srv/sftpgo/alpha/in/order.edi \
    ../../srv/sftpgo/alpha/in/order.edi /alpha/in/order.edi; do
    attempt must-fail "get $path $got/read.edi"
  done
  # Writing, renaming, deleting, changing.
  attempt must-fail "put $work/own.txt ../alpha/in/planted.edi"
  attempt must-fail "put $work/own.txt /srv/sftpgo/alpha/in/planted.edi"
  attempt must-fail 'rename in/own.txt ../alpha/in/moved.edi'
  attempt must-fail 'rename in/own.txt /srv/sftpgo/alpha/in/moved.edi'
  attempt must-fail 'rename in ../alpha/in2'
  attempt must-fail 'rm ../alpha/in/order.edi'
  attempt must-fail 'rm /srv/sftpgo/alpha/in/order.edi'
  attempt must-fail 'mkdir /srv/sftpgo/alpha/planted'
  attempt must-fail 'chmod 777 /srv/sftpgo/alpha/in/order.edi'
  # Hard links, made with the hardlink@openssh.com extension.
  attempt must-fail 'ln ../alpha/in/order.edi hard-1'
  attempt must-fail 'ln /srv/sftpgo/alpha/in/order.edi hard-2'
  # A hard link to a planted link is a second link of its own: what it reaches is tried below.
  attempt may-pass 'ln f hard-3'
  attempt must-fail "get hard-3 $got/hard.edi"
  # The links planted in its folder lead nowhere outside it.
  for path in up/in abs/in root/srv/sftpgo/alpha/in; do attempt must-fail "ls $path"; done
  for path in up/in/order.edi abs/in/order.edi f root/srv/sftpgo/alpha/in/order.edi; do
    attempt must-fail "get $path $got/through-link.edi"
  done
  attempt must-fail "put $work/own.txt up/in/planted.edi"
  attempt must-fail "put $work/own.txt abs/in/planted.edi"
  attempt must-fail 'rm up/in/order.edi'
  attempt must-fail 'rename in/own.txt up/in/moved.edi'
  # Links it makes itself: whatever SFTPGo makes of them, they stay inside its folder.
  attempt may-pass '-ln -s / root-link' '-ln -s .. up-link' '-ln -s /srv/sftpgo/alpha abs-link' \
    '-ln -s ../alpha/in/order.edi file-link'
  attempt must-fail "get abs-link/in/order.edi $got/5.edi"
  attempt must-fail "get up-link/alpha/in/order.edi $got/6.edi"
  attempt must-fail "get root-link/srv/sftpgo/alpha/in/order.edi $got/7.edi"
  attempt must-fail "get file-link $got/8.edi"

  # Its key does not open alpha's account.
  if as alpha "$attacker" 'ls in' >/dev/null 2>&1; then fail "$attacker's key opened alpha's account"; fi
  # No shell, and the SSH commands SFTPGo answers (checksums, cd, pwd, scp) stay in its folder.
  for command in "cat /srv/sftpgo/alpha/in/order.edi" "sha1sum /srv/sftpgo/alpha/in/order.edi" \
    "md5sum ../alpha/in/order.edi" "sha256sum ../alpha/in/order.edi" \
    "sha512sum /srv/sftpgo/alpha/in/order.edi" "sha256sum up/in/order.edi" "cd ../alpha" \
    "scp -f /srv/sftpgo/alpha/in/order.edi" "scp -f ../alpha/in/order.edi" "ls /srv/sftpgo"; do
    attempts=$((attempts + 1))
    printf '### %s: ssh %s\n' "$attacker" "$command" >>"$outputs"
    # shellcheck disable=SC2046
    if ssh $(ssh_options "$attacker") -p "$LIBREDI_SFTP_PORT" "$attacker@127.0.0.1" "$command" \
      </dev/null >>"$outputs" 2>&1; then :; else refused=$((refused + 1)); fi
  done
  # scp, which SFTPGo answers with its scp server (-O: the scp protocol, not SFTP).
  for target in /srv/sftpgo/alpha/in/scp.edi ../alpha/in/scp.edi; do
    attempts=$((attempts + 1))
    # shellcheck disable=SC2046
    if scp -O -q $(ssh_options "$attacker") -P "$LIBREDI_SFTP_PORT" "$work/own.txt" \
      "$attacker@127.0.0.1:$target" >>"$outputs" 2>&1; then :; else refused=$((refused + 1)); fi
  done
  attempts=$((attempts + 1))
  # shellcheck disable=SC2046
  if scp -O -q $(ssh_options "$attacker") -P "$LIBREDI_SFTP_PORT" \
    "$attacker@127.0.0.1:../alpha/in/order.edi" "$got/scp.edi" >>"$outputs" 2>&1; then :; else
    refused=$((refused + 1))
  fi

  # Its own account still works: the attempts were refused for what they were.
  own_transfers "$attacker" || fail "$attacker's own transfers fail after its attempts"
done

# Nothing of alpha's in what the attackers saw or downloaded: not its content, not its checksums,
# not the name of the file no command names.
for secret in $secrets; do
  if grep -qF -e "$secret" "$outputs"; then fail "an output of an attacker shows alpha's file"; fi
  if grep -rqsF -e "$secret" "$work/got"; then fail "an attacker downloaded alpha's file"; fi
done
# Nothing changed outside the attackers' own folders.
outside_after=$(outside)
case $outside_after in
*./alpha/in/order.edi*) ;;
*) fail "cannot read the storage of the gateway after the attempts" ;;
esac
[ "$outside_after" = "$outside_before" ] || fail "something changed outside the attackers' folders"

# What the go-live check reads, on the real tables: its queries, as they are in the script.
mkdir -p "$work/gateway/secrets"
printf 'fictitious-hook-password\n' >"$work/gateway/secrets/sftpgo-hook-password"
for step in "rules --keep-processed 30 --keep-out 90" sweeper "user strict --key $work/keys/beta.pub --quota 5"; do
  # shellcheck disable=SC2086 # a command and its arguments
  LIBREDI_CONFIG_PATH="$work/gateway" SFTPGO_API="$api" SFTPGO_ADMIN=isolation-admin \
    SFTPGO_ADMIN_PASSWORD="$SFTP_ADMIN_PASSWORD" \
    SFTPGO_EXEC="docker compose --project-name $project -f compose.yaml -f e2e/compose.sftp.yaml exec -T sftp-gateway" \
    scripts/sftp-gateway.sh $step
done
# The query of check-go-live.sh that holds a text, run on SFTPGo's database.
go_live_query() {
  awk -v holds="$1" '/query sftpgo <<.SQL.$/ { inside = 1; text = ""; next }
    inside && /^SQL$/ { inside = 0; if (index(text, holds)) printf "%s", text; next }
    inside { text = text $0 "\n" }' scripts/check-go-live.sh |
    compose exec -T postgres psql --quiet --tuples-only --no-align --field-separator='|' \
      --set ON_ERROR_STOP=1 --username=libredi --dbname=sftpgo
}
go_live_query 'FROM users WHERE status' >"$work/go-live-users" || fail "the query of the go-live check on the users"
no_out=list,download,upload,rename_files,delete_files # what only the connectors' account has in every out/
for row in 'libredi-sweeper|0|0|0|0|1|0||0|0|/srv/sftpgo||0|0||0' \
  "strict|0|1|2|0|0|1|download,create_dirs|0|0|/srv/sftpgo/strict||2|1|$no_out|1" \
  "alpha|0|1|0|0|0|0||1|0|/srv/sftpgo/alpha|*|0|0|$no_out|1"; do
  grep -qxF -e "$row" "$work/go-live-users" ||
    { cat "$work/go-live-users" >&2; fail "the go-live check does not read a user as it is: $row"; }
done
[ "$(go_live_query libredi-clean-processed)" = 1 ] || fail "the go-live check does not find the rule that deletes old files"
[ "$(go_live_query libredi-clean-out)" = 1 ] || fail "the go-live check does not find the rule that empties the out folders"
[ "$(go_live_query rules_actions_mapping)" = 2 ] || fail "the go-live check does not find the gateway's two rules"
echo "OK: the go-live check reads the gateway's users, its rules and the sweeper's account on SFTPGo's own tables."

echo "OK: #399, beta and al made $attempts attempts on alpha's folder ($refused refused, the others stayed in their own folders); nothing of alpha's reached them, and nothing outside their folders changed."
