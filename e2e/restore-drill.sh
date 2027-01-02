# shellcheck shell=sh disable=SC2154 # $work, $project and the functions come from scripts/e2e-compose.sh
# The restore drill, on the stack scripts/e2e-compose.sh started: sourced by it when E2E_DRILL is
# set, after the checks of #114 and #115, with its compose, query, as_root, partner_sftp, $project
# and $work.
#
#   E2E_DRILL=1 scripts/e2e-compose.sh
#
# A real loss, end to end. The services stop; scripts/backup.sh takes an encrypted and signed backup
# (keys of this run only) and scripts/verify-backup.sh checks it; then every volume of the stack is
# destroyed and the archive emptied. The stack starts again from nothing, as on a new machine, and
# scripts/restore.sh brings everything back. Then it checks that:
#   - the messages, their transitions, the audit log, the archive objects of the database, the
#     numbering, the queues and the migrations are the same, row for row (counts and checksums);
#   - the files of the archive are the same, byte for byte, and so are those of the configuration
#     folder (#455), which the loss empties but for its secrets/, kept apart with .env;
#   - the worker loads the registries of the restored folder, and the connectors their endpoints;
#   - the SFTP gateway kept its host key and its partner: the partner uploads a new order with a
#     client that refuses any other host key than the one it saw before, and the order reaches the
#     ERP;
#   - the numbering goes on: a despatch from the ERP gets the next interchange number (IC000902
#     after the end-to-end test), not one already sent;
#   - scripts/check-archive.sh finds every file the database refers to in the archive, and intact;
#   - scripts/check-stack.sh finds every service healthy, the queues drained and the backup.
# The backup reads the archive as the caller, which the services run as (LIBREDI_UID).

echo
echo "Restore drill: back up, destroy every volume, restore, compare."
drill="$work/drill"
mkdir -p "$drill/keys"

# What must come back, row for row and byte for byte.
fingerprint() {
  query "SELECT 'messages ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || state || ':' || coalesce(encode(file_sha256, 'hex'), '-'), ',' ORDER BY id), '')) FROM api.messages"
  query "SELECT 'transitions ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || message_id::text || ':' || from_state || '>' || to_state || ':' || login_role, ',' ORDER BY id), '')) FROM api.transitions"
  query "SELECT 'audit log ' || count(*) || ' ' || md5(coalesce(string_agg(id::text || ':' || action || ':' || entity_id, ',' ORDER BY id), '')) FROM api.audit_log"
  query "SELECT 'archive objects ' || count(*) || ' ' || md5(coalesce(string_agg(encode(sha256, 'hex'), ',' ORDER BY sha256), '')) FROM api.archive_objects"
  query "SELECT 'counter ' || partner_id || ' ' || kind || ' ' || next_value FROM api.reference_counters ORDER BY 1"
  query "SELECT 'queue ' || queue_name || ' ' || queue_length FROM pgmq.metrics_all() ORDER BY queue_name"
  query "SELECT 'migrations ' || count(*) || ' ' || max(version) FROM libredi_migrations.applied"
  as_root sh -c 'cd /w/archive && find objects -type f | sort | xargs sha256sum' >"$drill/files"
  [ -s "$drill/files" ] || { echo "Cannot read the archive files" >&2; exit 1; }
  echo "archive files $(wc -l <"$drill/files" | tr -d ' ') $(sha256sum <"$drill/files" | cut -c1-64)"
  (cd "$config" && find . -path ./secrets -prune -o -type f -print | sort | xargs sha256sum) \
    >"$drill/config-files"
  [ -s "$drill/config-files" ] || { echo "Cannot read the configuration folder" >&2; exit 1; }
  echo "configuration files $(wc -l <"$drill/config-files" | tr -d ' ') $(sha256sum <"$drill/config-files" | cut -c1-64)"
}
# Starts or stops services, and shows why when it fails.
services() {
  compose "$@" >"$drill/compose.log" 2>&1 || { cat "$drill/compose.log" >&2; exit 1; }
}

# The SFTP gateway's host key, as the partner's client knows it.
ssh-keyscan -T 5 -p "$LIBREDI_SFTP_PORT" 127.0.0.1 2>/dev/null | sort >"$drill/known_hosts"
[ -s "$drill/known_hosts" ] || { echo "The SFTP gateway gave no host key" >&2; exit 1; }

# 1. The services that write stop; then the backup, and its check.
services stop api worker connectors sftp-gateway
fingerprint >"$drill/before"
postgres_image=$(compose config --images postgres)
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$drill/keys:/keys" \
  --entrypoint age-keygen "$postgres_image" -o /keys/identity.txt 2>/dev/null
docker run --rm --network none --user "$(id -u):$(id -g)" --volume "$drill/keys:/keys:ro" \
  --entrypoint age-keygen "$postgres_image" -y /keys/identity.txt >"$drill/keys/recipients.txt"
ssh-keygen -q -t ed25519 -N '' -C libredi-backup -f "$drill/keys/sign"
COMPOSE_PROJECT_NAME="$project" scripts/backup.sh --recipients "$drill/keys/recipients.txt" \
  --sign-key "$drill/keys/sign" --out "$drill/backup" --archive "$work/archive"
COMPOSE_PROJECT_NAME="$project" scripts/verify-backup.sh "$drill/backup" \
  --signer "$drill/keys/sign.pub" --identity "$drill/keys/identity.txt"

# 2. The loss: every volume (database, SFTP gateway's host keys and files), the archive, and the
# configuration but its secrets/, which are kept apart with .env and put back by hand. What remains
# of the configuration is what scripts/init-env.sh makes on a new machine: its folders, and
# connectors.json without endpoints.
services down --volumes
as_root rm -rf /w/archive/objects
find "$config" -mindepth 1 -maxdepth 1 ! -name secrets -exec rm -rf {} +
mkdir -p "$config/connectors" "$config/flows" "$config/registries" "$config/alerts"
cp services/connectors/connectors.compose.json "$config/connectors/connectors.json"
echo "Destroyed every volume of the stack, the archive and the configuration but its secrets."

# 3. A new start, as on a new machine (docs/backup.md#restore): only the database, and the SFTP
# gateway once for its volumes, since the worker cannot start without its flows; then the restore.
services up --detach --wait postgres sftp-gateway
services stop sftp-gateway
COMPOSE_PROJECT_NAME="$project" scripts/restore.sh "$drill/backup" --signer "$drill/keys/sign.pub" \
  --identity "$drill/keys/identity.txt" --archive "$work/archive" --no-advance --yes

# 4. Row for row and byte for byte.
fingerprint >"$drill/after"
if ! diff "$drill/before" "$drill/after" >&2; then
  echo "The restored stack differs from the one backed up (above: < before, > after)" >&2
  exit 1
fi
echo "Restored, identical to what was backed up:"
sed 's/^/  /' "$drill/after"
COMPOSE_PROJECT_NAME="$project" LIBREDI_ARCHIVE_PATH="$work/archive" scripts/check-archive.sh --read \
  2>"$drill/check-archive.log" || { cat "$drill/check-archive.log" >&2; exit 1; }

# 5. The stack works again, with the same host key and the numbering where it was. Counted from
# where they are, so that the drill also follows E2E_MEASURE or E2E_CHAOS.
services up --detach --wait api worker translator connectors sftp-gateway
# The registries of the restored folder (the flows are in the database since #452).
compose logs --no-log-prefix worker | grep '"registries loaded"' | grep -q '"registries":\["' ||
  { echo "The worker did not load the registries of the restored configuration" >&2; compose logs worker | tail -n 20 >&2; exit 1; }
delivered=$(query "SELECT count(*) FROM api.messages WHERE direction = 'inbound' AND state = 'delivered'")
next=$(query "SELECT prefix || lpad(next_value::text, width, '0') FROM api.reference_counters WHERE partner_id = 1 AND kind = 'interchange'")
ssh-keyscan -T 5 -p "$LIBREDI_SFTP_PORT" 127.0.0.1 2>/dev/null | sort | cmp -s - "$drill/known_hosts" ||
  { echo "The SFTP gateway's host key changed: partners would refuse it" >&2; exit 1; }
sed -e 's/IC000101/IC000199/g' -e 's/PO-0100/PO-0199/' examples/flows/orders-to-csv/fixtures/po-0100.edi \
  >"$drill/po-0199.edi"
printf '%s\n' "put $drill/po-0199.edi in/po-0199.edi" |
  sftp -q -b - -i "$work/partner.key" -P "$LIBREDI_SFTP_PORT" -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$drill/known_hosts" -o LogLevel=ERROR retail@127.0.0.1
tries=0
until [ "$(query "SELECT count(*) FROM api.messages WHERE direction = 'inbound' AND state = 'delivered'")" = $((delivered + 1)) ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "The order sent after the restore was not delivered" >&2; query "SELECT direction, state, error FROM api.messages"; exit 1; }
  sleep 1
done
echo "The partner's client accepted the same host key, and its new order was delivered to the ERP."
# Another despatch (the same file again would be a duplicate, rightly).
sed 's/DES-0001/DES-0002/' examples/flows/csv-to-desadv/fixtures/des-0001.csv \
  >"$work/erp/out/despatch-after-restore.csv"
tries=0
# Of the test environment, so marked as a test in its name too (#604, #608).
until [ -f "$work/partner/in/$next.test.edi" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] || { echo "No $next.test.edi in the partner's folder after the restore" >&2; ls "$work/partner/in" >&2; exit 1; }
  sleep 1
done

# 6. The restored stack as its operator sees it (scripts/check-stack.sh): every service healthy,
# the migrations applied, the queues drained, and the backup of the drill known.
COMPOSE_PROJECT_NAME="$project" COMPOSE_FILE="compose.yaml:e2e/compose.e2e.yaml" \
  scripts/check-stack.sh --backups "$drill" \
  --services "postgres migrate api worker translator connectors sftp-gateway" >"$drill/health" || true
sed 's/^/  /' "$drill/health"
if grep -E 'PROBLEM  ([a-z-]+: (not started|[0-9]+ of [0-9]+ replicas)|migrate|PostgreSQL|[a-z_]+: [0-9]+ jobs|no backup|the last backup|cannot read)' \
  "$drill/health" >&2; then
  echo "scripts/check-stack.sh sees a problem on the restored stack (above)" >&2
  exit 1
fi
echo "OK: restore drill, everything came back, and the next despatch is $next."
