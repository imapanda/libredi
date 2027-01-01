#!/usr/bin/env bash
# Point-in-time recovery, what a database recovered to a time must still know of what came after it
# (docs/point-in-time-recovery.md, "What a recovery keeps"). scripts/pitr-restore.sh runs it in the
# container that recovers, before the recovered database takes its place:
#
#   pitr-carry.sh <port> <transaction> <folder> <report>
#
# <port>         of a second server, read only, on the same database at a later time: the data that
#                was in use, or the log replayed to its end.
# <transaction>  the next transaction id of the recovered database, when its recovery ended.
# <folder>       where the rows travel, on the volume of the database.
# <report>       the file to write what was carried over, and what was rolled back.
#
# A recovery undoes what people did to Libredi, not what Libredi did with its partners: a file that
# was received, a reference that was given, an interchange that was sent are facts, and forgetting
# them sends an invoice twice, or loses an order. So every message that moved after that time is
# carried over as it is now, with its interchanges, files, outputs, deliveries, history and jobs;
# the counters go on; a revoked token stays revoked; the audit log keeps its entries. The
# configuration (partners, flows, mappings, endpoints, new tokens) is what it was: the report lists
# what was changed since.
#
# The later database is a continuation of the recovered one, in the same files: a row that was
# written since has a later transaction id, and no id it took is used in the recovered one. What is
# carried is thus copied as it is, ids included. All of it is one transaction: it is carried whole,
# or the recovery fails and nothing changes.
set -euo pipefail
export LC_ALL=C
port=$1 since=$2 folder=$3 report=$4
# Transactions that were running at that time have an earlier id and end after it. Rows that did not
# change are copied for nothing, and change nothing.
margin=200000

fail() { echo "pitr-restore: $*" >&2; exit 1; }
later() {
  psql --username=libredi --dbname=libredi --port="$port" --quiet --tuples-only --no-align \
    --set=ON_ERROR_STOP=1 "$@"
}
recovered() {
  psql --username=libredi --dbname=libredi --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 "$@"
}

# What is done with the rows, in the transaction. The tables named *_later hold those that the later
# database wrote since the time recovered.
facts() {
  cat <<'SQL'
-- A configuration that was made since is gone: what refers to it refers to nothing. The message
-- keeps its file, its history and its references.
CREATE TEMPORARY TABLE carried ON COMMIT DROP AS SELECT * FROM messages_later;
CREATE TEMPORARY TABLE without (id uuid, what text) ON COMMIT DROP;
WITH lost AS (
  UPDATE carried c SET partner_id = NULL WHERE partner_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM api.partners p WHERE p.id = c.partner_id AND p.environment_id = c.environment_id) RETURNING id)
INSERT INTO without SELECT id, 'partner' FROM lost;
WITH lost AS (
  UPDATE carried c SET flow_id = NULL WHERE flow_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM api.flows f WHERE f.id = c.flow_id AND f.environment_id = c.environment_id) RETURNING id)
INSERT INTO without SELECT id, 'flow' FROM lost;
WITH lost AS (
  UPDATE carried c SET endpoint_id = NULL WHERE endpoint_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM api.endpoints e WHERE e.id = c.endpoint_id AND e.environment_id = c.environment_id) RETURNING id)
INSERT INTO without SELECT id, 'endpoint' FROM lost;

CREATE TEMPORARY TABLE fresh ON COMMIT DROP AS
  SELECT c.id FROM carried c WHERE NOT EXISTS (SELECT FROM api.messages m WHERE m.id = c.id);
CREATE UNIQUE INDEX ON fresh (id);

-- A message that was deleted since is back, and the same file came again in between: one of them is
-- the original. The one that is back stays, and the other is named in the report.
CREATE TEMPORARY TABLE left_out (id uuid PRIMARY KEY, reason text NOT NULL) ON COMMIT DROP;
INSERT INTO left_out
SELECT DISTINCT ON (c.id) c.id, 'its file is that of message ' || m.id || ', which is back'
FROM carried c JOIN fresh USING (id) JOIN api.messages m ON m.file_sha256 = c.file_sha256
  AND m.environment_id = c.environment_id AND m.direction = c.direction
  AND m.partner_id IS NOT DISTINCT FROM c.partner_id
WHERE c.duplicate_of IS NULL AND c.replay_of IS NULL AND m.duplicate_of IS NULL AND m.replay_of IS NULL;
INSERT INTO left_out
SELECT DISTINCT ON (c.id) c.id, 'its idempotency key is that of message ' || m.id || ', which is back'
FROM carried c JOIN fresh USING (id) JOIN api.messages m ON m.idempotency_key = c.idempotency_key
  AND m.environment_id = c.environment_id
WHERE c.idempotency_key IS NOT NULL
ON CONFLICT DO NOTHING;
-- Two partners that are gone sent the same file: with no partner, one of them is the original.
INSERT INTO left_out
SELECT id, 'its partner is gone, and so is that of another message with the same file'
FROM (SELECT c.id, row_number() OVER (PARTITION BY c.environment_id, c.direction, c.file_sha256 ORDER BY c.id) AS n
  FROM carried c JOIN fresh USING (id)
  WHERE c.partner_id IS NULL AND c.file_sha256 IS NOT NULL AND c.duplicate_of IS NULL AND c.replay_of IS NULL) AS same
WHERE n > 1 ON CONFLICT DO NOTHING;
-- And what repeats one of those.
WITH RECURSIVE repeats AS (
  SELECT c.id FROM carried c JOIN fresh USING (id) JOIN left_out o ON o.id IN (c.duplicate_of, c.replay_of)
  UNION
  SELECT c.id FROM carried c JOIN fresh USING (id) JOIN repeats r ON r.id IN (c.duplicate_of, c.replay_of))
INSERT INTO left_out SELECT id, 'it repeats a message that is not carried over' FROM repeats ON CONFLICT DO NOTHING;

-- The triggers check and record what the services do: here, what they did is copied.
ALTER TABLE api.messages DISABLE TRIGGER USER;
ALTER TABLE api.interchanges DISABLE TRIGGER USER;
ALTER TABLE api.transitions DISABLE TRIGGER USER;
ALTER TABLE api.archive_objects DISABLE TRIGGER USER;

INSERT INTO api.archive_objects SELECT * FROM archive_objects_later ON CONFLICT DO NOTHING;
-- A file that was to be removed and that a message names again stays.
DELETE FROM worker.archive_removals r USING archive_objects_later l WHERE r.sha256 = encode(l.sha256, 'hex');

INSERT INTO api.messages SELECT c.* FROM carried c JOIN fresh USING (id)
  WHERE NOT EXISTS (SELECT FROM left_out o WHERE o.id = c.id);

-- A message of before moves on only if the gateway recorded the move: a state written by hand since,
-- which may be the mistake to undo, has none.
CREATE TEMPORARY TABLE moved ON COMMIT DROP AS
  SELECT DISTINCT t.message_id AS id FROM transitions_later t
  JOIN api.messages m ON m.id = t.message_id
  WHERE NOT EXISTS (SELECT FROM api.transitions o WHERE o.id = t.id)
    AND NOT EXISTS (SELECT FROM fresh f WHERE f.id = t.message_id);
UPDATE api.messages m SET state = c.state, error = c.error, duplicate_of = c.duplicate_of,
    updated_at = c.updated_at, flow_id = coalesce(c.flow_id, m.flow_id), partner_id = coalesce(c.partner_id, m.partner_id)
  FROM carried c JOIN moved USING (id) WHERE m.id = c.id;
-- A file kept as evidence stays kept.
UPDATE api.messages m SET legal_hold = true FROM carried c WHERE m.id = c.id AND c.legal_hold AND NOT m.legal_hold;

CREATE TEMPORARY TABLE added (id bigint) ON COMMIT DROP;
WITH new AS (
  INSERT INTO api.interchanges OVERRIDING SYSTEM VALUE SELECT l.* FROM interchanges_later l
    WHERE EXISTS (SELECT FROM api.messages m WHERE m.id = l.message_id)
      AND (l.duplicate_of IS NULL OR EXISTS (SELECT FROM api.interchanges o WHERE o.id = l.duplicate_of)
        OR EXISTS (SELECT FROM interchanges_later o WHERE o.id = l.duplicate_of))
    ON CONFLICT DO NOTHING RETURNING id)
INSERT INTO added SELECT id FROM new;
-- A document that was there gets what its message's steps wrote in it since.
INSERT INTO api.documents AS d OVERRIDING SYSTEM VALUE SELECT l.* FROM documents_later l
  WHERE EXISTS (SELECT FROM api.messages m WHERE m.id = l.message_id)
    AND (l.interchange_id IS NULL OR EXISTS (SELECT FROM api.interchanges i WHERE i.id = l.interchange_id))
  ON CONFLICT (message_id, position) DO UPDATE SET interchange_id = coalesce(excluded.interchange_id, d.interchange_id),
    reference = coalesce(excluded.reference, d.reference), message_type = coalesce(excluded.message_type, d.message_type),
    message_version = coalesce(excluded.message_version, d.message_version),
    edifact_sha256 = coalesce(excluded.edifact_sha256, d.edifact_sha256),
    canonical_sha256 = coalesce(excluded.canonical_sha256, d.canonical_sha256)
  WHERE d.message_id IN (SELECT id FROM moved);
INSERT INTO api.message_files SELECT l.* FROM message_files_later l
  WHERE EXISTS (SELECT FROM api.messages m WHERE m.id = l.message_id) ON CONFLICT DO NOTHING;
INSERT INTO api.outputs OVERRIDING SYSTEM VALUE SELECT l.* FROM outputs_later l
  WHERE EXISTS (SELECT FROM api.messages m WHERE m.id = l.message_id) ON CONFLICT DO NOTHING;
INSERT INTO api.output_files AS f SELECT l.* FROM output_files_later l
  WHERE EXISTS (SELECT FROM api.outputs o WHERE o.id = l.output_id)
  ON CONFLICT (output_id, file_name) DO UPDATE SET delivered_at = coalesce(f.delivered_at, excluded.delivered_at);
INSERT INTO api.deliveries AS d SELECT l.* FROM deliveries_later l
  WHERE EXISTS (SELECT FROM api.outputs o WHERE o.id = l.output_id)
    AND EXISTS (SELECT FROM api.endpoints e WHERE e.id = l.endpoint_id)
  ON CONFLICT (output_id, endpoint_id) DO UPDATE
    SET attempts = greatest(d.attempts, excluded.attempts), delivered_at = coalesce(d.delivered_at, excluded.delivered_at);
INSERT INTO api.transitions OVERRIDING SYSTEM VALUE SELECT l.* FROM transitions_later l
  WHERE EXISTS (SELECT FROM api.messages m WHERE m.id = l.message_id) ON CONFLICT DO NOTHING;

ALTER TABLE api.messages ENABLE TRIGGER USER;
ALTER TABLE api.interchanges ENABLE TRIGGER USER;
ALTER TABLE api.transitions ENABLE TRIGGER USER;
ALTER TABLE api.archive_objects ENABLE TRIGGER USER;

-- The numbering goes on from the last reference given.
INSERT INTO api.reference_counters AS c SELECT l.* FROM reference_counters_later l
  WHERE EXISTS (SELECT FROM api.partners p WHERE p.id = l.partner_id AND p.environment_id = l.environment_id)
  ON CONFLICT (environment_id, partner_id, kind) DO UPDATE
    SET next_value = greatest(c.next_value, excluded.next_value), updated_at = now();

-- What someone refused since stays refused.
CREATE TEMPORARY TABLE revoked ON COMMIT DROP AS
  SELECT l.id, l.name, l.revoked_at FROM tokens_later l JOIN api.tokens t USING (id)
  WHERE l.revoked_at IS NOT NULL AND t.revoked_at IS NULL;
UPDATE api.tokens t SET revoked_at = r.revoked_at FROM revoked r WHERE r.id = t.id;

INSERT INTO api.alert_acknowledgements SELECT * FROM alert_acknowledgements_later ON CONFLICT DO NOTHING;
-- An alert that was sent is not sent again.
INSERT INTO worker.alert_sends AS a SELECT * FROM alert_sends_later
  ON CONFLICT (key) DO UPDATE SET status = excluded.status, at = excluded.at,
    delivery_id = excluded.delivery_id, attempts = excluded.attempts, reason = excluded.reason;
-- A file of a partner that was set aside, or released, stays so.
INSERT INTO connectors.file_failures SELECT * FROM file_failures_later
  ON CONFLICT (endpoint, name, size, modified_at) DO UPDATE SET failures = excluded.failures,
    last_code = excluded.last_code, last_failed_at = excluded.last_failed_at, quarantined_at = excluded.quarantined_at,
    quarantined_to = excluded.quarantined_to, released_at = excluded.released_at;

CREATE TEMPORARY TABLE since ON COMMIT DROP AS
  SELECT l.* FROM audit_log_later l WHERE NOT EXISTS (SELECT FROM api.audit_log a WHERE a.id = l.id);
INSERT INTO api.audit_log OVERRIDING SYSTEM VALUE SELECT * FROM since;

-- No id that was given since is given again, to another partner or flow.
SELECT setval(format('%I.%I', l.schema, l.name)::regclass, greatest(l.value, coalesce(s.last_value, 1)))
  FROM sequences_later l JOIN pg_sequences s ON s.schemaname = l.schema AND s.sequencename = l.name \g /dev/null
SQL
}

# The report, at the end of the transaction: for the person who recovers. It quotes names of the
# configuration and ids, never the content of a message.
told() {
  cat <<'SQL'
SELECT 'What came after the time recovered, and is kept:';
SELECT '  messages received since: ' || (SELECT count(*) FROM fresh f WHERE NOT EXISTS (SELECT FROM left_out o WHERE o.id = f.id))
  || coalesce(' (' || (SELECT string_agg(state || ' ' || n, ', ' ORDER BY state) FROM (
      SELECT m.state, count(*) AS n FROM api.messages m JOIN fresh USING (id) GROUP BY m.state) AS by_state) || ')', '');
SELECT '  messages of before that went on: ' || count(*) FROM moved;
SELECT '  interchanges, with their references: ' || count(*) FROM added;
SELECT '  tokens revoked since, and revoked again: ' || count(*) || coalesce(': ' || string_agg(name, ', ' ORDER BY name), '') FROM revoked;
SELECT '  entries of the audit log: ' || count(*) FROM since;

SELECT 'What was rolled back (the configuration is what it was; do again what you want to keep):'
  WHERE EXISTS (SELECT FROM since WHERE entity_type <> 'message');
SELECT format('  %s  %s %s: %s %s %s', to_char(s.at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), s.actor_kind, s.actor,
    s.action, s.entity_type, s.entity_id)
  FROM since s WHERE s.entity_type <> 'message' ORDER BY s.id LIMIT 500;
SELECT '  and ' || count(*) - 500 || ' more (audit log)' FROM since WHERE entity_type <> 'message' HAVING count(*) > 500;

SELECT 'What needs a person:' WHERE EXISTS (SELECT FROM without) OR EXISTS (SELECT FROM left_out) OR EXISTS (SELECT FROM stopped) OR EXISTS (
  SELECT FROM interchanges_later l JOIN api.messages m ON m.id = l.message_id WHERE NOT EXISTS (SELECT FROM api.interchanges i WHERE i.id = l.id));
SELECT format('  message %s (%s): its %s was made after the time recovered, and is gone', w.id, m.state, string_agg(w.what, ' and its ' ORDER BY w.what))
  FROM without w JOIN api.messages m ON m.id = w.id GROUP BY w.id, m.state ORDER BY w.id LIMIT 200;
SELECT format('  message %s had been deleted since, and is back, failed (RECOVERED): what was done of it is not known', id) FROM stopped ORDER BY id LIMIT 200;
SELECT format('  message %s is not carried over: %s', id, reason) FROM left_out ORDER BY id LIMIT 200;
SELECT format('  interchange %s of message %s: its reference is in a message that is back', l.control_reference, l.message_id)
  FROM interchanges_later l JOIN api.messages m ON m.id = l.message_id
  WHERE NOT EXISTS (SELECT FROM api.interchanges i WHERE i.id = l.id) ORDER BY l.id LIMIT 200;
SQL
}

# The tables, the referenced before those that refer to them.
tables=(api.archive_objects api.messages api.interchanges api.documents api.message_files
  api.outputs api.output_files api.deliveries api.transitions api.audit_log api.reference_counters
  api.tokens api.alert_acknowledgements worker.alert_sends connectors.file_failures)
queues=(messages messages_dlq worker_events worker_events_dlq connectors_deliver connectors_deliver_dlq)

# Libredi may have been upgraded since: the columns are compared, not a version.
columns="SELECT coalesce(string_agg(format('%s.%s %s %s', c.table_schema, c.table_name, c.column_name, c.udt_name), ',' ORDER BY c.table_schema, c.table_name, c.ordinal_position), '')
  FROM information_schema.columns c WHERE c.table_schema || '.' || c.table_name IN ($(printf "'%s', " "${tables[@]}")$(printf "'pgmq.q_%s', " "${queues[@]}")'')"
then=$(recovered --command="$columns")
now=$(later --command="$columns")
for table in "${tables[@]}" "${queues[@]/#/pgmq.q_}"; do
  [[ ,$then == *",$table "* ]] || fail "the recovered database has no table $table: what came after cannot be carried over. Give --forget, with --advance-numbering"
done
[[ $then == "$now" ]] ||
  fail "Libredi was upgraded after that time, and its tables are not the same: what came after cannot be carried over. Give a time after the upgrade, or --forget, with --advance-numbering"

now=$(later --command="SELECT pg_snapshot_xmax(pg_current_snapshot())")
age=$((now - since + margin))
((age > 0)) || fail "the later database is not after the recovered one"


mkdir -p "$folder"
for table in "${tables[@]}"; do
  later --command="COPY (SELECT * FROM $table WHERE age(xmin) <= $age) TO STDOUT" >"$folder/$table"
done
for queue in "${queues[@]}"; do
  later --command="COPY (SELECT * FROM pgmq.q_$queue) TO STDOUT" >"$folder/q_$queue"
done
later --command="COPY (SELECT schemaname, sequencename, last_value FROM pg_sequences WHERE last_value IS NOT NULL AND schemaname IN ('api', 'worker', 'connectors', 'pgmq')) TO STDOUT" >"$folder/sequences"
# The messages that jobs of the recovered database are about, and that the later one no longer has.
recovered --command="SELECT DISTINCT message ->> 'messageId' FROM (
    $(for queue in "${queues[@]}"; do printf 'SELECT message FROM pgmq.q_%s UNION ALL ' "$queue"; done) SELECT NULL
  ) AS j (message) WHERE message ->> 'messageId' ~ '^[0-9a-f-]{36}$'" >"$folder/asked"
{
  echo "COPY (SELECT id FROM unnest(ARRAY["
  sed "s/.*/'&'/" "$folder/asked" | paste -sd, -
  echo "]::uuid[]) AS a (id) WHERE NOT EXISTS (SELECT FROM api.messages m WHERE m.id = a.id)) TO STDOUT;"
} | later >"$folder/gone"

{
  echo "BEGIN;"
  for table in "${tables[@]}"; do
    echo "CREATE TEMPORARY TABLE ${table#*.}_later (LIKE $table) ON COMMIT DROP;"
    echo "\\copy ${table#*.}_later FROM '$folder/$table'"
  done
  for queue in "${queues[@]}"; do
    echo "CREATE TEMPORARY TABLE q_${queue}_later (LIKE pgmq.q_$queue) ON COMMIT DROP;"
    echo "\\copy q_${queue}_later FROM '$folder/q_$queue'"
  done
  cat <<'SQL'
CREATE TEMPORARY TABLE sequences_later (schema text, name text, value bigint) ON COMMIT DROP;
CREATE TEMPORARY TABLE gone (id uuid) ON COMMIT DROP;
ANALYZE messages_later; ANALYZE transitions_later; ANALYZE archive_objects_later;
SQL
  echo "\\copy sequences_later FROM '$folder/sequences'"
  echo "\\copy gone FROM '$folder/gone'"
  facts
  # The queues are what they are now. A job of a message that was deleted since, and that is back,
  # goes on when it still waits; when it is gone, what was done of it is not known: it is not done
  # again, and the message waits for a person.
  echo "CREATE TEMPORARY TABLE unknown (id uuid) ON COMMIT DROP;"
  for queue in "${queues[@]}"; do
    cat <<SQL
INSERT INTO unknown SELECT g.id FROM pgmq.q_$queue j JOIN gone g ON g.id::text = j.message ->> 'messageId'
  WHERE NOT EXISTS (SELECT FROM q_${queue}_later l WHERE l.msg_id = j.msg_id);
DELETE FROM pgmq.q_$queue;
INSERT INTO pgmq.q_$queue OVERRIDING SYSTEM VALUE SELECT l.* FROM q_${queue}_later l
  WHERE NOT EXISTS (SELECT FROM left_out o WHERE o.id::text = coalesce(l.message ->> 'messageId', l.message -> 'message' ->> 'messageId'));
SQL
  done
  cat <<'SQL'
CREATE TEMPORARY TABLE stopped ON COMMIT DROP AS
  SELECT m.id, api.apply_transition(m.id, m.state, 'failed', 'pitr-restore', NULL, NULL, NULL, jsonb_build_object(
    'code', 'RECOVERED', 'message', 'The database was recovered to an earlier time. This message had been deleted since, and its next step may have been done before: look whether it was delivered, then replay it or leave it.'))
  FROM api.messages m WHERE m.id IN (SELECT id FROM unknown)
    AND EXISTS (SELECT FROM api.state_moves s WHERE s.from_state = m.state AND s.to_state = 'failed');
SQL
  told
  echo "COMMIT;"
} >"$folder/carry.sql"
recovered --file="$folder/carry.sql" >"$report" ||
  fail "what came after that time could not be carried over"
rm -rf "$folder"
