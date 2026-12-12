-- Retention, after the production review of 0021 (#456): the floor of an environment's retention is
-- the database owner's, not the worker's; a legal hold set through the api names its person; a
-- policy without a default says so.

SET LOCAL ROLE libredi_owner;

-- The shortest retention an environment accepts, which only the database owner sets: the worker
-- passes its policy to api.worker_retention_apply, and a worker that is no longer itself must not
-- reach younger messages than this. Without a row: 6 years where the environment is_production (the
-- default of contracts/retention for documents it does not name), a day elsewhere. Neither the api
-- nor the worker may read or write it: the schema api gives no privilege by default.
CREATE TABLE api.retention_floors (
  environment_id smallint PRIMARY KEY REFERENCES api.environments,
  floor interval NOT NULL CHECK (floor >= interval '1 day'),
  set_at timestamptz NOT NULL DEFAULT now(),
  set_by text NOT NULL DEFAULT session_user
);

-- As in 0021, with the floor of api.retention_floors, and a policy without a default compared on
-- what it names only.
CREATE OR REPLACE FUNCTION api.worker_retention_apply(
  p_environment text, p_default text, p_types text[], p_retentions text[], p_limit integer
)
RETURNS TABLE (messages integer, files integer, kept integer)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  env_id smallint;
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
  SELECT e.id, e.is_production INTO env_id, production
  FROM api.environments e WHERE e.key = p_environment;
  -- The owner's floor of the environment, or its default. Compared on the calendar, from now: an
  -- interval of 360 days equals a year for <, not here.
  shortest_allowed := coalesce(
    (SELECT f.floor FROM api.retention_floors f WHERE f.environment_id = env_id),
    CASE WHEN production THEN interval '6 years' ELSE interval '1 day' END);
  -- A policy without a default keeps what it does not name: there is nothing to compare then.
  IF (p_default IS NOT NULL AND now() + p_default::interval < now() + shortest_allowed)
    OR cardinality(p_types) IS DISTINCT FROM cardinality(p_retentions)
    OR EXISTS (
      SELECT 1 FROM unnest(p_retentions) AS r(retention)
      WHERE r.retention IS NULL OR now() + r.retention::interval < now() + shortest_allowed)
  THEN
    RAISE EXCEPTION
      'a retention is at least the floor of its environment (%: api.retention_floors), and each message type has one',
      shortest_allowed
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
  VALUES (env_id, 'service', 'worker', 'retention.apply', 'environment', p_environment,
    jsonb_build_object('messages', removed_messages, 'files', removed_files,
      'receivedFrom', received_from, 'receivedTo', received_to,
      'policy', jsonb_build_object('default', p_default, 'types', to_jsonb(p_types),
        'retentions', to_jsonb(p_retentions))));
  RETURN QUERY SELECT removed_messages, removed_files, expired_count - removed_messages;
END
$$;
-- A legal hold that the api sets or lifts, for a person (`p_actor`, as the api's audit log names
-- one, of kind user, token or mcp): the audit entry of api.audit_legal_hold names that person
-- rather than the api's role. Returns null when the environment has no such message, false when it
-- was already so, true when it changed.
CREATE FUNCTION api.set_legal_hold(
  p_environment text, p_message_id uuid, p_hold boolean, p_actor_kind text, p_actor text
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_hold boolean;
BEGIN
  IF p_actor_kind IS NULL OR p_actor_kind NOT IN ('user', 'token', 'mcp')
    OR p_actor IS NULL OR length(p_actor) NOT BETWEEN 1 AND 200 OR p_hold IS NULL THEN
    RAISE EXCEPTION 'a legal hold is set or lifted by a user, a token or an MCP client, named'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT m.legal_hold INTO current_hold
  FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
  WHERE m.id = p_message_id AND e.key = p_environment
  FOR UPDATE OF m;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF current_hold = p_hold THEN
    RETURN false;
  END IF;
  PERFORM set_config('libredi.legal_hold_actor_kind', p_actor_kind, true);
  PERFORM set_config('libredi.legal_hold_actor', p_actor, true);
  UPDATE api.messages m SET legal_hold = p_hold WHERE m.id = p_message_id;
  PERFORM set_config('libredi.legal_hold_actor_kind', '', true);
  PERFORM set_config('libredi.legal_hold_actor', '', true);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION api.set_legal_hold(text, uuid, boolean, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.set_legal_hold(text, uuid, boolean, text, text) TO libredi_api;

-- The audit entry of a hold, set or lifted: the person api.set_legal_hold names, or else the
-- database role that changed it (an operator's UPDATE).
CREATE OR REPLACE FUNCTION api.audit_legal_hold() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id)
  VALUES (NEW.environment_id,
    coalesce(nullif(current_setting('libredi.legal_hold_actor_kind', true), ''), 'user'),
    coalesce(nullif(current_setting('libredi.legal_hold_actor', true), ''),
      left(session_user::text, 200)),
    CASE WHEN NEW.legal_hold THEN 'message.legal-hold' ELSE 'message.legal-hold-lifted' END,
    'message', NEW.id::text);
  RETURN NULL;
END
$$;

-- The floor of an environment's retention, and whether a policy keeps to it: what the worker checks
-- before a sweep, to say so once rather than fail every hour. No row for an environment the
-- database does not have.
CREATE FUNCTION api.worker_retention_floor_check(
  p_environment text, p_default text, p_retentions text[]
)
RETURNS TABLE (floor text, allowed boolean)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH f AS (
    SELECT coalesce(rf.floor,
      CASE WHEN e.is_production THEN interval '6 years' ELSE interval '1 day' END) AS floor
    FROM api.environments e
    LEFT JOIN api.retention_floors rf ON rf.environment_id = e.id
    WHERE e.key = p_environment
  )
  SELECT f.floor::text,
    (p_default IS NULL OR now() + p_default::interval >= now() + f.floor)
    AND NOT EXISTS (
      SELECT 1 FROM unnest(p_retentions) AS r(retention)
      WHERE now() + r.retention::interval < now() + f.floor)
  FROM f
$$;
REVOKE ALL ON FUNCTION api.worker_retention_floor_check(text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_retention_floor_check(text, text, text[]) TO libredi_worker;
