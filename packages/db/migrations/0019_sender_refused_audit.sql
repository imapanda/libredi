-- An inbound interchange comes from the partner of its endpoint: the worker refuses a file whose
-- sender (UNB) is not one of that partner's identifiers (SENDER_NOT_PARTNER), as it refuses such a
-- CONTRL (CONTRL_SENDER_NOT_PARTNER, 0017). It reads the identifiers through
-- api.worker_partner_identifiers (0017).

SET LOCAL ROLE libredi_owner;

-- A file refused because of its sender is for a person to look at: an entry of the audit log,
-- written with the move whoever makes it, as for a late delivery (0008), so that no service can
-- leave it out. Ids only, never a value of the file.
CREATE FUNCTION api.audit_sender_refused() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  SELECT m.environment_id, 'service', NEW.component, 'message.sender-refused', 'message', NEW.message_id::text,
    jsonb_build_object('transitionId', NEW.id, 'code', NEW.detail -> 'error' ->> 'code',
      'partnerId', m.partner_id, 'endpointId', m.endpoint_id)
  FROM api.messages m
  WHERE m.id = NEW.message_id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.audit_sender_refused() FROM PUBLIC;
CREATE TRIGGER audit_sender_refused AFTER INSERT ON api.transitions
  FOR EACH ROW WHEN (NEW.to_state = 'failed'
    AND NEW.detail -> 'error' ->> 'code' IN ('SENDER_NOT_PARTNER', 'CONTRL_SENDER_NOT_PARTNER'))
  EXECUTE FUNCTION api.audit_sender_refused();
