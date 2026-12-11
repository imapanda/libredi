-- The secrets of the endpoints, sealed (#397): passwords, private keys and webhook secrets. The api
-- seals what an admin enters (packages/secrets, contracts/secrets) for the context
-- `endpoint:<endpoint id>:<field>`; the connectors open a value when they connect. Nothing else
-- reads them:
--
-- - The api writes a value through api.put_endpoint_secret and may delete one. It reads which
--   fields are set, under which master key and since when, never the sealed value: a flaw of the
--   api that reads its tables does not reach the values, even sealed.
-- - The connectors read one value, and rewrap the values under an old master key after a rotation,
--   through the functions of their own schema; they read nothing else of the api's schema.
-- - The master keys are never in the database: a dump opens nothing.

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.endpoint_secrets (
  endpoint_id bigint NOT NULL REFERENCES api.endpoints ON DELETE CASCADE,
  -- The setting the secret fills, such as password, privateKey or secret.
  field text NOT NULL CHECK (field ~ '^[a-z][a-zA-Z0-9-]{0,31}$'),
  -- lsec1.<key id>.<wrapped data key: 60 bytes>.<sealed data: 28 bytes and more>, base64url.
  sealed text NOT NULL CHECK (length(sealed) <= 32768
    AND sealed ~ '^lsec1\.[a-z0-9][a-z0-9-]{0,31}\.[A-Za-z0-9_-]{80}\.[A-Za-z0-9_-]{38,}$'),
  -- The master key that wraps it, for the rewrap after a rotation.
  key_id text NOT NULL GENERATED ALWAYS AS (split_part(sealed, '.', 2)) STORED,
  -- When an admin last set it; a rewrap does not change it.
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (endpoint_id, field)
);
CREATE INDEX ON api.endpoint_secrets (key_id);

GRANT SELECT (endpoint_id, field, key_id, updated_at), DELETE ON api.endpoint_secrets
  TO libredi_api;

-- Sets the secret of a field of an endpoint, or replaces it. An upsert reads the row it replaces,
-- which the api may not: hence a function.
CREATE FUNCTION api.put_endpoint_secret(p_endpoint_id bigint, p_field text, p_sealed text)
RETURNS TABLE (key_id text, updated_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO api.endpoint_secrets AS s (endpoint_id, field, sealed)
  VALUES (p_endpoint_id, p_field, p_sealed)
  ON CONFLICT (endpoint_id, field) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = now()
  RETURNING s.key_id, s.updated_at
$$;
REVOKE ALL ON FUNCTION api.put_endpoint_secret(bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.put_endpoint_secret(bigint, text, text) TO libredi_api;

-- The sealed secret of a field of an endpoint, or null.
CREATE FUNCTION connectors.endpoint_secret(p_endpoint_id bigint, p_field text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.sealed FROM api.endpoint_secrets s
  WHERE s.endpoint_id = p_endpoint_id AND s.field = p_field
$$;

-- The values sealed under another master key than the current one, after a rotation.
CREATE FUNCTION connectors.endpoint_secrets_to_rewrap(p_current_key text)
RETURNS TABLE (endpoint_id bigint, field text, sealed text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.endpoint_id, s.field, s.sealed FROM api.endpoint_secrets s
  WHERE s.key_id <> p_current_key
  ORDER BY s.endpoint_id, s.field
$$;

-- Replaces a value by the same secret sealed under the current master key, if it is still the
-- value that was read: an admin who set a new secret meanwhile keeps it. False when it was not.
CREATE FUNCTION connectors.rewrap_endpoint_secret(
  p_endpoint_id bigint, p_field text, p_old text, p_new text
) RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH changed AS (
    UPDATE api.endpoint_secrets s SET sealed = p_new
    WHERE s.endpoint_id = p_endpoint_id AND s.field = p_field AND s.sealed = p_old
    RETURNING 1
  )
  SELECT EXISTS (SELECT FROM changed)
$$;

DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY[
    'endpoint_secret(bigint, text)',
    'endpoint_secrets_to_rewrap(text)',
    'rewrap_endpoint_secret(bigint, text, text, text)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION connectors.%s FROM PUBLIC', name);
    EXECUTE format('GRANT EXECUTE ON FUNCTION connectors.%s TO libredi_connectors', name);
  END LOOP;
END
$$;
