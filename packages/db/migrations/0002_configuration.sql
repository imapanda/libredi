-- Configuration: environments, partners, endpoints, mappings and their versions, flows.
-- Owned by the api service; packages/db/README.md gives the reason for each choice.

SET LOCAL ROLE libredi_owner;

-- `test` and `production` of an instance. Configuration is promoted from one to the other, never
-- edited live in production (docs/architecture.md).
CREATE TABLE api.environments (
  id smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9-]{0,31}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  is_production boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A trading partner in one environment. The test and production partners of one company are two
-- rows: a partner goes from test to production by the promotion of configuration, as endpoints
-- and flows do, which finds the production partner by its name.
CREATE TABLE api.partners (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  environment_id smallint NOT NULL REFERENCES api.environments,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (environment_id, name),
  -- For the composite foreign keys that keep endpoints, flows, counters and messages in the
  -- environment of their partner.
  UNIQUE (id, environment_id)
);

-- How a partner is named in messages: a GLN, a SIRET, an EDIFACT interchange identifier with
-- its qualifier (UNB S002/S003). One identifier names one partner per environment, so that an
-- incoming interchange finds its partner without ambiguity; the test and production partners of
-- one company usually share their identifiers.
CREATE TABLE api.partner_identifiers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  environment_id smallint NOT NULL,
  partner_id bigint NOT NULL,
  scheme text NOT NULL CHECK (scheme IN ('gln', 'siret', 'duns', 'edifact', 'x12', 'other')),
  -- The EDIFACT qualifier (14 for a GLN, ZZ...), empty when the scheme has none.
  qualifier text NOT NULL DEFAULT '' CHECK (length(qualifier) <= 4),
  value text NOT NULL CHECK (length(value) BETWEEN 1 AND 35),
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id)
    ON DELETE CASCADE,
  UNIQUE (environment_id, scheme, qualifier, value)
);
CREATE INDEX ON api.partner_identifiers (partner_id);

-- How bytes travel to or from a partner or the ERP, in one environment. `settings` holds what
-- the kind needs (host, folder, URL...) and never a secret: a secret is named, and kept by the
-- deployment (environment variables, files, a vault).
CREATE TABLE api.endpoints (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  environment_id smallint NOT NULL REFERENCES api.environments,
  -- Null for an endpoint of the ERP; else a partner of the same environment.
  partner_id bigint,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN
    ('sftp-folder', 'sftp-remote', 'ftp-remote', 'as2', 'http-webhook', 'mailbox', 'local-folder')),
  settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id),
  UNIQUE (environment_id, name),
  -- For the composite foreign keys that keep a message in the environment of its endpoint.
  UNIQUE (id, environment_id)
);
CREATE INDEX ON api.endpoints (partner_id);

-- A mapping (contracts/mapping) and its revisions. A revision is a document that never changes
-- once promoted: replaying a message with the revision it used gives the same result.
CREATE TABLE api.mappings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api.mapping_versions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  mapping_id bigint NOT NULL REFERENCES api.mappings,
  version integer NOT NULL CHECK (version >= 1),
  -- The mapping document, as JSON, and the SHA-256 of its canonical text.
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  sha256 bytea NOT NULL CHECK (length(sha256) = 32),
  -- draft: can be edited; promoted: frozen, usable in production; retired: kept for replays.
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'promoted', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  promoted_at timestamptz,
  UNIQUE (mapping_id, version),
  CHECK ((status = 'draft') = (promoted_at IS NULL))
);

-- A promoted revision is frozen: only its status may move on, to retired.
CREATE FUNCTION api.freeze_promoted_mapping() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'draft' AND (
    NEW.document IS DISTINCT FROM OLD.document OR NEW.sha256 IS DISTINCT FROM OLD.sha256
    OR NEW.mapping_id IS DISTINCT FROM OLD.mapping_id OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.status = 'draft'
  ) THEN
    RAISE EXCEPTION 'mapping version % is %: it cannot be changed, create a new version', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER freeze_promoted BEFORE UPDATE ON api.mapping_versions
  FOR EACH ROW EXECUTE FUNCTION api.freeze_promoted_mapping();

-- A flow: partner + direction + message type and version, in one environment, with the rules it
-- applies. Its mapping chain is flow_mappings; the rest of what examples/flows/*/flow.yaml says
-- (the ERP format, the envelope of outbound interchanges) is in `settings`, which issue #228
-- turns into a contract.
CREATE TABLE api.flows (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  environment_id smallint NOT NULL REFERENCES api.environments,
  partner_id bigint NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  syntax text NOT NULL DEFAULT 'edifact' CHECK (syntax IN ('edifact', 'x12')),
  -- ORDERS, D.96A, and the association code of UNH (EAN008), empty when none.
  message_type text NOT NULL CHECK (message_type ~ '^[A-Z0-9]{1,6}$'),
  message_version text NOT NULL CHECK (length(message_version) BETWEEN 1 AND 17),
  association_code text NOT NULL DEFAULT '',
  -- Where an inbound flow reads and an outbound flow writes, and the other side.
  source_endpoint_id bigint,
  destination_endpoint_id bigint,
  validation text NOT NULL DEFAULT 'strict' CHECK (validation IN ('strict', 'lenient')),
  acknowledgement text NOT NULL DEFAULT 'none' CHECK (acknowledgement IN ('none', 'contrl')),
  settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id),
  FOREIGN KEY (source_endpoint_id, environment_id) REFERENCES api.endpoints (id, environment_id),
  FOREIGN KEY (destination_endpoint_id, environment_id) REFERENCES api.endpoints (id, environment_id),
  -- One flow decides what to do with a given message from or to a partner.
  UNIQUE (environment_id, partner_id, direction, message_type, message_version, association_code),
  -- For the composite foreign keys that keep a message in the environment of its flow.
  UNIQUE (id, environment_id)
);
CREATE INDEX ON api.flows (partner_id);

-- The mappings of a flow, in the order they run (as `mappings` in a flow file): the partner
-- mapping first for an inbound flow, last for an outbound one, ERP mappings around it.
CREATE TABLE api.flow_mappings (
  flow_id bigint NOT NULL REFERENCES api.flows ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position >= 1),
  mapping_version_id bigint NOT NULL REFERENCES api.mapping_versions,
  PRIMARY KEY (flow_id, position)
);
CREATE INDEX ON api.flow_mappings (mapping_version_id);

-- The api reads and changes configuration. Deleting is limited to what a person may remove;
-- a partner or an environment is deactivated, not deleted, as messages refer to them.
GRANT SELECT, INSERT, UPDATE ON api.environments, api.partners, api.partner_identifiers,
  api.endpoints, api.mappings, api.mapping_versions, api.flows, api.flow_mappings TO libredi_api;
GRANT DELETE ON api.partner_identifiers, api.flow_mappings TO libredi_api;
