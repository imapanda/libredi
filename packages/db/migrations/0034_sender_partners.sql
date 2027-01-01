-- A sender (UNB identification and qualifier) is a partner's when one of the partner's identifiers
-- has its value, and the same qualifier or none: an identifier recorded without a qualifier takes
-- any. So one partner only of an environment may own a sender, or a file of one could pass for
-- the other's. The api refuses to register two such identifiers since #485, and takes one
-- registration at a time; a sender that identifiers written before could name for two partners
-- is refused when a file gives it (SENDER_AMBIGUOUS), for whichever of them it came from.

SET LOCAL ROLE libredi_owner;

-- How many partners of an environment could own a sender, by that rule: a count, never who they
-- are nor what their identifiers are. 1 for a sender of one partner, 0 for one of none.
CREATE FUNCTION api.worker_sender_partners(p_environment text, p_value text, p_qualifier text)
RETURNS integer
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT count(DISTINCT i.partner_id)::integer
  FROM api.partner_identifiers i
  JOIN api.environments e ON e.id = i.environment_id
  WHERE e.key = p_environment AND i.value = p_value
    AND (i.qualifier = '' OR i.qualifier = coalesce(p_qualifier, ''))
$$;
REVOKE ALL ON FUNCTION api.worker_sender_partners(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_sender_partners(text, text, text) TO libredi_worker;

-- The identifiers of a value in an environment, whatever their scheme and qualifier: what the
-- count above reads for each interchange (the unique index of 0002 starts with the scheme). The
-- table is configuration, a few rows per partner: built in the migration's transaction, the
-- index holds its writes for a moment only.
CREATE INDEX partner_identifiers_by_value ON api.partner_identifiers (environment_id, value);

-- A file or a CONTRL refused for an ambiguous sender is audited as one refused for its sender
-- (0019), with its code.
CREATE OR REPLACE TRIGGER audit_sender_refused AFTER INSERT ON api.transitions
  FOR EACH ROW WHEN (NEW.to_state = 'failed'
    AND NEW.detail -> 'error' ->> 'code' IN ('SENDER_NOT_PARTNER', 'CONTRL_SENDER_NOT_PARTNER',
      'SENDER_AMBIGUOUS', 'CONTRL_SENDER_AMBIGUOUS'))
  EXECUTE FUNCTION api.audit_sender_refused();
