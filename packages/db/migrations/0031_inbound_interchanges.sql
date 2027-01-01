-- The second duplicate key of ADR 5 for inbound files (#556): an interchange is the same when its
-- environment, sender, recipient (UNB S002, S003, with qualifiers) and control reference (0020)
-- are, in any file. The intake checks the content only; the worker claims the interchanges of a
-- file once it has validated it, in the transaction of the step, through the unique index of 0008
-- (interchanges_same_reference). A replay's interchanges are marked by the trigger of 0008 and
-- claim nothing.

SET LOCAL ROLE libredi_owner;

-- Claims the interchanges of an inbound message, all or none: the rows give, for each interchange
-- that an original claimed already, its position in the file (from 1) and the original's message.
-- No row: the message claimed them all (or had claimed them already). At least one row: it claimed
-- none, so that the new interchanges of a file that also repeats one stay free for their own
-- original. Two copies claimed at the same moment wait for each other on the unique index: one is
-- the original. They insert in the order of the keys, not of the files, so that two files holding
-- the same interchanges in another order cannot deadlock. Each interchange is {"senderId",
-- "senderQualifier", "recipientId", "recipientQualifier", "reference"}, as written in a file that
-- validated (the CHECK constraints of 0003 refuse an empty or too long one). Call it in the
-- transaction that moves the message on, at READ COMMITTED (the default), which sees the original
-- it waited for.
CREATE FUNCTION api.worker_claim_interchanges(p_message_id uuid, p_interchanges jsonb)
RETURNS TABLE (repeated_position integer, original_message_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  message record;
  item record;
  claimed bigint;
  repeats integer := 0;
BEGIN
  SELECT m.id, m.environment_id INTO message
  FROM api.messages m WHERE m.id = p_message_id AND m.direction = 'inbound' FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no inbound message %', p_message_id USING ERRCODE = 'no_data_found';
  END IF;
  IF jsonb_typeof(p_interchanges) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'the interchanges are a JSON array' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Claimed by an earlier attempt that committed: the message is its own original. The worker is
  -- the only writer of inbound interchanges (the intake checks the content only).
  IF EXISTS (SELECT 1 FROM api.interchanges i WHERE i.message_id = p_message_id) THEN
    RETURN;
  END IF;
  FOR item IN
    SELECT e.ordinality::integer AS pos, e.value ->> 'senderId' AS sender_id,
      coalesce(e.value ->> 'senderQualifier', '') AS sender_qualifier,
      e.value ->> 'recipientId' AS recipient_id,
      coalesce(e.value ->> 'recipientQualifier', '') AS recipient_qualifier,
      e.value ->> 'reference' AS control_reference
    FROM jsonb_array_elements(p_interchanges) WITH ORDINALITY AS e
    ORDER BY 2, 3, 4, 5, 6, 1
  LOOP
    claimed := NULL;
    INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
      sender_qualifier, recipient_id, recipient_qualifier, control_reference)
    VALUES (message.id, item.pos, message.environment_id, 'inbound', item.sender_id,
      item.sender_qualifier, item.recipient_id, item.recipient_qualifier, item.control_reference)
    ON CONFLICT (environment_id, direction, sender_id, sender_qualifier, recipient_id,
      recipient_qualifier, control_reference) WHERE duplicate_of IS NULL AND NOT replay
    DO NOTHING
    RETURNING id INTO claimed;
    IF claimed IS NULL THEN
      repeats := repeats + 1;
      repeated_position := item.pos;
      SELECT o.message_id INTO original_message_id
      FROM api.interchanges o
      WHERE o.environment_id = message.environment_id AND o.direction = 'inbound'
        AND o.sender_id = item.sender_id AND o.sender_qualifier = item.sender_qualifier
        AND o.recipient_id = item.recipient_id AND o.recipient_qualifier = item.recipient_qualifier
        AND o.control_reference = item.control_reference
        AND o.duplicate_of IS NULL AND NOT o.replay;
      IF original_message_id IS NULL THEN
        -- Committed after this transaction's snapshot (an isolation above READ COMMITTED): the
        -- step is tried again.
        RAISE EXCEPTION 'the original of interchange % is not visible', item.pos
          USING ERRCODE = 'serialization_failure';
      END IF;
      RETURN NEXT;
    END IF;
  END LOOP;
  IF repeats > 0 THEN
    DELETE FROM api.interchanges WHERE message_id = p_message_id;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION api.worker_claim_interchanges(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_claim_interchanges(uuid, jsonb) TO libredi_worker;

-- A received message that repeats an original: never processed. api.try_transition (0009) does
-- not say which message is the original, which a move to `duplicate` must. The original is an
-- inbound message of the same environment that holds a claim, and the move says it is a duplicate
-- of an interchange, whatever the caller gives as detail: the audit trigger below keys on it.
CREATE FUNCTION api.worker_mark_duplicate(
  p_message_id uuid,
  p_component text,
  p_duplicate_of uuid,
  p_detail jsonb DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  environment smallint;
BEGIN
  SELECT m.environment_id INTO environment
  FROM api.messages m WHERE m.id = p_message_id AND m.state = 'received' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_duplicate_of IS NULL OR p_duplicate_of = p_message_id OR NOT EXISTS (
    SELECT 1 FROM api.interchanges i
    WHERE i.message_id = p_duplicate_of AND i.environment_id = environment
      AND i.direction = 'inbound' AND i.duplicate_of IS NULL AND NOT i.replay
  ) THEN
    RAISE EXCEPTION 'message % is not an original that claimed an interchange', p_duplicate_of
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM api.record_transition(p_message_id, 'received', 'duplicate', p_component,
    coalesce(p_detail, '{}'::jsonb) || '{"duplicate": "interchange"}'::jsonb,
    NULL, NULL, NULL, p_duplicate_of);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION api.worker_mark_duplicate(uuid, text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_mark_duplicate(uuid, text, uuid, jsonb) TO libredi_worker;

-- An interchange received again is for a person to know of: the partner sent it twice, or a
-- system of its own exported it again. An entry of the audit log with the move, as for a refused
-- sender (0019). Ids only, never a value of the file.
CREATE FUNCTION api.audit_duplicate_interchange() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  SELECT m.environment_id, 'service', NEW.component, 'message.duplicate-interchange', 'message',
    NEW.message_id::text,
    jsonb_build_object('transitionId', NEW.id, 'duplicateOf', m.duplicate_of,
      'partnerId', m.partner_id, 'endpointId', m.endpoint_id)
  FROM api.messages m
  WHERE m.id = NEW.message_id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.audit_duplicate_interchange() FROM PUBLIC;
CREATE TRIGGER audit_duplicate_interchange AFTER INSERT ON api.transitions
  FOR EACH ROW WHEN (NEW.to_state = 'duplicate' AND NEW.detail ->> 'duplicate' = 'interchange')
  EXECUTE FUNCTION api.audit_duplicate_interchange();
