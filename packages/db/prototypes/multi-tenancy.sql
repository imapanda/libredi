-- PROTOTYPE, NOT A MIGRATION: no number, in no image, applied by no one but the test beside it and
-- the measurements of docs/adr/draft-multi-tenancy.md, which says why each choice is made. It turns a
-- database at migration 0034 into one that several customers could share, for what can be tried
-- without changing the services: the tenants, the policies, and who owns the functions.
--
-- Run in one transaction by the owner of the database.

-- 1. A role for the functions that the services call --------------------------------------------
--
-- PostgreSQL does not apply row-level security to the owner of a table, and the 50 SECURITY DEFINER
-- functions of the services run as libredi_owner, which owns them all: with policies alone, each
-- would be a hole. They move to a role that owns no table. FORCE ROW LEVEL SECURITY would do it too,
-- but the migrations act as libredi_owner: an UPDATE of a later migration would then find no row, and
-- say nothing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'libredi_functions') THEN
    CREATE ROLE libredi_functions NOLOGIN;
  END IF;
  IF NOT pg_has_role(current_user, 'libredi_functions', 'MEMBER') THEN
    EXECUTE format('GRANT libredi_functions TO %I', current_user);
  END IF;
END
$$;
GRANT libredi_functions TO libredi_owner;
GRANT USAGE ON SCHEMA pgmq TO libredi_functions;
GRANT SELECT ON pgmq.meta TO libredi_functions;
GRANT SELECT, UPDATE ON pgmq.notify_insert_throttle TO libredi_functions;

SET LOCAL ROLE libredi_owner;
GRANT USAGE, CREATE ON SCHEMA api, worker, connectors TO libredi_functions;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA api, worker, connectors TO libredi_functions;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA api, worker, connectors TO libredi_functions;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA api, worker, connectors TO libredi_functions;
DO $$
DECLARE
  f regprocedure;
  q text;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosecdef AND n.nspname IN ('api', 'worker', 'connectors')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO libredi_functions', f);
  END LOOP;
  FOR q IN SELECT queue_name FROM pgmq.meta LOOP
    EXECUTE format('GRANT INSERT, SELECT ON pgmq.%I TO libredi_functions', 'q_' || q);
  END LOOP;
END
$$;
REVOKE CREATE ON SCHEMA api, worker, connectors FROM libredi_functions;

-- 2. Tenants, and their environments ------------------------------------------------------------
--
-- A tenant has its own `test` and `production`. environment_id is already in nearly every table, and
-- in the composite foreign keys that keep a message, its partner, its flow and its endpoint together
-- (0002, 0003): it is the key of isolation, and no table needs a second one beside it.
CREATE TABLE api.tenants (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9-]{0,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO api.tenants (key, name) VALUES ('default', 'This installation');

ALTER TABLE api.environments ADD COLUMN tenant_id integer REFERENCES api.tenants;
UPDATE api.environments SET tenant_id = (SELECT id FROM api.tenants WHERE key = 'default');
ALTER TABLE api.environments ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE api.environments DROP CONSTRAINT environments_key_key, ADD UNIQUE (tenant_id, key);

-- What belongs to a customer and to none of its environments.
ALTER TABLE api.mappings ADD COLUMN tenant_id integer REFERENCES api.tenants;
UPDATE api.mappings SET tenant_id = (SELECT id FROM api.tenants WHERE key = 'default');
ALTER TABLE api.mappings ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE api.mappings DROP CONSTRAINT mappings_name_key, ADD UNIQUE (tenant_id, name);
ALTER TABLE api.tokens ADD COLUMN tenant_id integer REFERENCES api.tenants;
UPDATE api.tokens SET tenant_id = (SELECT id FROM api.tenants WHERE key = 'default');
ALTER TABLE api.tokens ALTER COLUMN tenant_id SET NOT NULL;
CREATE INDEX ON api.tokens (tenant_id, created_at DESC, id);

-- 3. Whose turn it is ---------------------------------------------------------------------------
--
-- `libredi.tenant` is set for one transaction (SET LOCAL): a connection given back to the pool keeps
-- nothing of it. Unset, or set to what is no tenant, nothing is visible.
CREATE FUNCTION api.tenant() RETURNS integer
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(current_setting('libredi.tenant', true), '')::integer $$;

-- Owned by libredi_owner, on purpose: it reads the environments whose policy calls it.
CREATE FUNCTION api.tenant_environments() RETURNS smallint[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(array_agg(e.id), '{}') FROM api.environments e WHERE e.tenant_id = api.tenant()
$$;

-- A service enters a tenant by something the database can check, and never by a number it was told:
-- the worker by the message of its job, whatever the job says.
CREATE FUNCTION api.enter_tenant_of_message(p_message_id uuid) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT set_config('libredi.tenant', e.tenant_id::text, true)::integer
  FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
  WHERE m.id = p_message_id
$$;
REVOKE ALL ON FUNCTION api.enter_tenant_of_message(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.enter_tenant_of_message(uuid) TO libredi_worker;

-- 4. The policies -------------------------------------------------------------------------------
--
-- `(SELECT api.tenant_environments())` and not the bare call: PostgreSQL then runs it once for the
-- query, and the index on environment_id can use the result. One policy a table, for every command:
-- permissive policies add up, so a second one could only open what this one closes.
CREATE FUNCTION pg_temp.isolate(p_table regclass, p_rule text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', p_table);
  EXECUTE format('CREATE POLICY tenant ON %s TO libredi_api, libredi_worker, libredi_connectors, libredi_functions USING (%s)',
    p_table, p_rule);
END
$$;
SELECT pg_temp.isolate(t, 'environment_id = ANY ((SELECT api.tenant_environments())::smallint[])')
FROM unnest(ARRAY['api.partners', 'api.partner_identifiers', 'api.endpoints', 'api.flows',
  'api.messages', 'api.interchanges', 'api.reference_counters', 'api.audit_log',
  'api.alert_acknowledgements', 'api.specifications', 'api.retention_floors', 'api.alert_settings',
  'api.alert_tests']::regclass[]) AS t;
SELECT pg_temp.isolate(t, 'tenant_id = (SELECT api.tenant())')
FROM unnest(ARRAY['api.environments', 'api.mappings', 'api.tokens']::regclass[]) AS t;
SELECT pg_temp.isolate('api.tenants', 'id = (SELECT api.tenant())');
-- The rows that hang from another: as visible as it is. The policy of the parent applies inside.
SELECT pg_temp.isolate(t, 'EXISTS (SELECT FROM api.messages m WHERE m.id = message_id)')
FROM unnest(ARRAY['api.documents', 'api.transitions', 'api.outputs', 'api.message_files']::regclass[]) AS t;
SELECT pg_temp.isolate(t, 'EXISTS (SELECT FROM api.outputs o WHERE o.id = output_id)')
FROM unnest(ARRAY['api.output_files', 'api.deliveries']::regclass[]) AS t;
SELECT pg_temp.isolate('api.flow_mappings', 'EXISTS (SELECT FROM api.flows f WHERE f.id = flow_id)');
SELECT pg_temp.isolate('api.endpoint_secrets', 'EXISTS (SELECT FROM api.endpoints n WHERE n.id = endpoint_id)');
SELECT pg_temp.isolate('api.mapping_versions', 'EXISTS (SELECT FROM api.mappings m WHERE m.id = mapping_id)');

GRANT SELECT ON api.tenants TO libredi_api, libredi_functions;
GRANT EXECUTE ON FUNCTION api.tenant(), api.tenant_environments()
  TO libredi_api, libredi_worker, libredi_connectors, libredi_functions;

-- Not isolated yet, each with what it needs in the ADR: api.archive_objects, worker.schedules,
-- worker.alert_sends, worker.archive_removals, connectors.file_failures, and the queues.
