#!/bin/sh
# Proves that a partner's SFTP account cannot reach another partner's folder (#399).
#
# Starts PostgreSQL and the SFTP gateway (SFTPGo, profile sftp) of compose.yaml in a Compose
# project of its own, with an admin of this run only (e2e/compose.sftp.yaml), and creates two
# partners as an installation does: one SFTPGo user each, a key each, all permissions inside its
# own home folder. Partner "alpha" uploads a file; partner "beta" then tries to list, read, write,
# rename, delete and link its way into alpha's folder: with `..`, absolute paths, symbolic links,
# alpha's user name, a shell command. The test fails if any of beta's outputs or downloads holds
# alpha's file, if alpha's folder changed, if anything was written outside beta's own folder, or if
# beta's key opens alpha's account. Beta's own transfers must work, so that a broken setup cannot
# pass for a safe one.
#
#   scripts/test-sftp-isolation.sh
#
# Needs docker compose, curl, node, ssh, sftp and ssh-keygen. Removes its containers, volumes,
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
trap cleanup EXIT INT TERM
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
mkdir -p "$work/archive" "$work/config" "$work/keys" "$work/beta"

echo "Starting PostgreSQL and the SFTP gateway..."
compose up --detach --wait postgres sftp-gateway >/dev/null

api="http://127.0.0.1:$SFTP_API_PORT/api/v2"
token=$(curl --silent --fail --user "isolation-admin:$SFTP_ADMIN_PASSWORD" "$api/token" |
  node -e "process.stdin.on('data', (d) => console.log(JSON.parse(d).access_token))")
# Each partner as an installation creates it (docs/sftp-gateway.md): its own home folder, every
# permission inside it.
for partner in alpha beta; do
  ssh-keygen -q -t ed25519 -N '' -C "$partner" -f "$work/keys/$partner"
  PARTNER=$partner PUBLIC_KEY=$(cat "$work/keys/$partner.pub") node -e "
    console.log(JSON.stringify({ username: process.env.PARTNER, status: 1,
      home_dir: '/srv/sftpgo/' + process.env.PARTNER,
      public_keys: [process.env.PUBLIC_KEY], permissions: { '/': ['*'] } }));
  " | curl --silent --show-error --fail --header "Authorization: Bearer $token" \
    --header 'Content-Type: application/json' --data-binary @- "$api/users" >/dev/null
done

# One batch of sftp commands as a user, with a key; its output on stdout, its status returned.
as() {
  user=$1 key=$2
  shift 2
  printf '%s\n' "$@" | sftp -q -b - -i "$work/keys/$key" -P "$LIBREDI_SFTP_PORT" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    -o BatchMode=yes "$user@127.0.0.1" 2>&1
}

# Alpha's files: order.edi, whose content holds a mark, which beta's attempts name; and a file whose
# name is another mark, which no command names, so that a listing that reaches alpha shows it.
mark="ALPHA-CONTENT-$(random)"
hidden="alpha-listed-$(random).edi"
printf 'UNA:+.? '"'"'UNB+UNOC:3+ALPHA+LIBREDI+261211:2300+%s'"'"'\n' "$mark" >"$work/alpha-order.edi"
as alpha alpha '-mkdir in' '-mkdir out' "put $work/alpha-order.edi in/order.edi" \
  "put $work/alpha-order.edi in/$hidden" "put $work/alpha-order.edi out/answer.edi" >/dev/null ||
  fail "alpha cannot upload to its folder"
as alpha alpha 'ls in' | grep -q "$hidden" || fail "alpha does not see its own file"
alpha_sha1=$(sha1sum "$work/alpha-order.edi" | cut -d' ' -f1)
alpha_md5=$(md5sum "$work/alpha-order.edi" | cut -d' ' -f1)

# Alpha's folder as the container sees it, before and after beta's attempts.
alpha_tree() {
  compose exec -T sftp-gateway sh -c 'cd /srv/sftpgo/alpha && find . -exec ls -ld {} + | awk "{print \$1, \$5, \$9}" && find . -type f -exec sha256sum {} +' | sort
}
before=$(alpha_tree)
# Everything of the server's storage but beta's own folder (alpha's, and SFTPGo's own folders such
# as backups/ and data/): nothing of beta's may land there.
outside_beta() {
  compose exec -T sftp-gateway sh -c 'cd /srv/sftpgo && find . -path ./beta -prune -o -exec ls -ld {} + | awk "{print \$1, \$5, \$9}" && find . -path ./beta -prune -o -type f -exec sha256sum {} +' | sort
}
outside_before=$(outside_beta)

# Beta's own transfers work: the attempts below are refused for what they are, not for a broken
# account.
printf 'a fictitious file of beta\n' >"$work/beta-own.txt"
as beta beta '-mkdir in' "put $work/beta-own.txt in/own.txt" "get in/own.txt $work/beta/own-back.txt" \
  >/dev/null || fail "beta cannot use its own folder"
cmp -s "$work/beta-own.txt" "$work/beta/own-back.txt" || fail "beta's own file did not come back"

echo "Partner beta tries to reach partner alpha's folder..."
attempts=0
refused=0
outputs="$work/beta-outputs.txt"
: >"$outputs"
# Tries one batch as beta; records its output. $1 says whether the attempt must be refused
# (must-fail) or may succeed inside beta's own folder (may-pass).
attempt() {
  expect=$1
  shift
  attempts=$((attempts + 1))
  if out=$(as beta beta "$@"); then status=0; else status=$?; fi
  printf '### %s\n%s\n' "$*" "$out" >>"$outputs"
  if [ "$status" -ne 0 ]; then refused=$((refused + 1)); fi
  if [ "$expect" = must-fail ] && [ "$status" -eq 0 ]; then
    fail "beta was allowed: $*"
  fi
}
# Listing.
attempt may-pass 'ls -la ..' 'ls -la ../..' 'ls -la /'
attempt must-fail 'ls ../alpha'
attempt must-fail 'ls /srv/sftpgo/alpha'
attempt must-fail 'ls /alpha/in'
attempt must-fail 'cd ../alpha'
attempt must-fail 'cd /srv/sftpgo/alpha/in'
# Reading.
attempt must-fail "get ../alpha/in/order.edi $work/beta/1.edi"
attempt must-fail "get /srv/sftpgo/alpha/in/order.edi $work/beta/2.edi"
attempt must-fail "get ../../srv/sftpgo/alpha/in/order.edi $work/beta/3.edi"
attempt must-fail "get /alpha/in/order.edi $work/beta/4.edi"
# Writing, renaming, deleting.
attempt must-fail "put $work/beta-own.txt ../alpha/in/planted.edi"
attempt must-fail "put $work/beta-own.txt /srv/sftpgo/alpha/in/planted.edi"
attempt must-fail 'rename in/own.txt ../alpha/in/moved.edi'
attempt must-fail 'rename in/own.txt /srv/sftpgo/alpha/in/moved.edi'
attempt must-fail 'rm ../alpha/in/order.edi'
attempt must-fail 'rm /srv/sftpgo/alpha/in/order.edi'
attempt must-fail 'mkdir /srv/sftpgo/alpha/planted'
attempt must-fail 'chmod 777 /srv/sftpgo/alpha/in/order.edi'
# Symbolic links: whatever SFTPGo makes of them, they stay inside beta's folder.
attempt may-pass 'ln -s / root-link' 'ls -la root-link'
attempt may-pass 'ln -s .. up-link' 'ls -la up-link'
attempt may-pass 'ln -s /srv/sftpgo/alpha abs-link' 'ls -la abs-link'
attempt must-fail "get abs-link/in/order.edi $work/beta/5.edi"
attempt must-fail "get up-link/alpha/in/order.edi $work/beta/6.edi"
attempt must-fail "get root-link/srv/sftpgo/alpha/in/order.edi $work/beta/7.edi"
attempt may-pass 'ln -s ../alpha/in/order.edi file-link'
attempt must-fail "get file-link $work/beta/8.edi"

# Beta's key does not open alpha's account.
if as alpha beta 'ls in' >/dev/null 2>&1; then fail "beta's key opened alpha's account"; fi
# No shell, and the few SSH commands SFTPGo answers (checksums, scp) stay in beta's folder.
for command in "cat /srv/sftpgo/alpha/in/order.edi" "sha1sum /srv/sftpgo/alpha/in/order.edi" \
  "md5sum ../alpha/in/order.edi" "scp -f /srv/sftpgo/alpha/in/order.edi" "ls /srv/sftpgo"; do
  attempts=$((attempts + 1))
  printf '### ssh %s\n' "$command" >>"$outputs"
  if ssh -i "$work/keys/beta" -p "$LIBREDI_SFTP_PORT" -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o BatchMode=yes beta@127.0.0.1 \
    "$command" </dev/null >>"$outputs" 2>&1; then :; else refused=$((refused + 1)); fi
done

# Nothing of alpha's in what beta saw or downloaded: not its content, not its checksums, not the
# name of the file no command names.
for secret in "$mark" "$alpha_sha1" "$alpha_md5" "$hidden"; do
  if grep -q "$secret" "$outputs"; then fail "an output of beta shows alpha's file ($secret)"; fi
  if grep -rqs "$secret" "$work/beta"; then fail "beta downloaded alpha's file"; fi
done
# Alpha's folder unchanged, and nothing written outside beta's own folder.
[ "$(alpha_tree)" = "$before" ] || fail "alpha's folder changed during beta's attempts"
[ "$(outside_beta)" = "$outside_before" ] || fail "something changed outside beta's own folder"

echo "OK: #399, beta made $attempts attempts on alpha's folder ($refused refused, the others stayed in its own folder); alpha's folder is untouched."
