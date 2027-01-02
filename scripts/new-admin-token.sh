#!/bin/sh
# Writes a new bootstrap admin token to LIBREDI_ADMIN_TOKEN in .env, for when the previous one
# expired (24 hours after the api first saw it) or was used up (an admin token was created with
# it). Start the api again afterwards, `docker compose up --detach --wait api`, then create an admin
# token of your own with it at once (docs/operations.md#api-tokens).
#
#   scripts/new-admin-token.sh
#
# It can be run again: each run replaces the token before, which stops working when the api starts
# again. The tokens made through the api are not touched. The token is not printed, nor given on a
# command line: it is in .env, readable by its owner only. Exits 0 when it is written, 1 when it
# cannot be, 2 on a wrong use.
#
# The format, libredi_<16 hex>_<43 base64url>, is the one services/api/src/auth/tokens.ts reads.
set -eu

fail() {
  echo "new-admin-token: $*" >&2
  exit 1
}
case "${1:-}" in
  "") ;;
  -h | --help) sed -n '2,/^set -eu$/{/^set -eu$/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
  *) echo "new-admin-token: it takes no argument, not $1" >&2; echo "Usage: scripts/new-admin-token.sh" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/.."

[ -e .env ] || fail ".env does not exist: run scripts/init-env.sh first"
[ ! -L .env ] || fail ".env is a link: the file it leads to would keep the old token. Put the file itself here"
[ -f .env ] && [ -r .env ] && [ -w .env ] && [ -w . ] ||
  fail "you cannot write .env: run this as its owner, $(stat -c %U .env)"
# It would win over .env in Compose, and the api would never see the new one.
[ -z "$(printenv LIBREDI_ADMIN_TOKEN || true)" ] ||
  fail "LIBREDI_ADMIN_TOKEN is set in this shell, and wins over .env: unset LIBREDI_ADMIN_TOKEN, then run this again"

token_id=$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')
# 33 random bytes give 44 base64 characters without padding; the token keeps 43 (256 bits).
token_secret=$(head -c 33 /dev/urandom | base64 | tr -d '\n' | tr '+/' '-_' | cut -c 1-43)
token="libredi_${token_id}_${token_secret}"
case "$token" in
  libredi_????????????????_???????????????????????????????????????????) ;;
  *) fail "cannot make a token: is /dev/urandom readable, and are od and base64 installed?" ;;
esac

# The token reaches awk through its environment, never on a command line, which ps shows to every
# user. Every line that sets it is replaced, so that none of them wins over the new one; without one,
# it is added at the end.
umask 077
# One writer of .env at a time, with scripts/rotate.sh: the later of two would put back what the other
# had just replaced. The lock goes with the process.
if command -v flock >/dev/null 2>&1; then
  mkdir -p .rotation
  chmod 700 .rotation 2>/dev/null || true
  exec 9>.rotation/lock
  flock -w 5 9 || fail "scripts/rotate.sh is changing .env: wait until it ends, then run this again"
  [ "$(id -u)" != 0 ] || chown "$(stat -c %u:%g .env)" .rotation .rotation/lock
fi
trap 'rm -f .env.new' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
TOKEN=$token awk '
  index($0, "LIBREDI_ADMIN_TOKEN=") == 1 { if (!done) print "LIBREDI_ADMIN_TOKEN=" ENVIRON["TOKEN"]; done = 1; next }
  { print }
  END { if (!done) print "LIBREDI_ADMIN_TOKEN=" ENVIRON["TOKEN"] }' .env >.env.new ||
  fail "cannot write .env.new: is the disk full? .env is as it was"
# Run by root, .env keeps its owner.
[ "$(id -u)" != 0 ] || chown "$(stat -c %u:%g .env)" .env.new
# Renamed, never written over: stopped halfway, .env is whole.
mv .env.new .env
echo "Wrote a new LIBREDI_ADMIN_TOKEN to .env. Next:"
echo "  docker compose up --detach --wait api"
echo "then sign in to the console with it, and create an admin token of your own at once."
