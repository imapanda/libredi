-- Acknowledgements whatever the order of the jobs: a CONTRL read before the delivery result of the
-- interchange it answers (#607), and a replay of an interchange that has its CONTRL (#606).
--
-- Both functions are new. api.worker_awaiting_acknowledgement_of (0017) stays for the workers of the
-- previous version, which call it during a rolling upgrade.

SET LOCAL ROLE libredi_owner;

-- The outbound messages sent to the partner `p_partner_id` whose interchange has one of
-- `p_references`, as api.worker_awaiting_acknowledgement_of, whatever their state: an interchange is
-- recorded in the transaction that hands it to the connectors, so a partner that answers it has it,
-- even when the worker has not applied the delivery result yet, or the connectors said it failed.
-- `error_code` is that of a failed message. The messages are locked, in the order of their ids: the
-- result applied at the same moment commits before they are read, or waits for the CONTRL.
CREATE FUNCTION api.worker_sent_interchanges(
  p_environment text, p_partner_id bigint, p_references text[]
)
RETURNS TABLE (
  id uuid, flow_id bigint, partner_id bigint, state text, error_code text, file_sha256 text,
  file_name text, since timestamptz, sender_id text, sender_qualifier text, recipient_id text,
  recipient_qualifier text, control_reference text
)
LANGUAGE sql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, m.flow_id, m.partner_id, m.state, m.error ->> 'code', encode(m.file_sha256, 'hex'),
    m.file_name,
    coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id), m.received_at),
    i.sender_id, i.sender_qualifier, i.recipient_id, i.recipient_qualifier, i.control_reference
  FROM api.environments e
  JOIN api.interchanges i ON i.environment_id = e.id AND i.direction = 'outbound'
    AND i.control_reference = ANY (p_references)
  JOIN api.messages m ON m.id = i.message_id AND m.partner_id = p_partner_id
  WHERE e.key = p_environment
    AND i.position = (SELECT max(last.position) FROM api.interchanges last
      WHERE last.message_id = m.id)
  ORDER BY m.id
  FOR UPDATE OF m
$$;
REVOKE ALL ON FUNCTION api.worker_sent_interchanges(text, bigint, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_sent_interchanges(text, bigint, text[]) TO libredi_worker;

-- For a replay: how the other messages of the same file left `received`, those it repeats and their
-- other replays, with the code of those that failed there. The worker sends the CONTRL of an
-- interchange when it reads the file, so this tells whether one of them answered the partner. The
-- first message of the file is locked until the transaction ends: of two replays read at the same
-- moment, the second sees what the first did.
CREATE FUNCTION api.worker_earlier_readings(p_message_id uuid)
RETURNS TABLE (to_state text, error_code text)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  first_id uuid;
BEGIN
  WITH RECURSIVE repeated AS (
    SELECT m.id, m.replay_of FROM api.messages m WHERE m.id = p_message_id
    UNION
    SELECT m.id, m.replay_of FROM repeated r JOIN api.messages m ON m.id = r.replay_of
  )
  SELECT r.id INTO first_id FROM repeated r WHERE r.replay_of IS NULL;
  PERFORM 1 FROM api.messages m WHERE m.id = first_id FOR NO KEY UPDATE;
  -- A statement of its own, after the lock: it sees what the transaction waited for committed.
  RETURN QUERY
  WITH RECURSIVE family AS (
    SELECT first_id AS id
    UNION
    SELECT m.id FROM family f JOIN api.messages m ON m.replay_of = f.id
  )
  SELECT t.to_state, t.detail -> 'error' ->> 'code'
  FROM family f
  JOIN api.transitions t ON t.message_id = f.id AND t.from_state = 'received'
  WHERE f.id <> p_message_id
  ORDER BY t.id;
END
$$;
REVOKE ALL ON FUNCTION api.worker_earlier_readings(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_earlier_readings(uuid) TO libredi_worker;
