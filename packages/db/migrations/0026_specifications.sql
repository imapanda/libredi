-- A partner's specification and sample files, taken in to draft a flow in a test environment
-- (#143, ADR 8). They are tenant data:
--
-- - sealed at rest by the api (packages/secrets, envelope encryption under the current master key
--   of LIBREDI_MASTER_KEYS) for the context `specification:<id>`, so that a dump of the database,
--   or a sealed value copied to another row, opens nothing;
-- - per environment, and refused in production by the api and, behind it, by a trigger;
-- - read back only by the api, for the caller's own assistant through its routes and the MCP
--   server, never sent anywhere else;
-- - deleted for good on request: the row goes, and its sealed bytes with it. It also goes with its
--   partner; the api never deletes a partner, so that only happens by hand, as the owner.
--
-- Its name, size and SHA-256 stay in clear, for lists and the audit log: a dump tells whether a
-- file of a known SHA-256 is kept, never its content (docs/threat-model.md).

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.specifications (
  id uuid PRIMARY KEY,
  environment_id smallint NOT NULL REFERENCES api.environments,
  -- The partner it is about, when the caller says; it goes with the partner.
  partner_id bigint,
  kind text NOT NULL CHECK (kind IN ('specification', 'sample')),
  -- Chosen by the caller: shown in lists, never a path.
  name text NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9._ -]{0,199}$'),
  -- Of the content, before sealing: 4 MiB for a specification's text, 1 MiB for a sample.
  size integer NOT NULL CHECK (size BETWEEN 1 AND 4194304),
  -- Of the content, so that the same file taken in again is recognised.
  sha256 bytea NOT NULL CHECK (length(sha256) = 32),
  -- lsec1.<key id>.<wrapped data key>.<sealed data>, base64url: the content, sealed.
  sealed text NOT NULL CHECK (length(sealed) <= 6000000 AND sealed ~ '^lsec1\.[a-z0-9][a-z0-9-]{0,31}\.'),
  -- The master key that wraps it. Nothing rewraps these: before an old key is removed, those
  -- under it are deleted or taken in again (docs/operations.md, rotation).
  key_id text NOT NULL GENERATED ALWAYS AS (split_part(sealed, '.', 2)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id)
    ON DELETE CASCADE,
  UNIQUE (environment_id, kind, name)
);
CREATE INDEX ON api.specifications (environment_id, created_at);
CREATE INDEX ON api.specifications (partner_id);
CREATE INDEX ON api.specifications (key_id);

GRANT SELECT, INSERT, DELETE ON api.specifications TO libredi_api;

-- A second barrier behind the routes of the api: a test environment only.
CREATE FUNCTION api.specifications_in_test_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT e.is_production FROM api.environments e WHERE e.id = NEW.environment_id) THEN
    RAISE EXCEPTION 'specifications are kept in a test environment only'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER specifications_in_test_only BEFORE INSERT ON api.specifications
  FOR EACH ROW EXECUTE FUNCTION api.specifications_in_test_only();
