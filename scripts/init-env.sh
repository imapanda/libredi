#!/bin/sh
# Creates .env from .env.example with a random PostgreSQL password, a random first admin API token
# (libredi_<16 hex>_<43 base64url>, the format services/api/src/auth/tokens.ts reads) and a random
# secret shared by the api and the connectors, and the first master key of the endpoints' secrets.
# An existing .env is never overwritten.
set -eu

cd "$(dirname "$0")/.."

if [ -e .env ]; then
  echo ".env already exists, left unchanged."
  exit 0
fi

password=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
token_id=$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')
# 33 random bytes give 44 base64 characters without padding; the token keeps 43 (256 bits).
token_secret=$(head -c 33 /dev/urandom | base64 | tr -d '\n' | tr '+/' '-_' | cut -c 1-43)
service_secret=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
# A master key: 32 random bytes in standard base64, named after the month (docs/operations.md).
master_key="$(date +%Y-%m):$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
umask 077
sed -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$password/" \
  -e "s/^LIBREDI_ADMIN_TOKEN=.*/LIBREDI_ADMIN_TOKEN=libredi_${token_id}_${token_secret}/" \
  -e "s/^CONNECTORS_API_SECRET=.*/CONNECTORS_API_SECRET=$service_secret/" \
  -e "s|^LIBREDI_MASTER_KEYS=.*|LIBREDI_MASTER_KEYS=$master_key|" \
  .env.example >.env
echo "Created .env with a random PostgreSQL password, a first admin API token (LIBREDI_ADMIN_TOKEN), the connectors' service secret (CONNECTORS_API_SECRET) and a master key of the endpoints' secrets (LIBREDI_MASTER_KEYS): keep a copy of it apart from the backups."
