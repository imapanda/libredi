#!/bin/sh
# Writes a new bootstrap admin token to LIBREDI_ADMIN_TOKEN in .env, for when the previous one
# expired (24 hours after the api first saw it) or was used up (an admin token was created with
# it). Restart the api afterwards: `docker compose up --detach api`.
#
# The format, libredi_<16 hex>_<43 base64url>, is the one services/api/src/auth/tokens.ts reads.
set -eu

cd "$(dirname "$0")/.."

[ -e .env ] || {
  echo ".env does not exist: run scripts/init-env.sh first." >&2
  exit 1
}

token_id=$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')
# 33 random bytes give 44 base64 characters without padding; the token keeps 43 (256 bits).
token_secret=$(head -c 33 /dev/urandom | base64 | tr -d '\n' | tr '+/' '-_' | cut -c 1-43)
token="libredi_${token_id}_${token_secret}"

umask 077
if grep -q '^LIBREDI_ADMIN_TOKEN=' .env; then
  sed "s/^LIBREDI_ADMIN_TOKEN=.*/LIBREDI_ADMIN_TOKEN=$token/" .env >.env.new
else
  cp .env .env.new
  echo "LIBREDI_ADMIN_TOKEN=$token" >>.env.new
fi
mv .env.new .env
echo "Wrote a new LIBREDI_ADMIN_TOKEN to .env. Restart the api, then create a named admin token with it."
