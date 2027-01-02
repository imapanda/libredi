# shellcheck shell=sh
# shellcheck disable=SC2154 # repo, work and project come from scripts/e2e-compose.sh, which sources this
# The console in a real browser (Playwright), on the stack scripts/e2e-compose.sh started: sourced
# by it when E2E_CONSOLE=1, after the ORDERS was delivered, with its compose, query, free_port,
# $project, $repo, $work and the admin token LIBREDI_ADMIN_TOKEN.
#
#   E2E_CONSOLE=1 scripts/e2e-compose.sh
#
# It starts what serves the console (the web service, the MCP server the proxy waits for, and the
# proxy), then prepares what the specs of services/web/e2e/console.e2e.ts need: the flows were
# imported through the api with their mappings (#478), so a replay without versions runs those
# of its flow; and a message that stopped: a replay of the delivered ORDERS (so that it may have
# the same file) with a job the worker cannot read, which it gives up at once: the message fails
# with PROCESSING_STOPPED (#439), and the console offers to send it back. The connectors get the key
# of the partners' SFTP users, in the one folder a connection test may read (e2e/connectors.json):
# the specs create an endpoint that reaches the SFTP gateway with it, and test it (#587).
# Then it runs the specs in the official Playwright image, whose browsers are those of the
# @playwright/test version of the catalog (keep them equal), on the network of the stack, as the
# caller, with the repository read-only (the CLI of the console's own node_modules: `npx` would
# look for it at the root, and download another version). Traces of a failed spec stay in the
# run's folder, which the cleanup removes. Fictitious data only.

playwright_image=mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5

echo
echo "The console in a browser (E2E_CONSOLE)..."
# The proxy answers to the host names it is given; the specs reach it by its Compose name.
export LIBREDI_HOSTS="proxy localhost 127.0.0.1"
export LIBREDI_PORT
LIBREDI_PORT=$(free_port)
# A browser run by a program is faster than the people the limit of the proxy is set for
# (100 requests in 5 s from one address): three specs in five seconds, each signing in, meet it.
# scripts/check-proxy.sh checks the limit.
export LIBREDI_PROXY_RATE_EVENTS=1000
compose build --quiet web mcp proxy
compose up --detach --wait proxy

echo "The messages: $(query "SELECT string_agg(coalesce(file_name, '-') || ' ' || direction || ' ' || state, ', ') FROM api.messages")"
query "
  WITH stopped AS (
    INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, endpoint_id,
      file_sha256, file_name, state, replay_of)
    SELECT environment_id, direction, partner_id, flow_id, endpoint_id, file_sha256,
      'stopped-po-0100.edi', 'received', id
    FROM api.messages
    WHERE file_name = 'retail:/in/po-0100.edi' AND state = 'delivered' AND replay_of IS NULL
    ORDER BY received_at LIMIT 1
    RETURNING id
  )
  SELECT id FROM stopped, LATERAL pgmq.send('messages', jsonb_build_object('type', 'message.parse', 'messageId', id))
  " >/dev/null
echo "A message of the ORDERS's file was given a job the worker cannot read: $(query "SELECT id FROM api.messages WHERE file_name = 'stopped-po-0100.edi'")"
tries=0
until [ "$(query "SELECT state FROM api.messages WHERE file_name = 'stopped-po-0100.edi'")" = "failed" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "The message did not stop (failed) within 60 s" >&2; query "SELECT state, error FROM api.messages"; exit 1; }
  sleep 1
done
[ "$(query "SELECT error ->> 'code' FROM api.messages WHERE file_name = 'stopped-po-0100.edi'")" = "PROCESSING_STOPPED" ] ||
  { echo "The message failed, but not with PROCESSING_STOPPED" >&2; query "SELECT state, error FROM api.messages"; exit 1; }
echo "It failed with PROCESSING_STOPPED."

as_root sh -c 'mkdir -p /w/partner/keys && cp /w/partner.key /w/partner/keys/globex.key &&
  chown -R "$0" /w/partner/keys' "$LIBREDI_UID:$LIBREDI_GID"

# The traces of a failed spec hold the admin token (the sign-in is recorded): they stay in the
# run's folder, readable by this user only (mktemp -d), and go when it is removed.
mkdir -m 700 "$work/playwright"
echo "Playwright in $playwright_image..."
started=$(date +%s)
# The token from this shell's environment, not the command line, where `ps` and `docker inspect`
# would show it.
export LIBREDI_E2E_TOKEN="$LIBREDI_ADMIN_TOKEN"
if docker run --rm --network "${project}_edge-http" --user "$(id -u):$(id -g)" \
  --volume "$repo:/work:ro" --volume "$work/playwright:/results" --workdir /work \
  --env HOME=/tmp --env CONSOLE_URL=http://proxy --env LIBREDI_E2E_TOKEN \
  --env PLAYWRIGHT_OUTPUT=/results/traces --env CI=1 \
  "$playwright_image" node services/web/node_modules/@playwright/test/cli.js test \
  -c services/web/playwright.config.ts; then
  echo "OK: the console in a real browser: detail, send back, bulk replay, endpoints, dashboard, axe ($(($(date +%s) - started)) s)."
else
  echo "The specs of the console failed; with E2E_KEEP=1, their traces stay in $work/playwright" >&2
  exit 1
fi
