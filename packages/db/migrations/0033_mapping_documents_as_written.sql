-- A mapping document as written (#533): the order of the fields of a mapping is the order of its
-- output (contracts/mapping), and jsonb keeps the keys of an object in its own order (shortest
-- first), so `document` alone gave the worker, the promotion gate and the console another order
-- than the file. `written_document` keeps the text the api was given, as json; `document` stays,
-- as jsonb, for what compares or queries documents. api.worker_flow gives the documents as
-- written.
--
-- The versions stored before this migration lost their order already: they keep the order of
-- jsonb, which is what they have run with. A new version of such a mapping, imported again from
-- its file, runs in the file's order (docs/upgrades.md).

SET LOCAL ROLE libredi_owner;
-- The workers read api.mapping_versions at every step of a message, and every reader waits behind
-- the strong lock of ALTER TABLE while it waits: wait 5 s at most (the migrator sets no limit). A
-- migration that times out changes nothing; run the upgrade again (docs/upgrades.md). The table
-- holds configuration, a few hundred rows: the lock, the copy below and the NOT NULL check are
-- short, which they would not be on a large table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE api.mapping_versions ADD COLUMN written_document json;
-- Before the trigger below freezes the column of a promoted version.
UPDATE api.mapping_versions SET written_document = document::json;
ALTER TABLE api.mapping_versions ALTER COLUMN written_document SET NOT NULL;

-- `written_document` is `document` as written: the same document, whatever the order of its keys.
-- An api of the previous version writes `document` only, during a rolling upgrade: its versions
-- take the order of jsonb, as before, rather than keep a text that says something else.
CREATE FUNCTION api.mapping_version_as_written() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.written_document IS NULL OR NEW.written_document::jsonb IS DISTINCT FROM NEW.document THEN
    NEW.written_document := NEW.document::json;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION api.mapping_version_as_written() FROM PUBLIC;
-- After freeze_promoted (triggers of one event fire in the order of their names), which refuses
-- any change to a promoted version first.
CREATE TRIGGER written_document BEFORE INSERT OR UPDATE ON api.mapping_versions
  FOR EACH ROW EXECUTE FUNCTION api.mapping_version_as_written();

-- A promoted revision is frozen, its order included: only its status may move on, to retired.
-- json has no equality: its text is compared.
CREATE OR REPLACE FUNCTION api.freeze_promoted_mapping() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'draft' AND (
    NEW.document IS DISTINCT FROM OLD.document OR NEW.sha256 IS DISTINCT FROM OLD.sha256
    OR NEW.written_document::text IS DISTINCT FROM OLD.written_document::text
    OR NEW.mapping_id IS DISTINCT FROM OLD.mapping_id OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.status = 'draft'
  ) THEN
    RAISE EXCEPTION 'mapping version % is %: it cannot be changed, create a new version', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

-- api.worker_flow of 0020, with `mappings` as json built from the documents as written: json keeps
-- the text of what it is built from, where jsonb would order the keys again. A worker of the
-- previous version reads json as it read jsonb (the driver parses both), so the change is safe
-- during a rolling upgrade. The type of a column of the result changes, so the function is made
-- again, with the same grants.
DROP FUNCTION api.worker_flow(bigint, bigint[]);
CREATE FUNCTION api.worker_flow(p_flow_id bigint, p_mapping_version_ids bigint[] DEFAULT NULL)
RETURNS TABLE (
  id bigint, environment text, is_production boolean, direction text, syntax text,
  message_type text, message_version text, association_code text, acknowledgement text,
  settings jsonb, enabled boolean, source_endpoint text, destination_endpoint text, mappings json
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT f.id, e.key, e.is_production, f.direction, f.syntax, f.message_type, f.message_version,
    f.association_code, f.acknowledgement, f.settings, f.enabled, s.name, d.name,
    coalesce((
      SELECT json_agg(json_build_object('versionId', v.id::text, 'mappingId', v.mapping_id::text,
          'name', m.name, 'version', v.version, 'status', v.status, 'document', v.written_document)
        ORDER BY chain.position)
      FROM (
        SELECT fm.position::bigint AS position, fm.mapping_version_id AS version_id
          FROM api.flow_mappings fm
          WHERE fm.flow_id = f.id AND p_mapping_version_ids IS NULL
        UNION ALL
        SELECT given.position, given.id
          FROM unnest(p_mapping_version_ids) WITH ORDINALITY AS given(id, position)
      ) chain
      JOIN api.mapping_versions v ON v.id = chain.version_id
      JOIN api.mappings m ON m.id = v.mapping_id
    ), '[]'::json)
  FROM api.flows f
  JOIN api.environments e ON e.id = f.environment_id
  LEFT JOIN api.endpoints s ON s.id = f.source_endpoint_id
  LEFT JOIN api.endpoints d ON d.id = f.destination_endpoint_id
  WHERE f.id = p_flow_id
$$;
REVOKE ALL ON FUNCTION api.worker_flow(bigint, bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_flow(bigint, bigint[]) TO libredi_worker;

-- api.replay_message of 0010, the same but for one line: the versions a replay chose are checked
-- in the order given (ORDER BY given.position), so that the error names the first one that does
-- not fit. Without it the order was the plan's, and the wider rows of api.mapping_versions above
-- made PostgreSQL check the last position first. Its grants stay (CREATE OR REPLACE).
CREATE OR REPLACE FUNCTION api.replay_message(
  p_message_id uuid,
  p_actor_kind text,
  p_actor text,
  p_mapping_version_ids bigint[],
  p_reason text,
  p_idempotency_key text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  message api.messages;
  production boolean;
  expected bigint[];
  chosen record;
  replay_id uuid;
  earlier_of uuid;
BEGIN
  -- FOR SHARE: the original may not move or go away while its replay is recorded.
  SELECT * INTO message FROM api.messages WHERE id = p_message_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no message %', p_message_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- The same request again: the replay it made, whatever happened since.
  IF p_idempotency_key IS NOT NULL THEN
    SELECT m.id, m.replay_of INTO replay_id, earlier_of FROM api.messages m
      WHERE m.environment_id = message.environment_id AND m.idempotency_key = p_idempotency_key;
    IF FOUND THEN
      IF earlier_of IS DISTINCT FROM p_message_id THEN
        RAISE EXCEPTION 'the idempotency key % was used for another message: use a new key for a new replay',
          p_idempotency_key
          USING ERRCODE = 'unique_violation';
      END IF;
      RETURN replay_id;
    END IF;
  END IF;
  IF message.state NOT IN ('failed', 'delivered', 'acknowledged') THEN
    RAISE EXCEPTION 'message % is %: a message is replayed once failed, delivered or acknowledged',
      p_message_id, message.state
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF message.flow_id IS NULL OR message.file_sha256 IS NULL THEN
    RAISE EXCEPTION 'message % has no flow or no file: there is nothing to replay with', p_message_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT array_agg(v.mapping_id ORDER BY fm.position) INTO expected
    FROM api.flow_mappings fm JOIN api.mapping_versions v ON v.id = fm.mapping_version_id
    WHERE fm.flow_id = message.flow_id;
  SELECT e.is_production INTO production FROM api.environments e WHERE e.id = message.environment_id;
  IF cardinality(p_mapping_version_ids) IS DISTINCT FROM cardinality(expected) THEN
    RAISE EXCEPTION 'the flow of message % runs % mappings, not %', p_message_id,
      cardinality(expected), coalesce(cardinality(p_mapping_version_ids), 0)
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR chosen IN
    SELECT given.position, v.id, v.mapping_id, v.status
      FROM unnest(p_mapping_version_ids) WITH ORDINALITY AS given(id, position)
      LEFT JOIN api.mapping_versions v ON v.id = given.id
      ORDER BY given.position
  LOOP
    IF chosen.mapping_id IS DISTINCT FROM expected[chosen.position] THEN
      RAISE EXCEPTION 'mapping version % is not a version of the mapping at position % of the flow',
        chosen.id, chosen.position
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF production AND chosen.status = 'draft' THEN
      RAISE EXCEPTION 'mapping version % is a draft: production replays with promoted versions', chosen.id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;
  INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, endpoint_id,
    file_sha256, file_name, replay_of, replay_mapping_version_ids, idempotency_key)
  VALUES (message.environment_id, message.direction, message.partner_id, message.flow_id,
    message.endpoint_id, message.file_sha256, message.file_name, message.id, p_mapping_version_ids,
    p_idempotency_key)
  ON CONFLICT (environment_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  RETURNING id INTO replay_id;
  IF replay_id IS NULL THEN
    -- Two requests with the same key at the same moment: the one that lost gives the winner's.
    SELECT m.id, m.replay_of INTO replay_id, earlier_of FROM api.messages m
      WHERE m.environment_id = message.environment_id AND m.idempotency_key = p_idempotency_key;
    IF earlier_of IS DISTINCT FROM p_message_id THEN
      RAISE EXCEPTION 'the idempotency key % was used for another message: use a new key for a new replay',
        p_idempotency_key
        USING ERRCODE = 'unique_violation';
    END IF;
    RETURN replay_id;
  END IF;
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  VALUES (message.environment_id, p_actor_kind, p_actor, 'message.replay', 'message', p_message_id::text,
    jsonb_build_object('replayId', replay_id, 'mappingVersionIds', to_jsonb(p_mapping_version_ids),
      'reason', p_reason));
  RETURN replay_id;
END
$$;
