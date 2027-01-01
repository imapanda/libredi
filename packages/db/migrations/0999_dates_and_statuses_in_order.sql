-- Two rules that only the code of the api held, now held by the database too (#804): its role may
-- update these columns, and a mistake there would have gone unseen.
--
-- - The revocation of a token is not undone, nor put off: once set, its date only moves earlier (two
--   revocations at the same moment keep the first).
-- - The status of a mapping version goes one way: draft, promoted, retired. The date of a promotion is
--   set once, with it. Its document is frozen from then on (0002, 0033).

SET LOCAL ROLE libredi_owner;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION api.keep_revocation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.revoked_at IS NULL OR NEW.revoked_at > OLD.revoked_at THEN
    RAISE EXCEPTION 'token % is revoked since %: a revocation is not undone, nor put off', OLD.id,
      OLD.revoked_at
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION api.keep_revocation() FROM PUBLIC;
CREATE TRIGGER keep_revocation BEFORE UPDATE OF revoked_at ON api.tokens
  FOR EACH ROW WHEN (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
  EXECUTE FUNCTION api.keep_revocation();

CREATE FUNCTION api.mapping_version_status_order() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.status, NEW.status) NOT IN (('draft', 'promoted'), ('promoted', 'retired'))
    AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'mapping version % is %: it cannot become %, create a new version', OLD.id,
      OLD.status, NEW.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status <> 'draft' AND NEW.promoted_at IS DISTINCT FROM OLD.promoted_at THEN
    RAISE EXCEPTION 'mapping version % was promoted on %: that date does not change', OLD.id,
      OLD.promoted_at
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION api.mapping_version_status_order() FROM PUBLIC;
CREATE TRIGGER status_order BEFORE UPDATE OF status, promoted_at ON api.mapping_versions
  FOR EACH ROW EXECUTE FUNCTION api.mapping_version_status_order();
