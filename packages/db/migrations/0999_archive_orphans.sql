-- Files of the archive that nothing ever referred to (#826): what the connectors stored and the
-- intake then refused, what a job stored before its transaction rolled back, the texts of alerts.
-- Retention removes a file once its row leaves api.archive_objects (0021): one that never had a row
-- stayed for good. The worker now goes through the archive, a part at each sweep of retention, and
-- asks here about the files it finds there.
--
-- A database that was restored has forgotten the files received since its backup: they look the same,
-- and are the only trace of what was lost. So the database notes each sweep, and the time between two
-- that are not an hour apart is a time it cannot answer for: no file stored then is ever removed here.

SET LOCAL ROLE libredi_owner;

-- When the last sweep looked at the archive: one row, none before the first.
CREATE TABLE worker.archive_watch (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  last_sweep timestamptz NOT NULL
);
-- The times this database cannot answer for: it was not there, or was restored from before.
CREATE TABLE worker.archive_blind_times (
  from_time timestamptz NOT NULL,
  to_time timestamptz NOT NULL,
  noted_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_time < to_time)
);
-- Written by the function below only (the default privileges of the schema, 0001, are wider).
REVOKE ALL ON worker.archive_watch, worker.archive_blind_times FROM libredi_worker;

-- Notes a sweep, and gives the time of the database; null when another sweep is noting one (that of the
-- other environment): what it notes is not to be seen yet, and it looks at the same files. The first
-- one answers for nothing before it. One that comes more than 90 minutes after the last (they are an
-- hour apart) answers for nothing since: the worker was stopped, or the database comes from a backup.
-- An hour more on each side, for the clocks and for what was stored before the last sweep and recorded
-- after it.
CREATE FUNCTION api.worker_archive_watch() RETURNS timestamptz
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  last timestamptz;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('libredi.archive.watch')) THEN
    RETURN NULL;
  END IF;
  SELECT w.last_sweep INTO last FROM worker.archive_watch w;
  IF last IS NULL THEN
    INSERT INTO worker.archive_blind_times (from_time, to_time)
    VALUES ('-infinity', now() + interval '1 hour');
  ELSIF last < now() - interval '90 minutes' THEN
    INSERT INTO worker.archive_blind_times (from_time, to_time)
    VALUES (last - interval '1 hour', now() + interval '1 hour');
  END IF;
  INSERT INTO worker.archive_watch AS w (last_sweep) VALUES (now())
  ON CONFLICT (only_row) DO UPDATE SET last_sweep = greatest(w.last_sweep, EXCLUDED.last_sweep);
  RETURN now();
END
$$;
REVOKE ALL ON FUNCTION api.worker_archive_watch() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_watch() TO libredi_worker;

-- Those of `p_files` (addresses, at most 1,000) that nothing knows: stored over 30 days ago, at a
-- time this database answers for, with no row that refers to them and no removal planned. With
-- `p_apply`, plans their removal: from there they go as the files that retention lets go (0021), at
-- least an hour later, unless a row comes meanwhile, which cancels the removal. `p_stored` is when the
-- archive stored each, which it alone knows.
CREATE FUNCTION api.worker_archive_orphans(
  p_environment text, p_files text[], p_stored timestamptz[], p_apply boolean
)
RETURNS TABLE (file text)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF cardinality(p_files) > 1000 OR cardinality(p_files) <> cardinality(p_stored) THEN
    RAISE EXCEPTION 'at most 1000 files at a time, each with its time'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    WITH orphan AS (
      SELECT f.sha256 FROM unnest(p_files, p_stored) AS f (sha256, stored)
      WHERE f.stored < now() - interval '30 days'
        AND NOT EXISTS (
          SELECT 1 FROM worker.archive_blind_times b
          WHERE f.stored >= b.from_time AND f.stored < b.to_time)
        AND NOT EXISTS (SELECT 1 FROM api.archive_objects o WHERE o.sha256 = decode(f.sha256, 'hex'))
        AND NOT EXISTS (SELECT 1 FROM worker.archive_removals r WHERE r.sha256 = f.sha256)
    ),
    planned AS (
      INSERT INTO worker.archive_removals (sha256, environment, planned_at)
      SELECT o.sha256, p_environment, now() FROM orphan o WHERE p_apply
      ON CONFLICT (sha256) DO NOTHING
    )
    SELECT o.sha256 FROM orphan o;
END
$$;
REVOKE ALL ON FUNCTION api.worker_archive_orphans(text, text[], timestamptz[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_orphans(text, text[], timestamptz[], boolean)
  TO libredi_worker;
