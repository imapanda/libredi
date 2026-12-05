-- Replay and idempotent delivery (#98, reliability rules 3 and 6). Owned by the api service; the
-- worker records outputs and deliveries, and the api replays, through the functions below.
--
-- A replay is a new message (the founder's decision of 2026-12-04): the same file, linked to the
-- original by `replay_of`, that goes through the lifecycle from `received` with the mapping
-- versions chosen. The original keeps its state, its error and its history.
--
-- A message gives an output each time its mappings run: version 1, then a new version linked to
-- the one before, with the mapping versions it used. Each output has its own idempotency key, sent
-- with every delivery of it: a delivery retried after a timeout carries the same key, so the ERP or
-- the partner can refuse a second import; a replay is a new message with new outputs and new keys,
-- delivered on purpose.

SET LOCAL ROLE libredi_owner;

-- The lifecycle of 0003 moves on with that decision. A failed message no longer goes back to
-- `received`: it is replayed as a new message. And a delivery resent by hand from the dead-letter
-- queue may still succeed: its late result moves the failed message to `delivered`, recorded in
-- the history as every move is (packages/lifecycle has the same moves).
DELETE FROM api.state_moves WHERE from_state = 'failed' AND to_state = 'received';
INSERT INTO api.state_moves VALUES ('failed', 'delivered');

-- A failed message that turns out delivered is unusual enough for the audit log, which a person
-- reads (the coordinator's decision): an entry per such move, written with the move whoever makes
-- it, so that no service can leave it out.
CREATE FUNCTION api.audit_late_delivery() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  SELECT m.environment_id, 'service', NEW.component, 'message.late-delivery', 'message', NEW.message_id::text,
    jsonb_build_object('transitionId', NEW.id, 'failedAt', (
      SELECT max(t.at) FROM api.transitions t WHERE t.message_id = NEW.message_id AND t.to_state = 'failed'
    ))
  FROM api.messages m
  WHERE m.id = NEW.message_id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.audit_late_delivery() FROM PUBLIC;
CREATE TRIGGER audit_late_delivery AFTER INSERT ON api.transitions
  FOR EACH ROW WHEN (NEW.from_state = 'failed' AND NEW.to_state = 'delivered')
  EXECUTE FUNCTION api.audit_late_delivery();

-- The message a replay repeats, in the same environment and direction, and the mapping versions
-- chosen for it (null: those of its flow). Removing an original keeps its replays.
ALTER TABLE api.messages
  ADD COLUMN replay_of uuid,
  ADD COLUMN replay_mapping_version_ids bigint[],
  ADD FOREIGN KEY (replay_of, environment_id, direction)
    REFERENCES api.messages (id, environment_id, direction) ON DELETE SET NULL (replay_of),
  ADD CHECK (replay_of <> id),
  ADD CHECK (replay_mapping_version_ids IS NULL OR replay_of IS NOT NULL);
CREATE INDEX ON api.messages (replay_of) WHERE replay_of IS NOT NULL;

-- A replay has the bytes of its original: it is not a duplicate of it. Duplicate detection on
-- content (0003) leaves replays out.
DROP INDEX api.messages_same_content;
CREATE UNIQUE INDEX messages_same_content ON api.messages (environment_id, direction, partner_id, file_sha256)
  NULLS NOT DISTINCT
  WHERE duplicate_of IS NULL AND replay_of IS NULL AND file_sha256 IS NOT NULL;

-- Likewise the inbound interchanges of a replay carry the partner's control references again. They
-- are marked when recorded, from their message, and left out of the duplicate key of 0003. The
-- interchanges of an outbound replay are numbered anew, and still guarded against a reference used
-- twice.
ALTER TABLE api.interchanges ADD COLUMN replay boolean NOT NULL DEFAULT false;
CREATE FUNCTION api.mark_replayed_interchange() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.replay := EXISTS (
    SELECT 1 FROM api.messages m
    WHERE m.id = NEW.message_id AND m.replay_of IS NOT NULL AND m.direction = 'inbound'
  );
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION api.mark_replayed_interchange() FROM PUBLIC;
CREATE TRIGGER mark_replay BEFORE INSERT OR UPDATE ON api.interchanges
  FOR EACH ROW EXECUTE FUNCTION api.mark_replayed_interchange();
DROP INDEX api.interchanges_same_reference;
CREATE UNIQUE INDEX interchanges_same_reference ON api.interchanges
  (environment_id, direction, sender_id, sender_qualifier, recipient_id, recipient_qualifier, control_reference)
  WHERE duplicate_of IS NULL AND NOT replay;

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

-- Replays a message with the mapping versions chosen: they must be versions of the mappings of
-- its flow, in the same order, and promoted in a production environment. Only a message that is
-- done with its processing is replayed: failed, delivered or acknowledged. The replay is a new
-- message, `received`, with the file, partner, flow and endpoint of the original, linked to it;
-- the audit log keeps who asked and why. Returns the id of the new message: the api sends its
-- first job in the same transaction, as it does at intake. A message may be replayed again.
CREATE FUNCTION api.replay_message(
  p_message_id uuid,
  p_actor_kind text,
  p_actor text,
  p_mapping_version_ids bigint[],
  p_reason text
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
BEGIN
  -- FOR SHARE: the original may not move or go away while its replay is recorded.
  SELECT * INTO message FROM api.messages WHERE id = p_message_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no message %', p_message_id USING ERRCODE = 'foreign_key_violation';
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
    file_sha256, file_name, replay_of, replay_mapping_version_ids)
  VALUES (message.environment_id, message.direction, message.partner_id, message.flow_id,
    message.endpoint_id, message.file_sha256, message.file_name, message.id, p_mapping_version_ids)
  RETURNING id INTO replay_id;
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  VALUES (message.environment_id, p_actor_kind, p_actor, 'message.replay', 'message', p_message_id::text,
    jsonb_build_object('replayId', replay_id, 'mappingVersionIds', to_jsonb(p_mapping_version_ids),
      'reason', p_reason));
  RETURN replay_id;
END
$$;

REVOKE ALL ON FUNCTION api.record_output, api.record_delivery, api.replay_message FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.record_output, api.record_delivery TO libredi_worker, libredi_api;
GRANT EXECUTE ON FUNCTION api.replay_message TO libredi_api;
GRANT SELECT ON api.outputs, api.output_files, api.deliveries TO libredi_api;
