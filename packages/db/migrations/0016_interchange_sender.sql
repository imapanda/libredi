-- An inbound interchange comes from the partner of its endpoint: its sender (UNB) must be one of
-- that partner's identifiers in its environment. The worker checks it before anything else reads
-- the file; it reads no table of the api, so it asks for the identifiers of one message's partner
-- here, and learns no other partner's.

SET LOCAL ROLE libredi_owner;

-- The identifiers of the partner of a message, in the message's environment: none for a message
-- without a partner, or a partner without any.
CREATE FUNCTION api.worker_partner_identifiers(p_message_id uuid)
RETURNS TABLE (qualifier text, value text)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT i.qualifier, i.value
  FROM api.messages m
  JOIN api.partner_identifiers i
    ON i.partner_id = m.partner_id AND i.environment_id = m.environment_id
  WHERE m.id = p_message_id
  ORDER BY i.id
$$;
REVOKE ALL ON FUNCTION api.worker_partner_identifiers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_partner_identifiers(uuid) TO libredi_worker;

-- A file refused because its sender is not the partner of its endpoint is for a person to look
-- at: an entry of the audit log, written with the move whoever makes it, as for a late delivery
-- (0008), so that no service can leave it out. Codes and ids only, never a value of the file.
CREATE FUNCTION api.audit_sender_refused() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  SELECT m.environment_id, 'service', NEW.component, 'message.sender-refused', 'message', NEW.message_id::text,
    jsonb_build_object('transitionId', NEW.id, 'partnerId', m.partner_id, 'endpointId', m.endpoint_id)
  FROM api.messages m
  WHERE m.id = NEW.message_id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.audit_sender_refused() FROM PUBLIC;
CREATE TRIGGER audit_sender_refused AFTER INSERT ON api.transitions
  FOR EACH ROW WHEN (NEW.to_state = 'failed' AND NEW.detail -> 'error' ->> 'code' = 'SENDER_NOT_PARTNER')
  EXECUTE FUNCTION api.audit_sender_refused();
