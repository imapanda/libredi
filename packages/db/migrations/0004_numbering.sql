-- Gap-free numbering of interchange and message control references, per environment and partner
-- (reliability rule 7). Owned by the api service; the worker allocates through the function.

SET LOCAL ROLE libredi_owner;

-- The next number of each counter. A counter row is the lock: allocating updates it, so two
-- transactions that number for the same partner take turns, and a transaction that rolls back
-- gives its number back. Numbers are therefore used in commit order, with no gap and no repeat.
CREATE TABLE api.reference_counters (
  environment_id smallint NOT NULL REFERENCES api.environments,
  partner_id bigint NOT NULL,
  -- interchange: UNB 0020. message: UNH 0062, for partners that want it unique across
  -- interchanges (otherwise messages are numbered 1, 2... in each interchange, without a counter).
  kind text NOT NULL CHECK (kind IN ('interchange', 'message')),
  next_value bigint NOT NULL DEFAULT 1 CHECK (next_value >= 1),
  -- How a number is written: a prefix, then the number padded with zeros to `width` digits.
  prefix text NOT NULL DEFAULT '' CHECK (prefix ~ '^[A-Z0-9]{0,8}$'),
  width smallint NOT NULL DEFAULT 0 CHECK (width BETWEEN 0 AND 14),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (environment_id, partner_id, kind),
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id),
  -- A reference is at most 14 characters (an..14 in ISO 9735).
  CHECK (length(prefix) + width <= 14)
);

-- The next reference of a counter, created on first use. Call it in the transaction that records
-- what carries the reference (the outbound interchange): if that transaction rolls back, so does
-- the number. The counter stays locked until the end of the transaction, so keep it short.
CREATE FUNCTION api.allocate_reference(p_environment_id smallint, p_partner_id bigint, p_kind text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  counter api.reference_counters;
  digits text;
BEGIN
  INSERT INTO api.reference_counters AS c (environment_id, partner_id, kind, next_value)
  VALUES (p_environment_id, p_partner_id, p_kind, 2)
  ON CONFLICT (environment_id, partner_id, kind)
  DO UPDATE SET next_value = c.next_value + 1, updated_at = now()
  RETURNING c.* INTO counter;
  digits := (counter.next_value - 1)::text;
  -- A number longer than its width, or than 14 characters with its prefix, is refused rather than
  -- cut, which would write a reference already used. The error rolls the counter back too.
  IF (counter.width > 0 AND length(digits) > counter.width)
    OR length(counter.prefix) + length(digits) > 14 THEN
    RAISE EXCEPTION 'the % counter of partner % in environment % is full at %',
      p_kind, p_partner_id, p_environment_id, digits
      USING ERRCODE = 'numeric_value_out_of_range',
            HINT = 'Widen the counter, or change its prefix, before numbering more.';
  END IF;
  RETURN counter.prefix || lpad(digits, greatest(counter.width, length(digits)), '0');
END
$$;
REVOKE ALL ON FUNCTION api.allocate_reference FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.allocate_reference TO libredi_api, libredi_worker;

-- The api sets up counters: a prefix, a width, and a starting number agreed with the partner when
-- it creates the counter. Afterwards it may change how numbers are written, never the next number:
-- going back would reuse references. Any call of api.allocate_reference that commits uses a number,
-- by contract; the unique index of api.interchanges refuses a reference used twice.
GRANT SELECT, INSERT ON api.reference_counters TO libredi_api;
GRANT UPDATE (prefix, width) ON api.reference_counters TO libredi_api;
