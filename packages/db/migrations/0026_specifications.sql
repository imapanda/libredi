-- A partner's specification and sample files, taken in to draft a flow in a test environment
-- (#143, ADR 8). They are tenant data, kept as the messages and files of the environment are:
--
-- - as given, not sealed: since #509 the api holds no key that opens what it seals, and these
--   are read back through the api. What protects them is what protects the partner's messages and
--   archived files: the api's roles and environments, the roles of the database (only the api
--   reads this table), the encrypted backups, and the audit log of every read
--   (docs/threat-model.md);
-- - per environment, and refused in production by the api and, behind it, by a trigger;
-- - read back only by the api, for the caller's own assistant through its routes and the MCP
--   server, never sent anywhere else;
-- - deleted for good on request: the row goes, and its bytes with it. It also goes with its
--   partner; the api never deletes a partner, so that only happens by hand, as the owner. The
--   retention of messages (0021) does not reach them: they stay until they are deleted.
--
-- The trigger checks an insert: an environment made a production one later, by hand as the
-- owner (the api cannot), keeps what it had; delete them first.

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.specifications (
  id uuid PRIMARY KEY,
  environment_id smallint NOT NULL REFERENCES api.environments,
  -- The partner it is about, when the caller says; it goes with the partner.
  partner_id bigint,
  kind text NOT NULL CHECK (kind IN ('specification', 'sample')),
  -- Chosen by the caller: shown in lists, never a path.
  name text NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9._ -]{0,199}$'),
  -- 4 MiB for a specification's text, 1 MiB for a sample (the api checks which).
  size integer NOT NULL CHECK (size BETWEEN 1 AND 4194304),
  -- Of the content, so that the same file taken in again is recognised.
  sha256 bytea NOT NULL CHECK (length(sha256) = 32),
  -- The file as the caller gave it: its size and its SHA-256 are those above.
  content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (length(content) = size AND sha256(content) = sha256),
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id)
    ON DELETE CASCADE,
  UNIQUE (environment_id, kind, name)
);
CREATE INDEX ON api.specifications (environment_id, created_at);
CREATE INDEX ON api.specifications (partner_id);

GRANT SELECT, INSERT, DELETE ON api.specifications TO libredi_api;

-- A second barrier behind the routes of the api: a test environment only.
CREATE FUNCTION api.specifications_in_test_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (SELECT e.is_production FROM api.environments e WHERE e.id = NEW.environment_id) THEN
    RAISE EXCEPTION 'specifications are kept in a test environment only'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION api.specifications_in_test_only() FROM PUBLIC;
CREATE TRIGGER specifications_in_test_only BEFORE INSERT ON api.specifications
  FOR EACH ROW EXECUTE FUNCTION api.specifications_in_test_only();
