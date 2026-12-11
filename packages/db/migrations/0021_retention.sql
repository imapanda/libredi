-- Retention (#456): the policy of contracts/retention, run by the worker for each environment every
-- hour (`retention.sweep`). A message past its retention, and not on legal hold, goes with what
-- hangs on it (its transitions, interchanges, documents and outputs); an archived file goes once no
-- message refers to it any more, from the database at once and from the archive at least an hour
-- later. The audit log stays, and says what each run removed. Until LIBREDI_RETENTION_APPLY=on, the
-- worker only reports what is past its retention (a dry run).

SET LOCAL ROLE libredi_owner;

-- A message on legal hold keeps itself and its files, whatever the policy says.
ALTER TABLE api.messages ADD COLUMN legal_hold boolean NOT NULL DEFAULT false;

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
-- removes them once `planned_at` is an hour old, and only if nothing refers to them again: a
-- service that stored the same bytes meanwhile wrote its row within that hour.
CREATE TABLE worker.archive_removals (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  environment text NOT NULL CHECK (length(environment) BETWEEN 1 AND 64),
  planned_at timestamptz NOT NULL
);
CREATE INDEX archive_removals_due ON worker.archive_removals (environment, sha256);
-- The worker only removes rows: they are written by api.worker_retention_apply. (The default
-- privileges of the schema, 0001, would let it write them too.)
REVOKE ALL ON worker.archive_removals FROM libredi_worker;
GRANT SELECT, DELETE ON worker.archive_removals TO libredi_worker;

-- The messages of an environment past their retention at `p_now`, oldest first, at most `p_limit`;
-- with `p_held`, those on legal hold instead (which stay). The retention of a message is that of
-- its message types, from its flow and from the documents it holds (`p_types`, with `p_retentions`
-- as ISO 8601 durations), the longest when it has several. A type the policy does not name takes
-- `p_default`, and so does a message of no type; with no default, such a message is kept. Counted
-- on the calendar in UTC from when the message was received, as @libredi/archive counts.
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
    AND (m.received_at AT TIME ZONE 'UTC') + kept.retention <= (p_now AT TIME ZONE 'UTC')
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

-- Removes at most `p_limit` (up to 10,000) messages of an environment past their retention now,
-- oldest first, with what hangs on them, and the rows of api.archive_objects that nothing refers
-- to any more, whose files go to worker.archive_removals. One entry in the audit log says what
-- went. An original stays while a duplicate of it stays (the message, or one of its interchanges,
-- that a resend recorded): it goes with the last of them. Returns what was removed, and how many
-- of the messages past their retention stayed for a duplicate. The clock is the database's, and a
-- retention is a day at least (the shortest of contracts/retention): what the caller passes
-- cannot reach a message younger than that.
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
  ids uuid[];
  waiting uuid[];
  expired_count integer;
  shas bytea[];
  removed_messages integer;
  removed_files integer;
  received_from timestamptz;
  received_to timestamptz;
BEGIN
  IF p_default::interval < interval '1 day'
    OR cardinality(p_types) IS DISTINCT FROM cardinality(p_retentions)
    OR EXISTS (
      SELECT 1 FROM unnest(p_retentions) AS r(retention)
      WHERE r.retention IS NULL OR r.retention::interval < interval '1 day')
  THEN
    RAISE EXCEPTION 'a retention is a day at least (P1D), and each message type has one'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT e.id INTO environment_id FROM api.environments e WHERE e.key = p_environment;
  ids := ARRAY(
    SELECT x.id FROM api.retention_expired(p_environment, p_default, p_types, p_retentions, now(),
      false, least(greatest(p_limit, 0), 10000)) AS x
  );
  -- Locked, and their hold read again: a hold set since the read above keeps its message.
  ids := ARRAY(
    SELECT m.id FROM api.messages m WHERE m.id = ANY (ids) AND NOT m.legal_hold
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
-- ago), at most `p_limit` (up to 1,000) after `p_after`, by address. `keep` says that something
-- refers to a file again (the same bytes stored meanwhile): it is no longer to remove, it leaves
-- the list, and the archive keeps it. The worker asks in small batches and removes each batch at
-- once, so that the check stays a moment away from the removal.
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

-- One sweep per environment every hour, the first as soon as a worker runs: test and production
-- never share a job.
INSERT INTO worker.schedules (name, queue, job, every, next_run_at)
SELECT 'retention-' || environment, 'worker_schedules',
  jsonb_build_object('type', 'retention.sweep', 'version', 1, 'environment', environment),
  interval '1 hour', now()
FROM unnest(ARRAY['test', 'production']) AS environment;
