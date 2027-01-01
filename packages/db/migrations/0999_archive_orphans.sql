-- Files of the archive that nothing ever referred to (#826): what the connectors stored and the
-- intake then refused, what a job stored before its transaction rolled back, the texts of alerts.
-- Retention removes a file once its row leaves api.archive_objects (0021): one that never had a row
-- stayed for good. The worker now goes through the archive, a part at each sweep of retention, and
-- asks here about the files that have been there for over 30 days.

SET LOCAL ROLE libredi_owner;

-- Those of `p_files` (addresses, at most 1,000) that nothing knows: no row refers to them, and no
-- removal of them is planned. With `p_apply`, plans their removal: from there they go as the files
-- that retention lets go (0021), at least an hour later, unless a row comes meanwhile, which cancels
-- the removal. It trusts the worker for their age, which the archive alone knows.
CREATE FUNCTION api.worker_archive_orphans(p_environment text, p_files text[], p_apply boolean)
RETURNS TABLE (file text)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF cardinality(p_files) > 1000 THEN
    RAISE EXCEPTION 'at most 1000 files at a time' USING ERRCODE = 'program_limit_exceeded';
  END IF;
  RETURN QUERY
    WITH orphan AS (
      SELECT f.sha256 FROM unnest(p_files) AS f (sha256)
      WHERE NOT EXISTS (SELECT 1 FROM api.archive_objects o WHERE o.sha256 = decode(f.sha256, 'hex'))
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
REVOKE ALL ON FUNCTION api.worker_archive_orphans(text, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_archive_orphans(text, text[], boolean) TO libredi_worker;
