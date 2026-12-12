-- Retention (#456): the policy of contracts/retention, run by the worker for each environment every
-- hour (`retention.sweep`, on a queue of its own). A message past its retention, done with and not
-- on legal hold, goes with what hangs on it (its transitions, interchanges, documents and outputs);
-- an archived file goes once no message refers to it any more, from the database at once and from
-- the archive at least an hour later. The audit log stays, and says what each run removed. Until
-- LIBREDI_RETENTION_APPLY=on, the worker only reports what is past its retention (a dry run). It
-- also gives the alerts back the direction they lost in 0016 (#499), at the end.
--
--   worker_retention   worker → worker   the retention sweeps, and their follow-ups

SET LOCAL ROLE libredi_owner;

SELECT pgmq.create(queue) FROM unnest(ARRAY['worker_retention', 'worker_retention_dlq']) AS queue;
SELECT api.grant_queue('worker_retention', 'libredi_worker');

-- A message on legal hold keeps itself and its files, whatever the policy says. Setting or lifting
-- a hold is written in the audit log, by whoever does it.
ALTER TABLE api.messages ADD COLUMN legal_hold boolean NOT NULL DEFAULT false;
CREATE FUNCTION api.audit_legal_hold() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id)
  VALUES (NEW.environment_id, 'user', left(session_user::text, 200),
    CASE WHEN NEW.legal_hold THEN 'message.legal-hold' ELSE 'message.legal-hold-lifted' END,
    'message', NEW.id::text);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.audit_legal_hold() FROM PUBLIC;
-- Only an UPDATE that names legal_hold fires it: the moves of a message do not.
CREATE TRIGGER audit_legal_hold AFTER UPDATE OF legal_hold ON api.messages
  FOR EACH ROW WHEN (OLD.legal_hold IS DISTINCT FROM NEW.legal_hold)
  EXECUTE FUNCTION api.audit_legal_hold();

-- What refers to an archived file, by its SHA-256. Without these, removing a row of
-- api.archive_objects reads each of these tables whole to check that nothing refers to it. Built in
-- the migration's transaction, which locks the tables against writes for as long as it takes:
-- moments, on the tables of a pilot.
CREATE INDEX messages_file ON api.messages (file_sha256) WHERE file_sha256 IS NOT NULL;
CREATE INDEX message_files_sha256 ON api.message_files (sha256);
CREATE INDEX output_files_sha256 ON api.output_files (sha256);
CREATE INDEX documents_canonical ON api.documents (canonical_sha256)
  WHERE canonical_sha256 IS NOT NULL;
CREATE INDEX documents_edifact ON api.documents (edifact_sha256) WHERE edifact_sha256 IS NOT NULL;

-- The files that retention took out of api.archive_objects, still in the archive. The worker
-- removes them once `planned_at` is an hour old, holding their rows while it does.
CREATE TABLE worker.archive_removals (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  environment text NOT NULL CHECK (length(environment) BETWEEN 1 AND 64),
  planned_at timestamptz NOT NULL
);
CREATE INDEX archive_removals_due ON worker.archive_removals (environment, sha256);
-- The worker only removes rows, or puts one off: they are written by api.worker_retention_apply.
-- (The default privileges of the schema, 0001, would let it write them too.)
REVOKE ALL ON worker.archive_removals FROM libredi_worker;
GRANT SELECT, DELETE ON worker.archive_removals TO libredi_worker;
-- A file it could not remove, it tries again an hour later.
GRANT UPDATE (planned_at) ON worker.archive_removals TO libredi_worker;

-- A service that stores bytes the archive has (it skips the write) and records them while their
-- removal is planned must not end with a row and no file. Its row cancels the removal, in its own
-- transaction; and while the worker holds the removal (it is removing the file now), the row is
-- refused at once rather than waited for: the service's retry, a job or a call of the intake,
-- stores the bytes again. The services that hold the bytes also store them again after recording
-- them (the worker's jobs, the intake), for a removal that ended between their write and their row.
CREATE FUNCTION api.cancel_archive_removal() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM worker.archive_removals r WHERE r.sha256 = encode(NEW.sha256, 'hex')
    FOR UPDATE NOWAIT;
  DELETE FROM worker.archive_removals r WHERE r.sha256 = encode(NEW.sha256, 'hex');
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.cancel_archive_removal() FROM PUBLIC;
CREATE TRIGGER cancel_archive_removal AFTER INSERT ON api.archive_objects
  FOR EACH ROW EXECUTE FUNCTION api.cancel_archive_removal();

-- What retention may remove, by state, and how much longer than the retention it waits: a message
-- still in progress (received, parsed, validated, mapped) never goes, since it needs a person or
-- the worker; a failed one that nobody handled, or a delivered one whose acknowledgement may still
-- come, waits 30 days more; an acknowledged one or a duplicate goes at its retention.
CREATE FUNCTION api.retention_grace(p_state text) RETURNS interval
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE p_state
    WHEN 'acknowledged' THEN interval '0'
    WHEN 'duplicate' THEN interval '0'
    WHEN 'failed' THEN interval '30 days'
    WHEN 'delivered' THEN interval '30 days'
  END
$$;
REVOKE ALL ON FUNCTION api.retention_grace(text) FROM PUBLIC;

-- The messages of an environment past their retention at `p_now`, oldest first, at most `p_limit`;
-- with `p_held`, those on legal hold instead (which stay). The retention of a message is that of
-- its message types, from its flow and from the documents it holds (`p_types`, with `p_retentions`
-- as ISO 8601 durations), the longest when it has several. A type the policy does not name takes
-- `p_default`, and so does a message of no type; with no default, such a message is kept. Counted
-- on the calendar in UTC from when the message was received, as @libredi/archive counts, plus the
-- grace of its state (api.retention_grace).
CREATE FUNCTION api.retention_expired(
  p_environment text, p_default text, p_types text[], p_retentions text[], p_now timestamptz,
  p_held boolean, p_limit integer
)
RETURNS TABLE (id uuid, received_at timestamptz)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  WITH policy AS (
    SELECT r.type, r.retention::interval AS retention
    FROM unnest(p_types, p_retentions) AS r(type, retention)
  ),
  -- The shortest retention bounds the messages read, on the index of their environment and
  -- reception, with days to spare: a month counted from the 31st ends on the 28th.
  shortest AS (
    SELECT min(x.retention) AS retention
    FROM (SELECT p.retention FROM policy p UNION ALL SELECT p_default::interval) AS x(retention)
  )
  SELECT m.id, m.received_at
  FROM api.environments e
  JOIN api.messages m ON m.environment_id = e.id
  CROSS JOIN shortest
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN count(*) = 0 THEN p_default::interval
      WHEN bool_or(coalesce(p.retention, p_default::interval) IS NULL) THEN NULL
      ELSE max(coalesce(p.retention, p_default::interval))
    END AS retention
    FROM (
      SELECT f.message_type AS type FROM api.flows f WHERE f.id = m.flow_id
      UNION
      SELECT d.message_type FROM api.documents d
      WHERE d.message_id = m.id AND d.message_type IS NOT NULL
    ) AS t
    LEFT JOIN policy p ON p.type = t.type
  ) AS kept
  WHERE e.key = p_environment
    AND m.received_at
      <= ((p_now AT TIME ZONE 'UTC') - shortest.retention + interval '4 days') AT TIME ZONE 'UTC'
    AND m.legal_hold = p_held
    AND api.retention_grace(m.state) IS NOT NULL
    AND (m.received_at AT TIME ZONE 'UTC') + kept.retention + api.retention_grace(m.state)
      <= (p_now AT TIME ZONE 'UTC')
    -- An original that a resend repeats waits for it while the resend stays (on hold, in progress,
    -- or within the same retention), and must not fill every batch meanwhile.
    AND NOT EXISTS (
      SELECT 1 FROM api.messages d
      WHERE d.duplicate_of = m.id
        AND (d.legal_hold OR api.retention_grace(d.state) IS NULL
          OR (d.received_at AT TIME ZONE 'UTC') + kept.retention + api.retention_grace(d.state)
            > (p_now AT TIME ZONE 'UTC')))
    AND NOT EXISTS (
      SELECT 1 FROM api.interchanges o
      JOIN api.interchanges d ON d.duplicate_of = o.id
      JOIN api.messages dm ON dm.id = d.message_id
      WHERE o.message_id = m.id AND dm.id <> m.id
        AND (dm.legal_hold OR api.retention_grace(dm.state) IS NULL
          OR (dm.received_at AT TIME ZONE 'UTC') + kept.retention + api.retention_grace(dm.state)
            > (p_now AT TIME ZONE 'UTC')))
  ORDER BY m.received_at, m.id
  LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION api.retention_expired(text, text, text[], text[], timestamptz, boolean,
  integer) FROM PUBLIC;

-- What a dry run reports now: the messages past their retention (counted up to `p_limit`), the
-- oldest of them, and those on legal hold that would be past it.
CREATE FUNCTION api.worker_retention_report(
  p_environment text, p_default text, p_types text[], p_retentions text[], p_limit integer
)
RETURNS TABLE (expired bigint, on_hold bigint, oldest timestamptz)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    (SELECT count(*) FROM api.retention_expired(p_environment, p_default, p_types, p_retentions,
      now(), false, p_limit)),
    (SELECT count(*) FROM api.retention_expired(p_environment, p_default, p_types, p_retentions,
      now(), true, p_limit)),
    (SELECT min(x.received_at) FROM api.retention_expired(p_environment, p_default, p_types,
      p_retentions, now(), false, 1) AS x)
$$;
REVOKE ALL ON FUNCTION api.worker_retention_report(text, text, text[], text[], integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_retention_report(text, text, text[], text[], integer)
  TO libredi_worker;

-- Removes at most `p_limit` (up to 1,000) messages of an environment past their retention now,
-- oldest first, with what hangs on them, and the rows of api.archive_objects that nothing refers
-- to any more, whose files go to worker.archive_removals. One entry in the audit log says what
-- went. An original stays while a duplicate of it stays (the message, or one of its interchanges,
-- that a resend recorded): it goes with the last of them. Returns what was removed, and how many
-- of the messages past their retention stayed. The clock is the database's, and a retention is a
-- day at least, a year in a production environment: what the caller passes cannot reach a
-- younger message.
CREATE FUNCTION api.worker_retention_apply(
  p_environment text, p_default text, p_types text[], p_retentions text[], p_limit integer
)
RETURNS TABLE (messages integer, files integer, kept integer)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  environment_id smallint;
  production boolean;
  shortest_allowed interval;
  ids uuid[];
  waiting uuid[];
  expired_count integer;
  shas bytea[];
  removed_messages integer;
  removed_files integer;
  received_from timestamptz;
  received_to timestamptz;
BEGIN
  SELECT e.id, e.is_production INTO environment_id, production
  FROM api.environments e WHERE e.key = p_environment;
  -- Compared on the calendar, from now: an interval of 360 days equals a year for <, not here.
  shortest_allowed := CASE WHEN production THEN interval '1 year' ELSE interval '1 day' END;
  IF now() + p_default::interval < now() + shortest_allowed
    OR cardinality(p_types) IS DISTINCT FROM cardinality(p_retentions)
    OR EXISTS (
      SELECT 1 FROM unnest(p_retentions) AS r(retention)
      WHERE r.retention IS NULL OR now() + r.retention::interval < now() + shortest_allowed)
  THEN
    RAISE EXCEPTION
      'a retention is a day at least (P1D), a year in production (P1Y), and each message type has one'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  ids := ARRAY(
    SELECT x.id FROM api.retention_expired(p_environment, p_default, p_types, p_retentions, now(),
      false, least(greatest(p_limit, 0), 1000)) AS x
  );
  -- Locked, and read again under the lock: a hold set, or a move to a state that stays, since the
  -- read above keeps its message (its reception and so its retention do not change).
  ids := ARRAY(
    SELECT m.id FROM api.messages m
    WHERE m.id = ANY (ids) AND NOT m.legal_hold AND api.retention_grace(m.state) IS NOT NULL
    ORDER BY m.id FOR UPDATE
  );
  expired_count := cardinality(ids);
  LOOP
    waiting := ARRAY(
      SELECT i FROM unnest(ids) AS i
      WHERE EXISTS (
          SELECT 1 FROM api.messages d WHERE d.duplicate_of = i AND NOT (d.id = ANY (ids)))
        OR EXISTS (
          SELECT 1 FROM api.interchanges o JOIN api.interchanges d ON d.duplicate_of = o.id
          WHERE o.message_id = i AND NOT (d.message_id = ANY (ids)))
    );
    EXIT WHEN cardinality(waiting) = 0;
    ids := ARRAY(SELECT i FROM unnest(ids) AS i WHERE NOT (i = ANY (waiting)));
  END LOOP;
  IF cardinality(ids) = 0 THEN
    RETURN QUERY SELECT 0, 0, expired_count;
    RETURN;
  END IF;

  SELECT min(m.received_at), max(m.received_at) INTO received_from, received_to
  FROM api.messages m WHERE m.id = ANY (ids);
  shas := ARRAY(
    SELECT m.file_sha256 FROM api.messages m WHERE m.id = ANY (ids) AND m.file_sha256 IS NOT NULL
    UNION
    SELECT f.sha256 FROM api.message_files f WHERE f.message_id = ANY (ids)
    UNION
    SELECT f.sha256 FROM api.output_files f JOIN api.outputs o ON o.id = f.output_id
    WHERE o.message_id = ANY (ids)
    UNION
    SELECT d.canonical_sha256 FROM api.documents d
    WHERE d.message_id = ANY (ids) AND d.canonical_sha256 IS NOT NULL
    UNION
    SELECT d.edifact_sha256 FROM api.documents d
    WHERE d.message_id = ANY (ids) AND d.edifact_sha256 IS NOT NULL
  );
  DELETE FROM api.messages m WHERE m.id = ANY (ids) AND NOT m.legal_hold;
  GET DIAGNOSTICS removed_messages = ROW_COUNT;

  WITH gone AS (
    DELETE FROM api.archive_objects o
    WHERE o.sha256 = ANY (shas)
      AND NOT EXISTS (SELECT 1 FROM api.messages m WHERE m.file_sha256 = o.sha256)
      AND NOT EXISTS (SELECT 1 FROM api.message_files f WHERE f.sha256 = o.sha256)
      AND NOT EXISTS (SELECT 1 FROM api.output_files f WHERE f.sha256 = o.sha256)
      AND NOT EXISTS (SELECT 1 FROM api.documents d WHERE d.canonical_sha256 = o.sha256)
      AND NOT EXISTS (SELECT 1 FROM api.documents d WHERE d.edifact_sha256 = o.sha256)
    RETURNING o.sha256
  )
  INSERT INTO worker.archive_removals AS r (sha256, environment, planned_at)
  SELECT encode(g.sha256, 'hex'), p_environment, now() FROM gone g
  ON CONFLICT (sha256) DO UPDATE SET environment = EXCLUDED.environment,
    planned_at = EXCLUDED.planned_at;
  GET DIAGNOSTICS removed_files = ROW_COUNT;

  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id,
    details)
  VALUES (environment_id, 'service', 'worker', 'retention.apply', 'environment', p_environment,
    jsonb_build_object('messages', removed_messages, 'files', removed_files,
      'receivedFrom', received_from, 'receivedTo', received_to,
      'policy', jsonb_build_object('default', p_default, 'types', to_jsonb(p_types),
        'retentions', to_jsonb(p_retentions))));
  RETURN QUERY SELECT removed_messages, removed_files, expired_count - removed_messages;
END
$$;
REVOKE ALL ON FUNCTION api.worker_retention_apply(text, text, text[], text[], integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_retention_apply(text, text, text[], text[], integer)
  TO libredi_worker;

-- The files of an environment whose removal from the archive is due (planned more than an hour
-- ago), at most `p_limit` (up to 1,000) after `p_after`, by address, their rows locked until the
-- worker's transaction ends: it removes the files, then the rows, and commits. A row that a
-- service holds (its new row of the same bytes is cancelling the removal) is skipped. `keep` says
-- that something refers to a file again: it is no longer to remove, it leaves the list, and the
-- archive keeps it.
CREATE FUNCTION api.worker_archive_removals_due(
  p_environment text, p_after text, p_limit integer
)
RETURNS TABLE (file text, keep boolean)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY
    WITH batch AS (
      SELECT r.sha256,
        EXISTS (SELECT 1 FROM api.archive_objects o WHERE o.sha256 = decode(r.sha256, 'hex'))
          AS referenced
      FROM worker.archive_removals r
      WHERE r.environment = p_environment AND r.planned_at < now() - interval '1 hour'
        AND r.sha256 > coalesce(p_after, '')
      ORDER BY r.sha256
      LIMIT least(greatest(p_limit, 0), 1000)
      FOR UPDATE SKIP LOCKED
    ),
    referenced AS (
      DELETE FROM worker.archive_removals r USING batch b
      WHERE r.sha256 = b.sha256 AND b.referenced
    )
    SELECT b.sha256, b.referenced FROM batch b ORDER BY b.sha256;
END
$$;
REVOKE ALL ON FUNCTION api.worker_archive_removals_due(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_removals_due(text, text, integer) TO libredi_worker;

-- One sweep per environment every hour, the first as soon as a worker runs, on the queue of
-- retention: the alert sweeps never wait behind it. Test and production never share a job.
INSERT INTO worker.schedules (name, queue, job, every, next_run_at)
SELECT 'retention-' || environment, 'worker_retention',
  jsonb_build_object('type', 'retention.sweep', 'version', 1, 'environment', environment),
  interval '1 hour', now()
FROM unnest(ARRAY['test', 'production']) AS environment;

-- The alerts of #420 waited for an acknowledgement of every delivered message (#499): an inbound
-- one never gets one, since its file goes to the ERP, and alerted every day. Only an outbound
-- message waits for its partner's CONTRL, as before 0016. The same function otherwise.
CREATE OR REPLACE FUNCTION api.worker_alert_messages(
  p_environment text, p_received_after timestamptz, p_failed boolean,
  p_stuck_since timestamptz, p_unacknowledged_since timestamptz
)
RETURNS TABLE (
  id uuid, state text, since timestamptz, partner text, reference text, error jsonb
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, m.state, entered.since, p.name,
    (SELECT i.control_reference FROM api.interchanges i WHERE i.message_id = m.id
      ORDER BY i.position LIMIT 1),
    m.error
  FROM api.messages m
  JOIN api.environments e ON e.id = m.environment_id
  CROSS JOIN LATERAL (
    SELECT coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id),
      m.received_at) AS since
  ) entered
  LEFT JOIN api.partners p ON p.id = m.partner_id
  WHERE e.key = p_environment
    AND m.received_at >= p_received_after
    AND m.state IN ('received', 'parsed', 'validated', 'mapped', 'delivered', 'failed')
    AND ((m.state = 'failed' AND p_failed)
      OR (m.state IN ('received', 'parsed', 'validated', 'mapped')
        AND entered.since <= p_stuck_since)
      OR (m.state = 'delivered' AND m.direction = 'outbound'
        AND entered.since <= p_unacknowledged_since))
  ORDER BY m.id
$$;
