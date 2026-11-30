-- Replay and idempotent delivery (#98, reliability rules 3 and 6). Owned by the api service; the
-- worker records outputs and deliveries, and the api replays, through the functions below.
--
-- A message gives an output each time its mappings run: version 1, then a new version at each
-- replay, linked to the one before, with the mapping versions it used. Each output has its own
-- idempotency key, sent with every delivery of it: a delivery retried after a timeout carries the
-- same key, so the ERP or the partner can refuse a second import; a replay is a new output, with a
-- new key, delivered on purpose.

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.outputs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES api.messages ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  -- The output this one replaces, for a replay.
  replay_of bigint REFERENCES api.outputs,
  mapping_version_ids bigint[] NOT NULL,
  idempotency_key uuid NOT NULL UNIQUE DEFAULT uuidv7(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, version),
  CHECK ((version = 1) = (replay_of IS NULL))
);
CREATE INDEX ON api.outputs (replay_of) WHERE replay_of IS NOT NULL;

-- The files of an output, in the archive.
CREATE TABLE api.output_files (
  output_id bigint NOT NULL REFERENCES api.outputs ON DELETE CASCADE,
  sha256 bytea NOT NULL REFERENCES api.archive_objects,
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 1024),
  PRIMARY KEY (output_id, file_name)
);

-- An output delivered to an endpoint, once.
CREATE TABLE api.deliveries (
  output_id bigint NOT NULL REFERENCES api.outputs ON DELETE CASCADE,
  endpoint_id bigint NOT NULL REFERENCES api.endpoints,
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  first_attempt_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  PRIMARY KEY (output_id, endpoint_id)
);

-- Records the output of a run of the mappings of a message, with its files: version 1, or the next
-- version linked to the latest. Returns its id and idempotency key.
CREATE FUNCTION api.record_output(
  p_message_id uuid,
  p_mapping_version_ids bigint[],
  p_files jsonb
) RETURNS TABLE (output_id bigint, version integer, idempotency_key uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  previous api.outputs;
  file jsonb;
BEGIN
  IF jsonb_typeof(p_files) IS DISTINCT FROM 'array' OR jsonb_array_length(p_files) = 0 THEN
    RAISE EXCEPTION 'an output has files: [{"sha256": "...", "fileName": "..."}]'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- One output at a time per message: the next version is then the latest plus one.
  PERFORM 1 FROM api.messages WHERE id = p_message_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no message %', p_message_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT * INTO previous FROM api.outputs o WHERE o.message_id = p_message_id ORDER BY o.version DESC LIMIT 1;
  INSERT INTO api.outputs AS o (message_id, version, replay_of, mapping_version_ids)
  VALUES (p_message_id, coalesce(previous.version, 0) + 1, previous.id, p_mapping_version_ids)
  RETURNING o.id, o.version, o.idempotency_key INTO output_id, version, idempotency_key;
  FOR file IN SELECT * FROM jsonb_array_elements(p_files) LOOP
    INSERT INTO api.output_files (output_id, sha256, file_name)
    VALUES (output_id, decode(file ->> 'sha256', 'hex'), file ->> 'fileName');
  END LOOP;
  RETURN NEXT;
END
$$;

-- Records an attempt to deliver an output to an endpoint, and gives the idempotency key to send with
-- it: the same key at every attempt. `p_delivered` says the attempt succeeded.
CREATE FUNCTION api.record_delivery(p_output_id bigint, p_endpoint_id bigint, p_delivered boolean)
RETURNS TABLE (idempotency_key uuid, attempts integer, already_delivered boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  delivery api.deliveries;
  before timestamptz;
BEGIN
  SELECT d.delivered_at INTO before FROM api.deliveries d
    WHERE d.output_id = p_output_id AND d.endpoint_id = p_endpoint_id FOR UPDATE;
  INSERT INTO api.deliveries AS d (output_id, endpoint_id, delivered_at)
  VALUES (p_output_id, p_endpoint_id, CASE WHEN p_delivered THEN now() END)
  ON CONFLICT (output_id, endpoint_id) DO UPDATE
    SET attempts = d.attempts + 1,
      delivered_at = coalesce(d.delivered_at, EXCLUDED.delivered_at)
  RETURNING d.* INTO delivery;
  SELECT o.idempotency_key INTO idempotency_key FROM api.outputs o WHERE o.id = p_output_id;
  attempts := delivery.attempts;
  already_delivered := before IS NOT NULL;
  RETURN NEXT;
END
$$;

-- Replays a failed message with the mapping versions chosen: they must be versions of the mappings
-- of its flow, in the same order, and promoted in a production environment. The message goes back
-- to `received` (the job of that move is sent, as api.move_and_enqueue does when the move sends
-- one), the transition records the versions, and the audit log who asked.
CREATE FUNCTION api.replay_message(
  p_message_id uuid,
  p_actor_kind text,
  p_actor text,
  p_mapping_version_ids bigint[],
  p_reason text,
  p_job jsonb DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  message api.messages;
  production boolean;
  expected bigint[];
  chosen record;
  queue_name text;
  transition_id bigint;
BEGIN
  SELECT * INTO message FROM api.messages WHERE id = p_message_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no message %', p_message_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF message.flow_id IS NULL THEN
    RAISE EXCEPTION 'message % has no flow: there is nothing to replay with', p_message_id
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
  transition_id := api.apply_transition(p_message_id, 'failed', 'received', 'api',
    jsonb_build_object('replay', true, 'reason', p_reason), NULL, p_mapping_version_ids);
  SELECT queue INTO queue_name FROM api.enqueuing_moves WHERE from_state = 'failed' AND to_state = 'received';
  IF queue_name IS NOT NULL THEN
    IF jsonb_typeof(p_job) IS DISTINCT FROM 'object' OR p_job ->> 'messageId' IS DISTINCT FROM p_message_id::text THEN
      RAISE EXCEPTION 'a replay sends a job to %: give its envelope, about message %', queue_name, p_message_id
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    PERFORM pgmq.send(queue_name, p_job);
  END IF;
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  VALUES (message.environment_id, p_actor_kind, p_actor, 'message.replay', 'message', p_message_id::text,
    jsonb_build_object('mappingVersionIds', to_jsonb(p_mapping_version_ids), 'reason', p_reason));
  RETURN transition_id;
END
$$;

REVOKE ALL ON FUNCTION api.record_output, api.record_delivery, api.replay_message FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.record_output, api.record_delivery TO libredi_worker, libredi_api;
GRANT EXECUTE ON FUNCTION api.replay_message TO libredi_api;
GRANT SELECT ON api.outputs, api.output_files, api.deliveries TO libredi_api;
