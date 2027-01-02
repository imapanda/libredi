-- An administrator sets how the interchanges to a partner are numbered (#784): a prefix, a width, and
-- the next number. A company that replaces its EDI provider goes on from the provider's numbers, as a
-- partner refuses a reference that it received already, or takes the interchange for a duplicate and
-- drops it. Numbers only go forward once one was given: going back would give it again.

SET LOCAL ROLE libredi_owner;

-- The number a counter was set to start at. As long as it is the next one, none was given since, and
-- it may still be corrected. NULL for a counter that its first interchange made, or that was written
-- by hand: it counts as used.
ALTER TABLE api.reference_counters ADD COLUMN starts_at bigint CHECK (starts_at >= 1);

-- Sets the numbering of the interchanges to a partner, in the environment the partner belongs to,
-- and returns its counter. Without a next number, the next one stays; a partner without a counter
-- needs one, 1 included, so that the counter says that someone chose it. It waits for the transaction
-- that numbers for this partner, if there is one.
CREATE FUNCTION api.set_interchange_numbering(
  p_partner_id bigint, p_prefix text, p_width smallint, p_next_value bigint DEFAULT NULL)
RETURNS api.reference_counters
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  partner api.partners;
  counter api.reference_counters;
  next_one bigint;
BEGIN
  SELECT * INTO partner FROM api.partners WHERE id = p_partner_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no partner %', p_partner_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  INSERT INTO api.reference_counters (environment_id, partner_id, kind, starts_at)
  VALUES (partner.environment_id, partner.id, 'interchange', 1)
  ON CONFLICT (environment_id, partner_id, kind) DO NOTHING;
  IF FOUND AND p_next_value IS NULL THEN
    RAISE EXCEPTION 'partner % has no counter: give its next number', p_partner_id
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  SELECT * INTO counter FROM api.reference_counters c
  WHERE c.environment_id = partner.environment_id AND c.partner_id = partner.id
    AND c.kind = 'interchange'
  FOR UPDATE;
  next_one := coalesce(p_next_value, counter.next_value);
  IF next_one < counter.next_value AND counter.starts_at IS DISTINCT FROM counter.next_value THEN
    RAISE EXCEPTION 'the next interchange of partner % is %: its number cannot go back to %',
      p_partner_id, counter.next_value, next_one
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  UPDATE api.reference_counters c
  SET prefix = p_prefix, width = p_width, next_value = next_one, updated_at = now(),
    starts_at = CASE WHEN c.starts_at = c.next_value THEN next_one ELSE c.starts_at END
  WHERE c.environment_id = partner.environment_id AND c.partner_id = partner.id
    AND c.kind = 'interchange'
  RETURNING c.* INTO counter;
  -- As api.allocate_reference refuses it, before an interchange meets it.
  IF (counter.width > 0 AND length(next_one::text) > counter.width)
    OR length(counter.prefix) + length(next_one::text) > 14 THEN
    RAISE EXCEPTION 'the number % does not fit', next_one
      USING ERRCODE = 'numeric_value_out_of_range';
  END IF;
  RETURN counter;
END
$$;
-- The only way in: the api's role could write a counter itself (0004), without these checks.
REVOKE INSERT, UPDATE (prefix, width) ON api.reference_counters FROM libredi_api;
REVOKE ALL ON FUNCTION api.set_interchange_numbering FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.set_interchange_numbering TO libredi_api;
