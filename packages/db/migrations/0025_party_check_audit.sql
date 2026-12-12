-- The parties of a message checked against the flow's expected parties (settings.parties of the
-- flow, for its environment): the worker refuses a message that names no expected party
-- (MISSING_PARTY) or another one (UNEXPECTED_PARTY). Such a refusal is for a person to look at:
-- an entry of the audit log, written with the move whoever makes it, as for a refused sender
-- (0019), so that no service can leave it out. Ids and the code only, never a value of the file.

SET LOCAL ROLE libredi_owner;

CREATE FUNCTION api.audit_parties_refused() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  SELECT m.environment_id, 'service', NEW.component, 'message.parties-refused', 'message', NEW.message_id::text,
    jsonb_build_object('transitionId', NEW.id, 'code', NEW.detail -> 'error' ->> 'code',
      'partnerId', m.partner_id, 'flowId', m.flow_id, 'endpointId', m.endpoint_id)
  FROM api.messages m
  WHERE m.id = NEW.message_id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.audit_parties_refused() FROM PUBLIC;
CREATE TRIGGER audit_parties_refused AFTER INSERT ON api.transitions
  FOR EACH ROW WHEN (NEW.to_state = 'failed'
    AND NEW.detail -> 'error' ->> 'code' IN ('MISSING_PARTY', 'UNEXPECTED_PARTY'))
  EXECUTE FUNCTION api.audit_parties_refused();
