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
# LIBREDI_PITR_TOKENS, in its environment: the ids of the api tokens that the files of this
# installation hold, with a comma between them.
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
held=${LIBREDI_PITR_TOKENS:-}
trap 'rm -rf "$folder"' EXIT
# Transactions that were running at that time have an earlier id and end after it. Rows that did not
# change are copied for nothing, and change nothing.
margin=200000

fail() { echo "pitr-restore: $*" >&2; exit 1; }
[[ $held =~ ^[0-9a-f,]*$ ]] || fail "LIBREDI_PITR_TOKENS holds ids of tokens"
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
ANALYZE carried; ANALYZE fresh;

-- A message that was deleted since is back, and the same file came again in between: one of them is
-- the original. The one that is back stays, and the other is named in the report.
CREATE TEMPORARY TABLE left_out (id uuid PRIMARY KEY, reason text NOT NULL, instead uuid) ON COMMIT DROP;
INSERT INTO left_out
SELECT DISTINCT ON (c.id) c.id, 'its file is that of message ' || m.id || ', which is back', m.id
FROM carried c JOIN fresh USING (id) JOIN api.messages m ON m.file_sha256 = c.file_sha256
  AND m.environment_id = c.environment_id AND m.direction = c.direction
  AND m.partner_id IS NOT DISTINCT FROM c.partner_id
WHERE c.duplicate_of IS NULL AND c.replay_of IS NULL AND m.duplicate_of IS NULL AND m.replay_of IS NULL;
INSERT INTO left_out
SELECT DISTINCT ON (c.id) c.id, 'its idempotency key is that of message ' || m.id || ', which is back', m.id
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
WITH RECURSIVE links AS (
  SELECT c.id, c.duplicate_of AS original FROM carried c JOIN fresh USING (id) WHERE c.duplicate_of IS NOT NULL
  UNION ALL SELECT c.id, c.replay_of FROM carried c JOIN fresh USING (id) WHERE c.replay_of IS NOT NULL
), repeats AS (
  SELECT l.id FROM links l JOIN left_out o ON o.id = l.original
  UNION SELECT l.id FROM links l JOIN repeats r ON r.id = l.original)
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
-- One that turned out to repeat a message left out repeats the one that is back in its place.
UPDATE api.messages m SET state = c.state, error = c.error, updated_at = c.updated_at,
    duplicate_of = CASE WHEN o.id IS NULL THEN c.duplicate_of ELSE o.instead END,
    flow_id = coalesce(c.flow_id, m.flow_id), partner_id = coalesce(c.partner_id, m.partner_id)
  FROM carried c JOIN moved USING (id) LEFT JOIN left_out o ON o.id = c.duplicate_of
  WHERE m.id = c.id AND (o.id IS NULL OR (o.instead IS NOT NULL AND o.instead <> m.id));
-- A file kept as evidence stays kept.
UPDATE api.messages m SET legal_hold = true FROM carried c WHERE m.id = c.id AND c.legal_hold AND NOT m.legal_hold;

-- The originals, then what repeats one that is there.
CREATE TEMPORARY TABLE added (id bigint) ON COMMIT DROP;
WITH new AS (
  INSERT INTO api.interchanges OVERRIDING SYSTEM VALUE SELECT l.* FROM interchanges_later l
    WHERE l.duplicate_of IS NULL AND EXISTS (SELECT FROM api.messages m WHERE m.id = l.message_id)
    ON CONFLICT DO NOTHING RETURNING id)
INSERT INTO added SELECT id FROM new;
WITH new AS (
  INSERT INTO api.interchanges OVERRIDING SYSTEM VALUE SELECT l.* FROM interchanges_later l
    WHERE l.duplicate_of IS NOT NULL AND EXISTS (SELECT FROM api.messages m WHERE m.id = l.message_id)
      AND EXISTS (SELECT FROM api.interchanges o WHERE o.id = l.duplicate_of)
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
SQL
  if has api.acknowledgements; then cat <<'SQL'; fi
-- A CONTRL is a message of its own, which may be left out, or be gone since.
UPDATE acknowledgements_later l SET contrl_message_id = NULL
  WHERE contrl_message_id IS NOT NULL AND NOT EXISTS (SELECT FROM api.messages m WHERE m.id = l.contrl_message_id);
INSERT INTO api.acknowledgements OVERRIDING SYSTEM VALUE SELECT l.* FROM acknowledgements_later l
  WHERE EXISTS (SELECT FROM api.message_files f WHERE f.message_id = l.message_id AND f.role = l.role AND f.sha256 = l.sha256)
  ON CONFLICT (id) DO UPDATE SET delivered_at = excluded.delivered_at, failed_at = excluded.failed_at, error = excluded.error;
-- What an interchange that went on waits for (its trigger is not running).
UPDATE api.interchanges i SET acknowledgement_awaited_since = l.acknowledgement_awaited_since
  FROM interchanges_later l WHERE l.id = i.id AND i.message_id IN (SELECT id FROM moved);
SQL
  if has api.messages_in_progress; then cat <<'SQL'; fi
-- Which messages a step is working on: of those that came, and no more of those that went on.
INSERT INTO api.messages_in_progress (message_id)
  SELECT m.id FROM api.messages m JOIN fresh USING (id) WHERE m.state IN ('received', 'parsed', 'validated', 'mapped')
  ON CONFLICT DO NOTHING;
DELETE FROM api.messages_in_progress p USING api.messages m
  WHERE m.id = p.message_id AND m.state NOT IN ('received', 'parsed', 'validated', 'mapped');
SQL
  if has api.partner_days; then cat <<'SQL'; fi
-- What each partner sent on its last day, which its limits count: of a partner that is still there.
INSERT INTO api.partner_days AS d SELECT l.* FROM partner_days_later l
  WHERE EXISTS (SELECT FROM api.partners p WHERE p.id = l.partner_id AND p.environment_id = l.environment_id)
  ON CONFLICT (partner_id) DO UPDATE SET day = excluded.day, files = excluded.files, bytes = excluded.bytes;
SQL
  cat <<'SQL'

ALTER TABLE api.messages ENABLE TRIGGER USER;
ALTER TABLE api.interchanges ENABLE TRIGGER USER;
ALTER TABLE api.transitions ENABLE TRIGGER USER;
ALTER TABLE api.archive_objects ENABLE TRIGGER USER;

-- The numbering goes on from the last reference given.
INSERT INTO api.reference_counters AS c SELECT l.* FROM reference_counters_later l
  WHERE EXISTS (SELECT FROM api.partners p WHERE p.id = l.partner_id AND p.environment_id = l.environment_id)
  ON CONFLICT (environment_id, partner_id, kind) DO UPDATE
    SET next_value = greatest(c.next_value, excluded.next_value), updated_at = now();

-- A revocation made since always wins: the earlier of the two dates, as the api has it. One that was
-- to come at the time recovered may have been made at once since.
CREATE TEMPORARY TABLE revoked ON COMMIT DROP AS
  SELECT l.id, l.name, l.revoked_at FROM tokens_later l JOIN api.tokens t USING (id)
  WHERE l.revoked_at < coalesce(t.revoked_at, 'infinity');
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
-- A token that took the place of another (a rotation) is the same access with a new secret, which the
-- client uses by now: it is kept with the end of the old one. So is one that a file of this
-- installation holds: the connectors', without which nothing they receive is taken in.
CREATE TEMPORARY TABLE replaced (id text) ON COMMIT DROP;
WITH RECURSIVE heirs AS (
  SELECT s.details -> 'details' ->> 'replacedBy' AS id FROM since s JOIN api.tokens t ON t.id = s.entity_id WHERE s.action = 'token.rotate'
  UNION SELECT h.id FROM held h
  UNION SELECT s.details -> 'details' ->> 'replacedBy' FROM since s JOIN heirs h ON h.id = s.entity_id WHERE s.action = 'token.rotate'
), new AS (
  INSERT INTO api.tokens SELECT l.* FROM tokens_later l JOIN heirs h ON h.id = l.id ON CONFLICT DO NOTHING RETURNING id)
INSERT INTO replaced SELECT id FROM new;
-- Those made since and revoked since: the api would take one that .env still names for a new one.
INSERT INTO api.tokens SELECT l.* FROM tokens_later l WHERE l.revoked_at <= now() ON CONFLICT DO NOTHING;

-- What people did to Libredi since, and that is undone. Not what they did with messages, files, dead
-- letters and alerts, which is kept: told to do it again, someone would send twice. Nor what was
-- refused, or changed nothing. A token is undone when it is not there any more.
CREATE TEMPORARY TABLE undone ON COMMIT DROP AS
  SELECT * FROM since s WHERE s.actor_kind <> 'service' AND s.action !~ '^(message|dead-letters|alert|mcp|sample)[.]'
    AND s.action NOT IN ('token.revoke', 'endpoint.test', 'alert-settings.test', 'mapping.run', 'specification.read')
    AND coalesce(s.details ->> 'outcome', 'success') = 'success'
    AND NOT EXISTS (SELECT FROM api.tokens t WHERE
      (s.action = 'token.create' AND t.id = s.entity_id) OR (s.action = 'token.rotate' AND t.id = s.details -> 'details' ->> 'replacedBy'));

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
SELECT '  tokens revoked since, which stay so: ' || count(*) || coalesce(': ' || string_agg(name, ', ' ORDER BY name), '') FROM revoked;
SELECT '  tokens made since that took the place of one, or that this installation uses: ' || count(*) FROM replaced HAVING count(*) > 0;
SELECT '  entries of the audit log: ' || count(*) FROM since;

SELECT 'What was rolled back (the configuration is what it was; do again what you want to keep):'
  WHERE EXISTS (SELECT FROM undone);
SELECT format('  %s  %s %s: %s %s %s', to_char(s.at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), s.actor_kind,
    coalesce(s.details ->> 'tokenName', s.actor), s.action, s.entity_type, s.entity_id || coalesce(' (' || (s.details -> 'details' ->> 'name') || ')', ''))
  FROM undone s ORDER BY s.id LIMIT 500;
SELECT '  and ' || count(*) - 500 || ' more (audit log)' FROM undone HAVING count(*) > 500;

CREATE TEMPORARY TABLE person (n bigint GENERATED ALWAYS AS IDENTITY, line text NOT NULL) ON COMMIT DROP;
INSERT INTO person (line) SELECT format('the %s of the SFTP gateway %s', name, CASE
    WHEN t.fingerprint IS NULL THEN 'was made since, and is gone'
    WHEN n.fingerprint IS NULL THEN 'was removed since, and is back: remove it again'
    ELSE 'was changed since (turned off, a key, a password, a right...), and is what it was: change it again' END)
  FROM gateway_then t FULL JOIN gateway_now n USING (name) WHERE t.fingerprint IS DISTINCT FROM n.fingerprint ORDER BY name;
INSERT INTO person (line) SELECT 'the users of the SFTP gateway are what they were, and could not be compared with those of now: look at each' FROM gateway_unknown;
INSERT INTO person (line) SELECT format('message %s (%s): its %s was made after the time recovered, and is gone', w.id, m.state, string_agg(w.what, ' and its ' ORDER BY w.what))
  FROM without w JOIN api.messages m ON m.id = w.id GROUP BY w.id, m.state ORDER BY w.id;
INSERT INTO person (line) SELECT format('message %s had been deleted since, and is back, failed (RECOVERED): what was done of it is not known', id) FROM stopped ORDER BY id;
INSERT INTO person (line) SELECT format('message %s is under legal hold again: it was lifted since', m.id)
  FROM carried c JOIN api.messages m USING (id) WHERE m.legal_hold AND NOT c.legal_hold ORDER BY m.id;
INSERT INTO person (line) SELECT format('message %s is not carried over: %s', id, reason) FROM left_out ORDER BY id;
INSERT INTO person (line) SELECT format('message %s repeats one that is not carried over, and is as it was at the time recovered', c.id)
  FROM carried c JOIN moved USING (id) JOIN left_out o ON o.id = c.duplicate_of WHERE o.instead IS NULL OR o.instead = c.id ORDER BY c.id;
INSERT INTO person (line) SELECT format('interchange %s of message %s: its reference is in a message that is back', l.control_reference, l.message_id)
  FROM interchanges_later l JOIN api.messages m ON m.id = l.message_id
  WHERE NOT EXISTS (SELECT FROM api.interchanges i WHERE i.id = l.id) ORDER BY l.id;
INSERT INTO person (line) SELECT format('deliveries of message %s to an endpoint that was made since, and is gone, are not recorded', o.message_id)
  FROM deliveries_later l JOIN api.outputs o ON o.id = l.output_id
  WHERE NOT EXISTS (SELECT FROM api.endpoints e WHERE e.id = l.endpoint_id) GROUP BY o.message_id ORDER BY 1;
INSERT INTO person (line) SELECT format('the counter of %s references of the partner %s (%s) is not kept: the partner was made since, and is gone. When you make it again, start it at %s%s',
    kind, partner_id, name, prefix, lpad(next_value::text, greatest(width, length(next_value::text)), '0'))
  FROM counters_named k WHERE NOT EXISTS (SELECT FROM api.partners p WHERE p.id = k.partner_id AND p.environment_id = k.environment_id) ORDER BY environment_id, partner_id, kind;
-- Tried, and still in the queue when the services stopped: either it failed, or its result was not
-- recorded.
INSERT INTO person (line) SELECT format('the delivery of %s to %s was tried (%s) and is not known to have arrived: it is tried again, and may arrive twice',
    j.message -> 'payload' ->> 'fileName', j.message -> 'payload' ->> 'endpoint', j.read_ct)
  FROM pgmq.q_connectors_deliver j WHERE j.read_ct > 0 ORDER BY j.msg_id;
SELECT 'What needs a person:' WHERE EXISTS (SELECT FROM person);
SELECT '  ' || line FROM person ORDER BY n LIMIT 500;
SELECT '  and ' || count(*) - 500 || ' more' FROM person HAVING count(*) > 500;
SQL
}

# The tables, the referenced before those that refer to them.
tables=(api.archive_objects api.messages api.interchanges api.documents api.message_files
  api.acknowledgements api.outputs api.output_files api.deliveries api.transitions api.audit_log
  api.reference_counters api.partner_days api.tokens api.alert_acknowledgements worker.alert_sends
  connectors.file_failures)
queues=(messages messages_dlq worker_events worker_events_dlq connectors_deliver connectors_deliver_dlq)
# Made again from the others, above.
made=(api.messages_in_progress)
# The others stay as they were at the time recovered: the configuration, which is what a recovery
# undoes; constants; what the services make again by themselves. A table or a queue that a migration
# adds belongs to one of these lists (packages/service-kit/src/pitr-carry.script.test.ts).
# shellcheck disable=SC2034 # for the reader, and that test
stay=(api.environments api.partners api.partner_identifiers api.endpoints api.endpoint_secrets
  api.mappings api.mapping_versions api.flows api.flow_mappings api.specifications
  api.alert_settings api.alert_tests api.retention_floors api.as2_certificates
  api.message_states api.state_moves api.enqueuing_moves
  worker.schedules worker.archive_removals worker.retention_progress worker.archive_watch
  worker.archive_blind_times connectors.turns
  queue:worker_schedules queue:worker_schedules_dlq queue:worker_retention queue:worker_retention_dlq)
# Of all these, the tables that came after this script: the database recovered may not have them.
recent=(api.acknowledgements api.messages_in_progress api.partner_days api.as2_certificates
  worker.retention_progress worker.archive_watch worker.archive_blind_times connectors.turns)

# Libredi may have been upgraded since: the columns are compared, not a version.
columns="SELECT coalesce(string_agg(format('%s.%s %s %s', c.table_schema, c.table_name, c.column_name, c.udt_name), ',' ORDER BY c.table_schema, c.table_name, c.ordinal_position), '')
  FROM information_schema.columns c WHERE c.table_schema || '.' || c.table_name IN ($(printf "'%s', " "${tables[@]}" "${made[@]}")$(printf "'pgmq.q_%s', " "${queues[@]}")'')"
then=$(recovered --command="$columns")
now=$(later --command="$columns")
has() { [[ ,$then == *",$1 "* ]]; }
for table in "${tables[@]}" "${queues[@]/#/pgmq.q_}"; do
  has "$table" || [[ " ${recent[*]} " == *" $table "* ]] || fail "the recovered database has no table $table: what came after cannot be carried over. Give --forget, with --advance-numbering"
done
# The migrations too, where they are recorded: one can change rows, such as the moves allowed.
applied() {
  [[ $("$1" --command="SELECT to_regclass('libredi_migrations.applied') IS NOT NULL") == t ]] || return 0
  "$1" --command="SELECT string_agg(version::text, ',' ORDER BY version) FROM libredi_migrations.applied"
}
then+=" $(applied recovered)"
now+=" $(applied later)"
[[ $then == "$now" ]] ||
  fail "Libredi was upgraded after that time, and its tables are not the same: what came after cannot be carried over. Give a time after the upgrade, or --forget, with --advance-numbering"

# Nor is it the same database once a backup was restored in it: its tables are made again, and the ids
# of the rows start again from those of the backup.
same="SELECT string_agg(name || ' ' || coalesce(to_regclass(name)::oid::text, '-'), ',' ORDER BY name) FROM unnest(ARRAY[$(printf "'%s', " "${tables[@]}")'pgmq.meta']) AS name"
[[ $(recovered --command="$same") == "$(later --command="$same")" ]] ||
  fail "the tables of Libredi were made again after that time (a backup was restored): what came after cannot be told from what the backup brought back. Give a time after the backup was restored, or --forget, with --advance-numbering"

present=()
for table in "${tables[@]}"; do if has "$table"; then present+=("$table"); fi; done
tables=("${present[@]}")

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
later --command="COPY (SELECT c.environment_id, c.partner_id, c.kind, c.next_value, c.prefix, c.width, p.name FROM api.reference_counters c JOIN api.partners p ON p.id = c.partner_id) TO STDOUT" >"$folder/counters"
# The SFTP gateway, in a database of its own which goes back whole: what someone closed there is open
# again. Its users, administrators and API keys, without what their use changes. Nothing when it never
# ran; and when its tables are not those known here, the report says so.
: >"$folder/gateway_unknown"
gateway() { # <recovered | later> <file>
  : >"$folder/$2"
  [[ $("$1" --command="SELECT count(*) FROM pg_database WHERE datname = 'sftpgo'") == 1 ]] || return 0
  [[ $("$1" --dbname=sftpgo --command="SELECT to_regclass('public.users') IS NOT NULL") == t ]] || return 0
  "$1" --dbname=sftpgo --command="COPY (
      SELECT 'user ' || username, md5((to_jsonb(u) - ARRAY['updated_at', 'last_login', 'last_quota_update', 'used_quota_size', 'used_quota_files',
        'used_upload_data_transfer', 'used_download_data_transfer', 'first_download', 'first_upload'])::text) FROM users u WHERE deleted_at = 0
      UNION ALL SELECT 'administrator ' || username, md5((to_jsonb(a) - ARRAY['updated_at', 'last_login'])::text) FROM admins a
      UNION ALL SELECT 'API key ' || key_id || ' (' || name || ')', md5((to_jsonb(k) - ARRAY['updated_at', 'last_use_at'])::text) FROM api_keys k
    ) TO STDOUT" >"$folder/$2" || { : >"$folder/$2"; echo 1 >"$folder/gateway_unknown"; }
}
gateway recovered gateway_then
gateway later gateway_now
[[ ! -s $folder/gateway_unknown ]] || { : >"$folder/gateway_then"; : >"$folder/gateway_now"; }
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
CREATE TEMPORARY TABLE counters_named (environment_id smallint, partner_id bigint, kind text, next_value bigint, prefix text, width smallint, name text) ON COMMIT DROP;
SQL
  for table in "${tables[@]}"; do echo "ANALYZE ${table#*.}_later;"; done
  echo "\\copy sequences_later FROM '$folder/sequences'"
  echo "\\copy gone FROM '$folder/gone'"
  echo "\\copy counters_named FROM '$folder/counters'"
  for when in "then" now; do
    echo "CREATE TEMPORARY TABLE gateway_$when (name text, fingerprint text) ON COMMIT DROP;"
    echo "\\copy gateway_$when FROM '$folder/gateway_$when'"
  done
  echo "CREATE TEMPORARY TABLE gateway_unknown (yes integer) ON COMMIT DROP;"
  echo "\\copy gateway_unknown FROM '$folder/gateway_unknown'"
  echo "CREATE TEMPORARY TABLE held ON COMMIT DROP AS SELECT unnest(string_to_array('$held', ',')) AS id;"
  facts
  # The queues are what they are now. A job of a message that was deleted since, and that is back,
  # goes on when it still waits; when it is gone, what was done of it is not known: it is not done
  # again, and the message waits for a person.
  echo "CREATE TEMPORARY TABLE unknown (id uuid) ON COMMIT DROP;"
  for queue in "${queues[@]}"; do
    cat <<SQL
INSERT INTO unknown SELECT g.id FROM pgmq.q_$queue j JOIN gone g ON g.id::text = j.message ->> 'messageId'
  WHERE j.message ->> 'type' ~ '^(message|contrl|transport)[.]' AND NOT EXISTS (SELECT FROM q_${queue}_later l WHERE l.msg_id = j.msg_id);
DELETE FROM pgmq.q_$queue;
INSERT INTO pgmq.q_$queue OVERRIDING SYSTEM VALUE SELECT l.* FROM q_${queue}_later l
  WHERE NOT EXISTS (SELECT FROM left_out o WHERE o.id::text = coalesce(l.message ->> 'messageId', l.message -> 'message' ->> 'messageId'));
SQL
  done
  cat <<'SQL'
CREATE TEMPORARY TABLE stopped ON COMMIT DROP AS
  SELECT m.id, api.apply_transition(m.id, m.state, 'failed', 'pitr-restore', NULL, NULL, NULL, jsonb_build_object(
    'code', 'RECOVERED', 'message', 'The database was recovered to an earlier time. This message had been deleted since, and its next step may have been done before: look whether it was delivered, then replay it or leave it.'))
  FROM api.messages m WHERE m.id IN (SELECT id FROM unknown) AND m.state IN ('received', 'parsed', 'validated', 'mapped');
SQL
  told
  echo "COMMIT;"
} >"$folder/carry.sql"
recovered --file="$folder/carry.sql" >"$report" ||
  fail "what came after that time could not be carried over"
