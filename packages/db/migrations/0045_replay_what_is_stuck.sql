-- Two kinds of message that the docs say to replay, and that nothing could (#680).
--
-- 1. One that had no flow: it arrived before its flow was there, while the flow was disabled, or
--    when several flows of its partner could handle it. It is replayed with the flow the api found,
--    or a person named (p_flow_id), and its replay is of that flow. An acknowledgement (CONTRL) that
--    failed is read without a flow, as when it arrived.
-- 2. A duplicate whose bytes are not those of its original: a new order whose interchange carries a
--    control reference used before, as when a partner's counter starts again. One with the same
--    bytes is the same file: the original is replayed.
--
-- api.replay_message of 0033 with these rules and two parameters more, the last ones: the api of the
-- release before calls it without them, and replays what it did, no duplicate.

SET LOCAL ROLE libredi_owner;
SET LOCAL lock_timeout = '5s';

-- lint: allow contract-step: made again below; the calls of the release before find it, by its defaults
DROP FUNCTION api.replay_message(uuid, text, text, bigint[], text, text);
CREATE FUNCTION api.replay_message(
  p_message_id uuid,
  p_actor_kind text,
  p_actor text,
  p_mapping_version_ids bigint[],
  p_reason text,
  p_idempotency_key text DEFAULT NULL,
  p_flow_id bigint DEFAULT NULL,
  -- Somebody looked at the orders of a duplicate: they are new.
  p_new_orders boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  message api.messages;
  flow api.flows;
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
  IF message.state NOT IN ('failed', 'delivered', 'acknowledged', 'duplicate') THEN
    RAISE EXCEPTION 'message % is %: a message is replayed once failed, delivered, acknowledged or found a duplicate',
      p_message_id, message.state
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- The same bytes are the same orders: the first message is the one to replay.
  IF message.state = 'duplicate' AND EXISTS (SELECT FROM api.messages o
      WHERE o.id = message.duplicate_of AND o.file_sha256 = message.file_sha256) THEN
    RAISE EXCEPTION 'message % is a copy of message %, with the same bytes: replay that one',
      p_message_id, message.duplicate_of
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF message.state = 'duplicate' AND NOT p_new_orders THEN
    RAISE EXCEPTION 'message % is a duplicate of message %: it is replayed once its orders are known to be new',
      p_message_id, message.duplicate_of
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF message.file_sha256 IS NULL THEN
    RAISE EXCEPTION 'message % has no file: there is nothing to replay', p_message_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF message.flow_id IS NOT NULL AND p_flow_id IS DISTINCT FROM message.flow_id AND p_flow_id IS NOT NULL THEN
    RAISE EXCEPTION 'message % is of flow %, not of flow %', p_message_id, message.flow_id, p_flow_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The flow that handles it: the one it had, or for a message that had none the one given.
  SELECT * INTO flow FROM api.flows f
    WHERE f.id = coalesce(message.flow_id, p_flow_id)
      AND (message.flow_id IS NOT NULL OR (f.environment_id = message.environment_id
        AND f.direction = message.direction AND f.enabled
        AND CASE WHEN message.partner_id IS NULL THEN f.source_endpoint_id = message.endpoint_id
          ELSE f.partner_id = message.partner_id END));
  IF NOT FOUND THEN
    IF p_flow_id IS NOT NULL THEN
      RAISE EXCEPTION 'flow % is not one that could handle message %: an enabled flow of its partner, environment and direction',
        p_flow_id, p_message_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- An acknowledgement (CONTRL) is read without a flow, and a file that the worker gave up
    -- before it read it may be one. Nothing else is.
    IF message.direction <> 'inbound' OR NOT (coalesce(message.error->>'code', '') ^@ 'CONTRL_'
      OR coalesce(message.error->>'code', '') IN ('PROCESSING_STOPPED', 'TOO_MANY_SENDERS')) THEN
      RAISE EXCEPTION 'message % has no flow: name the one that handles it', p_message_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;
  SELECT coalesce(array_agg(v.mapping_id ORDER BY fm.position), '{}') INTO expected
    FROM api.flow_mappings fm JOIN api.mapping_versions v ON v.id = fm.mapping_version_id
    WHERE fm.flow_id = flow.id;
  SELECT e.is_production INTO production FROM api.environments e WHERE e.id = message.environment_id;
  IF coalesce(cardinality(p_mapping_version_ids), 0) <> cardinality(expected)
    OR (flow.id IS NOT NULL AND cardinality(expected) = 0) THEN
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
  VALUES (message.environment_id, message.direction,
    -- Of the flow it is given, as at the intake; one that had its flow is repeated as it was.
    CASE WHEN message.flow_id IS NULL THEN coalesce(message.partner_id, flow.partner_id)
      ELSE message.partner_id END,
    flow.id, message.endpoint_id, message.file_sha256, message.file_name, message.id,
    CASE WHEN flow.id IS NOT NULL THEN p_mapping_version_ids END, p_idempotency_key)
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
      'reason', p_reason)
      || CASE WHEN message.flow_id IS NULL AND flow.id IS NOT NULL
        THEN jsonb_build_object('flowId', flow.id) ELSE '{}' END
      || CASE WHEN message.state = 'duplicate' THEN '{"newOrders": true}'::jsonb ELSE '{}' END);
  RETURN replay_id;
END
$$;
REVOKE ALL ON FUNCTION api.replay_message(uuid, text, text, bigint[], text, text, bigint, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.replay_message(uuid, text, text, bigint[], text, text, bigint, boolean)
  TO libredi_api;
