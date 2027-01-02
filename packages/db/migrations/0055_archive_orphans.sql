-- Files of the archive that nothing ever referred to (#826): what the connectors stored and the
-- intake then refused, what a job stored before its transaction rolled back, the texts of alerts.
-- Retention removes a file once its row leaves api.archive_objects (0021): one that never had a row
-- stayed for good. The worker now goes through the archive, a part at each sweep of retention, and
-- asks here about the files it finds there.
--
-- A database that was restored has forgotten the files received since its backup: they look the same,
-- and are the only trace of what was lost. So the database notes each sweep, and the time between two
-- that do not follow each other is a time it cannot answer for: no file stored then is removed here.

SET LOCAL ROLE libredi_owner;

-- When the last sweep looked at the archive, and the part that the next one looks at: one row, without
-- a time before the first. `place` is where the database then was: another server, another timeline (a
-- recovery to a point in time) or another table (a dump restored) is another place. `installation` is
-- left in the archive too, where the worker sees that another database uses it: it then removes none.
-- It is drawn here, once: one drawn in a transaction that is undone would stay in the archive.
CREATE TABLE worker.archive_watch (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  installation uuid NOT NULL DEFAULT gen_random_uuid(),
  last_sweep timestamptz,
  place text,
  next_part integer NOT NULL DEFAULT 0,
  -- The last address looked at, when the time of a sweep was up before the end of that part.
  resume_after text,
  CHECK ((last_sweep IS NULL) = (place IS NULL))
);
INSERT INTO worker.archive_watch DEFAULT VALUES;
-- The times this database cannot answer for: it was not there, or was restored from before.
CREATE TABLE worker.archive_blind_times (
  from_time timestamptz NOT NULL,
  to_time timestamptz NOT NULL,
  noted_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_time < to_time)
);
-- Written by the functions below only (the default privileges of the schema, 0001, are wider).
REVOKE ALL ON worker.archive_watch, worker.archive_blind_times FROM libredi_worker;

-- The id of this database, for the archive.
CREATE FUNCTION api.worker_installation() RETURNS uuid
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.installation FROM worker.archive_watch w
$$;
REVOKE ALL ON FUNCTION api.worker_installation() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_installation() TO libredi_worker;

-- Notes a sweep: gives the time of the database, and which of `p_parts` parts of the archive to look
-- at (from 1, each in turn). No row when another sweep is noting one, that of the other environment:
-- what it notes is not to be seen yet. The first sweep answers for nothing before it. One that comes
-- over 90 minutes after the last (they are an hour apart), or in another place, answers for nothing
-- since: the worker was stopped, or the database comes from a backup. An hour more on each side, for
-- the clocks and for what was stored before the last sweep and recorded after it.
CREATE FUNCTION api.worker_archive_watch(p_parts integer)
RETURNS TABLE (at_time timestamptz, part integer, resume_after text)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  last worker.archive_watch;
  here text := format('%s/%s/%s', (SELECT c.system_identifier FROM pg_control_system() c),
    left(pg_walfile_name(pg_current_wal_lsn()), 8), 'worker.archive_watch'::regclass::oid);
  this_part integer;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('libredi.archive.watch')) THEN
    RETURN;
  END IF;
  SELECT * INTO last FROM worker.archive_watch;
  IF last.last_sweep IS NULL THEN
    INSERT INTO worker.archive_blind_times (from_time, to_time)
    VALUES ('-infinity', now() + interval '1 hour');
  ELSIF last.last_sweep < now() - interval '90 minutes' OR last.place <> here THEN
    INSERT INTO worker.archive_blind_times (from_time, to_time)
    VALUES (least(last.last_sweep, now()) - interval '1 hour', now() + interval '1 hour');
  END IF;
  this_part := last.next_part % p_parts;
  UPDATE worker.archive_watch AS w
  SET last_sweep = now(), place = here, next_part = this_part + 1, resume_after = NULL;
  RETURN QUERY SELECT now(), this_part + 1, last.resume_after;
END
$$;
REVOKE ALL ON FUNCTION api.worker_archive_watch(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_watch(integer) TO libredi_worker;

-- A sweep whose time was up in part `p_part`, after `p_after`: the next one goes on from there.
CREATE FUNCTION api.worker_archive_watch_stopped(p_part integer, p_after text) RETURNS void
LANGUAGE sql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE worker.archive_watch SET next_part = p_part - 1, resume_after = p_after
  WHERE p_part >= 1 AND p_after ~ '^[0-9a-f]{64}$'
$$;
REVOKE ALL ON FUNCTION api.worker_archive_watch_stopped(integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_watch_stopped(integer, text) TO libredi_worker;

-- The files that a delivery still to be made, or given up (its dead letter can be sent again), names:
-- the text of an alert has no row. Read whole, once for a batch of files.
CREATE FUNCTION api.files_to_deliver() RETURNS SETOF text
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT n.sha256 FROM (
    SELECT q.message -> 'payload' ->> 'archiveSha256' FROM pgmq.q_connectors_deliver q
    UNION ALL
    SELECT d.message -> 'message' -> 'payload' ->> 'archiveSha256'
    FROM pgmq.q_connectors_deliver_dlq d
  ) AS n (sha256)
  WHERE n.sha256 IS NOT NULL
$$;
REVOKE ALL ON FUNCTION api.files_to_deliver() FROM PUBLIC;

-- Those of `p_files` (addresses, at most 1,000) that nothing knows: stored over 30 days ago, at a
-- time this database answers for, with no row, no delivery and no planned removal. With `p_apply`,
-- plans their removal: from there they go as the files that retention lets go (0021), at least an hour
-- later, and not if something refers to them by then. `p_stored` is when the archive stored each, which
-- it alone knows. An entry of the audit log says how many.
CREATE FUNCTION api.worker_archive_orphans(
  p_environment text, p_files text[], p_stored timestamptz[], p_apply boolean
)
RETURNS TABLE (file text)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  env_id smallint;
  found text[];
BEGIN
  IF cardinality(p_files) > 1000 OR cardinality(p_files) <> cardinality(p_stored) THEN
    RAISE EXCEPTION 'at most 1000 files at a time, each with its time'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT e.id INTO STRICT env_id FROM api.environments e WHERE e.key = p_environment;
  found := ARRAY(
    SELECT f.sha256 FROM unnest(p_files, p_stored) AS f (sha256, stored)
    WHERE f.stored < now() - interval '30 days'
      AND NOT EXISTS (
        SELECT 1 FROM worker.archive_blind_times b
        WHERE f.stored >= b.from_time AND f.stored < b.to_time)
      AND NOT EXISTS (SELECT 1 FROM api.archive_objects o WHERE o.sha256 = decode(f.sha256, 'hex'))
      AND NOT EXISTS (SELECT 1 FROM worker.archive_removals r WHERE r.sha256 = f.sha256));
  IF cardinality(found) > 0 THEN
    found := ARRAY(SELECT unnest(found) EXCEPT SELECT api.files_to_deliver());
  END IF;
  IF p_apply AND cardinality(found) > 0 THEN
    INSERT INTO worker.archive_removals (sha256, environment, planned_at)
    SELECT unnest(found), p_environment, now()
    ON CONFLICT (sha256) DO NOTHING;
    INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id,
      details)
    VALUES (env_id, 'service', 'worker', 'retention.orphans', 'environment', p_environment,
      jsonb_build_object('files', cardinality(found)));
  END IF;
  RETURN QUERY SELECT unnest(found);
END
$$;
REVOKE ALL ON FUNCTION api.worker_archive_orphans(text, text[], timestamptz[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_orphans(text, text[], timestamptz[], boolean)
  TO libredi_worker;

-- As in 0021, where a file is kept when a row refers to it again; now when a delivery does too: the
-- text of an alert may be that of another, sent again since its removal was planned. It also says when
-- that was: a file that the archive stored again since is not for this plan to remove (a database that
-- was restored has the plan, and not the message that came after it).
-- lint: allow contract-step: made again below with one column more, which the previous worker ignores
DROP FUNCTION api.worker_archive_removals_due(text, text, integer);
CREATE FUNCTION api.worker_archive_removals_due(
  p_environment text, p_after text, p_limit integer
)
RETURNS TABLE (file text, keep boolean, planned_at timestamptz)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY
    WITH batch AS (
      SELECT r.sha256, r.planned_at,
        EXISTS (SELECT 1 FROM api.archive_objects o WHERE o.sha256 = decode(r.sha256, 'hex'))
          OR r.sha256 IN (SELECT api.files_to_deliver()) AS referenced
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
    SELECT b.sha256, b.referenced, b.planned_at FROM batch b ORDER BY b.sha256;
END
$$;
REVOKE ALL ON FUNCTION api.worker_archive_removals_due(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_removals_due(text, text, integer) TO libredi_worker;
