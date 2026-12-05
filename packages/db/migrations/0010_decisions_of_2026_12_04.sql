-- What the decisions of 2026-12-04 add to the schema of #237 to #318, in one migration.

SET LOCAL ROLE libredi_owner;

-- The environments an API token may act in (#361): test, production, or both. A new token is for
-- test only unless it is given more; the tokens made before this rule, the bootstrap token of .env
-- among them, are for both.
ALTER TABLE api.tokens
  ADD COLUMN environments text[] NOT NULL DEFAULT '{test}'
    CHECK (cardinality(environments) > 0 AND environments <@ ARRAY['test', 'production']);
UPDATE api.tokens SET environments = '{test,production}';

-- A CONTRL that a partner sends is a message too; once read, it is done with: `acknowledged`, with
-- nothing to map or deliver (packages/lifecycle has the same move).
INSERT INTO api.state_moves VALUES ('validated', 'acknowledged');

-- A replay asked twice (a double click, a retry of an MCP client) makes one replay: with the same
-- Idempotency-Key, api.replay_message gives back the message it made; a key used for another
-- message is refused. The key is the intake's (messages.idempotency_key, unique per environment).
DROP FUNCTION api.replay_message(uuid, text, text, bigint[], text);
CREATE FUNCTION api.replay_message(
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

REVOKE ALL ON FUNCTION api.replay_message FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.replay_message TO libredi_api;
