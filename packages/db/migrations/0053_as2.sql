-- AS2 (#168, #169, ADR 13). The partners and the certificates of the AS2 gateway come from the
-- database: the partners are the endpoints of kind `as2`, the certificates are here, per AS2
-- identifier and per environment, and the connectors write both for the gateway. The receipt (MDN) a
-- partner answers with is kept with the file it is for.
--
-- - The api adds a certificate, makes it the current one and removes it through three functions. It reads everything of it but the sealed key:
--   a flaw of the api that reads its tables does not reach our private keys, even sealed.
-- - The connectors read what the gateway needs through the functions of their own schema, and seal
--   our keys again after a rotation of the sealing keys, as they do the secrets of the endpoints.

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.as2_certificates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  environment_id smallint NOT NULL REFERENCES api.environments,
  -- Who the certificate is for: one of our identifiers (it has a private key) or a partner's.
  as2_id text NOT NULL CHECK (length(as2_id) BETWEEN 1 AND 128),
  -- `current` signs and encrypts. The other one of the identifier is understood as well: before it
  -- is the current one (`next`) or after (`previous`), so that a rotation needs no moment agreed
  -- with the partner.
  state text NOT NULL CHECK (state IN ('next', 'current', 'previous')),
  certificate text NOT NULL
    CHECK (length(certificate) <= 16384 AND certificate LIKE '-----BEGIN CERTIFICATE-----%'),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  subject text NOT NULL CHECK (length(subject) <= 1024),
  issuer text NOT NULL CHECK (length(issuer) <= 1024),
  serial_number text NOT NULL CHECK (length(serial_number) <= 128),
  not_before timestamptz NOT NULL,
  not_after timestamptz NOT NULL CHECK (not_after > not_before),
  -- Our private key, sealed for `as2-certificate:<environment>:<fingerprint>:privateKey`
  -- (contracts/secrets). Null for a partner's.
  sealed_key text CHECK (length(sealed_key) <= 32768
    AND sealed_key ~ '^lsec2\.[a-z0-9][a-z0-9-]{0,31}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{38,}$'),
  ours boolean NOT NULL GENERATED ALWAYS AS (sealed_key IS NOT NULL) STORED,
  -- The sealing key it is sealed to, for the rewrap after a rotation.
  key_id text GENERATED ALWAYS AS (split_part(sealed_key, '.', 2)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT as2_certificates_once UNIQUE (environment_id, as2_id, fingerprint),
  -- Two at most for an identifier, one of them current. Checked at the end of each statement, so that
  -- one statement can exchange them.
  CONSTRAINT as2_certificates_one_current
    EXCLUDE USING btree (environment_id WITH =, as2_id WITH =) WHERE (state = 'current')
    DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT as2_certificates_one_other
    EXCLUDE USING btree (environment_id WITH =, as2_id WITH =) WHERE (state <> 'current')
    DEFERRABLE INITIALLY IMMEDIATE
);

GRANT SELECT (id, environment_id, as2_id, state, certificate, fingerprint, subject, issuer,
    serial_number, not_before, not_after, ours, key_id, created_at, updated_at)
  ON api.as2_certificates TO libredi_api;

-- A message names its sender and its receiver, and nothing else: two endpoints with the same pair, in
-- one environment or in two, would take each other's messages. The same pair the other way round too, as
-- an endpoint both sends and receives.
-- An endpoint of this kind could be written before, and did nothing: two that are in the way are named.
DO $$
DECLARE
  pairs text;
BEGIN
  SELECT string_agg(twice.names, '; ') INTO pairs FROM (
    SELECT format('%s and %s: %s', p.one, p.other,
        string_agg(format('%s (%s, id %s)', p.name, p.environment, p.id), ', ' ORDER BY p.id)) AS names
    FROM (
      SELECT e.id, e.name, v.key AS environment,
        least((e.settings ->> 'as2From') COLLATE "C", (e.settings ->> 'as2To') COLLATE "C") AS one,
        greatest((e.settings ->> 'as2From') COLLATE "C", (e.settings ->> 'as2To') COLLATE "C") AS other
      FROM api.endpoints e JOIN api.environments v ON v.id = e.environment_id
      WHERE e.kind = 'as2' AND e.enabled
        AND e.settings ->> 'as2From' IS NOT NULL AND e.settings ->> 'as2To' IS NOT NULL) p
    GROUP BY p.one, p.other HAVING count(*) > 1) twice;
  IF pairs IS NOT NULL THEN
    RAISE EXCEPTION 'AS2 endpoints in use have the same two identifiers: %', pairs
      USING HINT = 'Disable all but one of each, or give them other identifiers, then run the migration again.';
  END IF;
END
$$;
CREATE UNIQUE INDEX as2_endpoints_one_pair ON api.endpoints
  (
    least((settings ->> 'as2From') COLLATE "C", (settings ->> 'as2To') COLLATE "C"),
    greatest((settings ->> 'as2From') COLLATE "C", (settings ->> 'as2To') COLLATE "C")
  ) WHERE kind = 'as2' AND enabled
    AND settings ->> 'as2From' IS NOT NULL AND settings ->> 'as2To' IS NOT NULL;

-- Adds a certificate to an identifier: the current one when it is the first, else the next one. An
-- identifier is ours or a partner's, whole: as2_certificates_one_owner otherwise. One addition at a
-- time for an identifier.
CREATE FUNCTION api.add_as2_certificate(
  p_environment text, p_as2_id text, p_certificate text, p_fingerprint text, p_subject text,
  p_issuer text, p_serial_number text, p_not_before timestamptz, p_not_after timestamptz,
  p_sealed_key text
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  env smallint;
  added bigint;
BEGIN
  SELECT e.id INTO env FROM api.environments e WHERE e.key = p_environment;
  IF env IS NULL THEN
    RAISE EXCEPTION 'no environment %', p_environment USING ERRCODE = 'foreign_key_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('as2-certificate/' || env || '/' || p_as2_id, 0));
  IF EXISTS (SELECT FROM api.as2_certificates c WHERE c.environment_id = env AND c.as2_id = p_as2_id
      AND c.ours <> (p_sealed_key IS NOT NULL)) THEN
    RAISE EXCEPTION 'the identifier has a certificate of another owner'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'as2_certificates_one_owner';
  END IF;
  -- Two added at the same moment may pass it by one: it bounds what the connectors read, no more.
  IF (SELECT count(*) FROM api.as2_certificates c WHERE c.environment_id = env) >= 2000 THEN
    RAISE EXCEPTION 'the environment has too many certificates'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'as2_certificates_room';
  END IF;
  INSERT INTO api.as2_certificates (environment_id, as2_id, state, certificate, fingerprint, subject,
    issuer, serial_number, not_before, not_after, sealed_key)
  VALUES (env, p_as2_id,
    CASE WHEN EXISTS (SELECT FROM api.as2_certificates c
      WHERE c.environment_id = env AND c.as2_id = p_as2_id AND c.state = 'current')
      THEN 'next' ELSE 'current' END,
    p_certificate, p_fingerprint, p_subject, p_issuer, p_serial_number, p_not_before, p_not_after,
    p_sealed_key)
  RETURNING id INTO added;
  RETURN added;
END
$$;

-- Makes a certificate the current one of its identifier, and the one that was the previous one, still
-- understood: forward in a rotation, or back. False when it is the current one already or is not there.
CREATE FUNCTION api.promote_as2_certificate(p_environment text, p_id bigint) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  chosen record;
BEGIN
  SELECT c.environment_id, c.as2_id INTO chosen
    FROM api.as2_certificates c JOIN api.environments e ON e.id = c.environment_id
    WHERE c.id = p_id AND e.key = p_environment;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('as2-certificate/' || chosen.environment_id || '/' || chosen.as2_id, 0));
  IF NOT EXISTS (SELECT FROM api.as2_certificates c WHERE c.id = p_id AND c.state <> 'current') THEN
    RETURN false;
  END IF;
  UPDATE api.as2_certificates c
    SET state = CASE WHEN c.id = p_id THEN 'current' ELSE 'previous' END, updated_at = now()
    WHERE c.environment_id = chosen.environment_id AND c.as2_id = chosen.as2_id;
  RETURN true;
END
$$;

-- Removes a certificate: 'removed', 'missing', or 'current' when another one of the identifier would stay
-- without a current one. One at a time with the two above, or an identifier could end without any.
CREATE FUNCTION api.delete_as2_certificate(p_environment text, p_id bigint) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  chosen record;
BEGIN
  SELECT c.environment_id, c.as2_id INTO chosen
    FROM api.as2_certificates c JOIN api.environments e ON e.id = c.environment_id
    WHERE c.id = p_id AND e.key = p_environment;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('as2-certificate/' || chosen.environment_id || '/' || chosen.as2_id, 0));
  IF EXISTS (SELECT FROM api.as2_certificates c WHERE c.id = p_id AND c.state = 'current')
    AND EXISTS (SELECT FROM api.as2_certificates c WHERE c.environment_id = chosen.environment_id
      AND c.as2_id = chosen.as2_id AND c.id <> p_id) THEN
    RETURN 'current';
  END IF;
  DELETE FROM api.as2_certificates c WHERE c.id = p_id;
  RETURN CASE WHEN FOUND THEN 'removed' ELSE 'missing' END;
END
$$;

REVOKE ALL ON FUNCTION
  api.add_as2_certificate(text, text, text, text, text, text, text, timestamptz, timestamptz, text),
  api.promote_as2_certificate(text, bigint),
  api.delete_as2_certificate(text, bigint)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  api.add_as2_certificate(text, text, text, text, text, text, text, timestamptz, timestamptz, text),
  api.promote_as2_certificate(text, bigint),
  api.delete_as2_certificate(text, bigint)
  TO libredi_api;

-- What the connectors give the gateway.

-- Changes with anything the gateway is given: the connectors ask for it every few seconds, and read the
-- rest only when it changed. A digest of the content, not of the dates of the rows: those come from the
-- clocks of the replicas of the api, which need not agree.
CREATE FUNCTION connectors.as2_revision() RETURNS text
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT encode(sha256(convert_to(concat(
    (SELECT json_agg(json_build_array(e.id, e.environment_id, e.name, e.partner_id, e.enabled, p.active, e.settings)
        ORDER BY e.id)
      FROM api.endpoints e LEFT JOIN api.partners p ON p.id = e.partner_id WHERE e.kind = 'as2'),
    (SELECT json_agg(json_build_array(c.id, c.environment_id, c.as2_id, c.state, c.fingerprint, c.ours) ORDER BY c.id)
      FROM api.as2_certificates c)), 'UTF8')), 'hex')
$$;

-- The AS2 endpoints. One that is disabled, or whose partner is, exchanges nothing more; it is listed
-- all the same, for the files the gateway had acknowledged before.
CREATE FUNCTION connectors.as2_endpoints()
RETURNS TABLE (id bigint, environment text, name text, partner_id bigint, active boolean, settings jsonb)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT e.id, v.key, e.name, e.partner_id, e.enabled AND coalesce(p.active, true), e.settings
  FROM api.endpoints e
  JOIN api.environments v ON v.id = e.environment_id
  LEFT JOIN api.partners p ON p.id = e.partner_id
  WHERE e.kind = 'as2'
  ORDER BY e.id
$$;

-- The certificates, with our private keys as they are sealed.
CREATE FUNCTION connectors.as2_certificates()
RETURNS TABLE (environment text, as2_id text, state text, certificate text, sealed_key text)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT v.key, c.as2_id, c.state, c.certificate, c.sealed_key
  FROM api.as2_certificates c JOIN api.environments v ON v.id = c.environment_id
  ORDER BY c.id
$$;

-- Our keys sealed to another sealing key than the current one, after a rotation.
CREATE FUNCTION connectors.as2_keys_to_rewrap(p_current_key text)
RETURNS TABLE (id bigint, environment text, fingerprint text, sealed_key text)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.id, v.key, c.fingerprint, c.sealed_key
  FROM api.as2_certificates c JOIN api.environments v ON v.id = c.environment_id
  WHERE c.key_id <> p_current_key
  ORDER BY c.id
$$;

-- Replaces a sealed key by the same key sealed to the current sealing key, if it is still the value
-- that was read. It changes nothing the gateway sees: updated_at stays.
CREATE FUNCTION connectors.rewrap_as2_key(p_id bigint, p_old text, p_new text) RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH changed AS (
    UPDATE api.as2_certificates c SET sealed_key = p_new
    WHERE c.id = p_id AND c.sealed_key = p_old AND p_new IS NOT NULL
    RETURNING 1
  )
  SELECT EXISTS (SELECT FROM changed)
$$;

REVOKE ALL ON FUNCTION
  connectors.as2_revision(),
  connectors.as2_endpoints(),
  connectors.as2_certificates(),
  connectors.as2_keys_to_rewrap(text),
  connectors.rewrap_as2_key(bigint, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  connectors.as2_revision(),
  connectors.as2_endpoints(),
  connectors.as2_certificates(),
  connectors.as2_keys_to_rewrap(text),
  connectors.rewrap_as2_key(bigint, text, text)
  TO libredi_connectors;

-- What the partner answered to a file delivered over AS2, as the connectors report it: its
-- Message-ID, its disposition and its MIC. Null for every other transport.
ALTER TABLE api.output_files ADD COLUMN receipt jsonb;
-- NOT VALID: the rows before this one have none, and need not be read to know it.
ALTER TABLE api.output_files ADD CONSTRAINT output_files_receipt_check
  CHECK (jsonb_typeof(receipt) = 'object' AND length(receipt::text) <= 4096) NOT VALID;

-- Keeps the receipt of a file of the current output; the first one stays. Nothing for a file that is
-- not one of its files, such as a CONTRL sent back.
CREATE FUNCTION api.worker_record_receipt(p_message_id uuid, p_sha256 text, p_receipt jsonb)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE api.output_files f SET receipt = p_receipt
  WHERE f.output_id = (SELECT o.id FROM api.outputs o WHERE o.message_id = p_message_id
      ORDER BY o.version DESC LIMIT 1)
    AND f.sha256 = decode(p_sha256, 'hex') AND f.receipt IS NULL
$$;
REVOKE ALL ON FUNCTION api.worker_record_receipt(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_record_receipt(uuid, text, jsonb) TO libredi_worker;
