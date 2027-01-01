-- The secrets of the endpoints, sealed to a public key (follow-up of #397). The api seals what an
-- admin enters to the PUBLIC key of a sealing key pair (lsec2, contracts/secrets): it cannot open
-- what it stores, even from a dump or a backup, and only the connectors, which hold the private
-- keys, open a value. The context a value is sealed for names its endpoint's environment too:
-- `endpoint:<environment>:<endpoint id>:<field>`.
--
-- - Only lsec2 values may be stored from now on. Values sealed before (lsec1, under the master
--   keys) stay, unchecked, but no longer open: set them again (docs/operations.md). Never
--   VALIDATE the constraint below while any is left: it would fail.
-- - Not expand-then-contract: the api and the connectors of the same release run together on
--   this schema, and going back before it restores the pre-upgrade backup (docs/upgrades.md).
-- - The connectors read a value with the environment of its endpoint, which is part of the
--   context it opens with. The api, which changes endpoints, can no longer move one to another
--   environment nor rename an environment: what the context binds stays put.

SET LOCAL ROLE libredi_owner;

ALTER TABLE api.endpoint_secrets DROP CONSTRAINT endpoint_secrets_sealed_check;
-- lsec2.<key id>.<ephemeral public key: 32 bytes>.<sealed data: 28 bytes and more>, base64url.
ALTER TABLE api.endpoint_secrets ADD CONSTRAINT endpoint_secrets_sealed_check CHECK (
  length(sealed) <= 32768
  AND sealed ~ '^lsec2\.[a-z0-9][a-z0-9-]{0,31}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{38,}$'
) NOT VALID;
COMMENT ON COLUMN api.endpoint_secrets.key_id IS
  'The sealing key the value is sealed to, for the rewrap after a rotation';

DROP FUNCTION connectors.endpoint_secret(bigint, text);
DROP FUNCTION connectors.endpoint_secrets_to_rewrap(text);

-- The sealed secret of a field of an endpoint, with the key of the endpoint's environment; no
-- row when none is stored.
CREATE FUNCTION connectors.endpoint_secret(p_endpoint_id bigint, p_field text)
RETURNS TABLE (sealed text, environment text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.sealed, v.key
  FROM api.endpoint_secrets s
  JOIN api.endpoints e ON e.id = s.endpoint_id
  JOIN api.environments v ON v.id = e.environment_id
  WHERE s.endpoint_id = p_endpoint_id AND s.field = p_field
$$;

-- The values sealed to another key than the current one, after a rotation, with the key of their
-- endpoint's environment.
CREATE FUNCTION connectors.endpoint_secrets_to_rewrap(p_current_key text)
RETURNS TABLE (endpoint_id bigint, field text, sealed text, environment text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.endpoint_id, s.field, s.sealed, v.key
  FROM api.endpoint_secrets s
  JOIN api.endpoints e ON e.id = s.endpoint_id
  JOIN api.environments v ON v.id = e.environment_id
  -- A value of the former format does not open: it is stored again, never rewrapped.
  WHERE s.key_id <> p_current_key AND s.sealed LIKE 'lsec2.%'
  ORDER BY s.endpoint_id, s.field
$$;

DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['endpoint_secret(bigint, text)', 'endpoint_secrets_to_rewrap(text)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION connectors.%s FROM PUBLIC', name);
    EXECUTE format('GRANT EXECUTE ON FUNCTION connectors.%s TO libredi_connectors', name);
  END LOOP;
END
$$;

-- The api updates what an admin may change of an endpoint, never its environment, and no
-- environment at all (the migrations create them).
REVOKE UPDATE ON api.endpoints, api.environments FROM libredi_api;
GRANT UPDATE (partner_id, name, kind, settings, enabled, updated_at) ON api.endpoints TO libredi_api;
