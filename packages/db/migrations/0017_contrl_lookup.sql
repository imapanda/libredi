-- A CONTRL is matched with the interchanges it names (#426), sent to its own partner: the delivered
-- outbound messages of that partner whose interchange has one of its control references, in one
-- query, instead of every delivered message of the environment, two queries each. The cost of a
-- CONTRL no longer grows with the history.

SET LOCAL ROLE libredi_owner;

-- The interchanges sent, by environment and control reference: what a CONTRL names. Built in the
-- migration's transaction, which locks api.interchanges against writes for as long as it takes:
-- moments, on the tables of a pilot.
CREATE INDEX interchanges_sent_reference ON api.interchanges (environment_id, control_reference)
  WHERE direction = 'outbound';

-- The delivered outbound messages of an environment sent to the partner `p_partner_id` whose
-- interchange has one of `p_references`, with that interchange, and what the worker needs of the
-- message (as api.worker_message). As in api.worker_awaiting_acknowledgement, a message is known by
-- its last interchange: one row each.
CREATE FUNCTION api.worker_awaiting_acknowledgement_of(
  p_environment text, p_partner_id bigint, p_references text[]
)
RETURNS TABLE (
  id uuid, flow_id bigint, partner_id bigint, file_sha256 text, file_name text, since timestamptz,
  sender_id text, sender_qualifier text, recipient_id text, recipient_qualifier text,
  control_reference text
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, m.flow_id, m.partner_id, encode(m.file_sha256, 'hex'), m.file_name,
    coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id), m.received_at),
    i.sender_id, i.sender_qualifier, i.recipient_id, i.recipient_qualifier, i.control_reference
  FROM api.environments e
  JOIN api.interchanges i ON i.environment_id = e.id AND i.direction = 'outbound'
    AND i.control_reference = ANY (p_references)
  JOIN api.messages m ON m.id = i.message_id AND m.state = 'delivered'
    AND m.partner_id = p_partner_id
  WHERE e.key = p_environment
    AND i.position = (SELECT max(last.position) FROM api.interchanges last
      WHERE last.message_id = m.id)
  ORDER BY m.id
$$;
REVOKE ALL ON FUNCTION api.worker_awaiting_acknowledgement_of(text, bigint, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_awaiting_acknowledgement_of(text, bigint, text[])
  TO libredi_worker;

-- The identifiers of a partner (its GLN, its EDIFACT identification...), with their qualifier:
-- what the parties of the interchanges it sends must be.
CREATE FUNCTION api.worker_partner_identifiers(p_partner_id bigint)
RETURNS TABLE (value text, qualifier text)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT value, qualifier FROM api.partner_identifiers WHERE partner_id = p_partner_id
  ORDER BY value, qualifier
$$;
REVOKE ALL ON FUNCTION api.worker_partner_identifiers(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_partner_identifiers(bigint) TO libredi_worker;
