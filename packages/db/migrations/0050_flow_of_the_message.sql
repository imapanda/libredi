-- The flow of an inbound file is the one that reads its message (#679). The intake does not read
-- the files: it gives a message the first enabled flow of its endpoint, or the only one of its
-- partner. A partner that sends orders and invoices through one endpoint has two flows there, and
-- its invoices ran the flow of its orders, and failed. The worker reads the message type and
-- version (UNH) before anything else, and asks here.

SET LOCAL ROLE libredi_owner;
SET LOCAL lock_timeout = '5s';

-- Gives a received inbound message the flow that reads its message type, version and release, and
-- returns it: an enabled flow of its partner that takes the files of its endpoint, or of any. Of
-- several, the one of its association assigned code, else one that names none. A flow of another
-- code is taken when it is the only one of the type and version, as before. When none reads it, the
-- message keeps the flow the intake gave it, if any, which then says what it reads instead. A
-- replay runs the flow it was asked for, and an outbound file says nothing of its flow.
CREATE FUNCTION api.worker_route_message(
  p_message_id uuid,
  p_message_type text,
  -- Version and release together, as D96A.
  p_message_version text,
  p_association_code text DEFAULT ''
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  message api.messages;
  reads bigint;
BEGIN
  SELECT * INTO message FROM api.messages WHERE id = p_message_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no message %', p_message_id USING ERRCODE = 'no_data_found';
  END IF;
  IF message.direction <> 'inbound' OR message.state <> 'received'
    OR message.replay_of IS NOT NULL OR message.partner_id IS NULL THEN
    RETURN message.flow_id;
  END IF;
  SELECT f.id INTO reads
    FROM (
      SELECT f.*, count(*) OVER () AS flows
        FROM api.flows f
        WHERE f.environment_id = message.environment_id AND f.partner_id = message.partner_id
          AND f.direction = 'inbound' AND f.enabled AND f.syntax = 'edifact'
          AND f.message_type = p_message_type
          -- Written D96A or D.96A.
          AND replace(f.message_version, '.', '') = p_message_version
          AND (f.source_endpoint_id IS NULL OR message.endpoint_id IS NULL
            OR f.source_endpoint_id = message.endpoint_id)
    ) f
    WHERE f.flows = 1 OR f.association_code IN ('', coalesce(p_association_code, ''))
    ORDER BY f.association_code = coalesce(p_association_code, '') DESC,
      f.source_endpoint_id IS NOT DISTINCT FROM message.endpoint_id DESC,
      f.id IS NOT DISTINCT FROM message.flow_id DESC, f.id
    LIMIT 1;
  IF reads IS NOT NULL AND reads IS DISTINCT FROM message.flow_id THEN
    UPDATE api.messages SET flow_id = reads, updated_at = now() WHERE id = message.id;
  END IF;
  RETURN coalesce(reads, message.flow_id);
END
$$;
REVOKE ALL ON FUNCTION api.worker_route_message(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_route_message(uuid, text, text, text) TO libredi_worker;
