-- Roles and schemas: one schema and one role per service that uses the database (ADR 10).
--
-- Roles are NOLOGIN groups. A deployment creates the login roles the services connect with and
-- makes each a member of its group (see packages/db/README.md), so that no password is in a
-- migration. Roles belong to the cluster, not the database: they are created only when missing,
-- and two databases of one cluster share them.
--
--   libredi_owner       owns every object of the schemas below. Not a service: migrations run
--                       as it, and the functions that services call run with its rights.
--   libredi_api         the api service: configuration, messages, numbering, audit.
--   libredi_worker      the worker service: its own schema, and the functions of api it calls.
--   libredi_connectors  the connectors service: its own schema.

DO $roles$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['libredi_owner', 'libredi_api', 'libredi_worker', 'libredi_connectors']
  LOOP
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = name) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I NOLOGIN', name);
      EXCEPTION WHEN duplicate_object THEN
        -- Another database of the cluster created it at the same moment.
        NULL;
      END;
    END IF;
  END LOOP;
END
$roles$;

-- The role that runs the migrations can act as the owner.
DO $member$
BEGIN
  IF NOT pg_catalog.pg_has_role(current_user, 'libredi_owner', 'MEMBER') THEN
    EXECUTE format('GRANT libredi_owner TO %I', current_user);
  END IF;
END
$member$;

-- Nobody may create objects in public: an object there would be shared by every service.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA api AUTHORIZATION libredi_owner;
CREATE SCHEMA worker AUTHORIZATION libredi_owner;
CREATE SCHEMA connectors AUTHORIZATION libredi_owner;

GRANT USAGE ON SCHEMA api TO libredi_api;
GRANT USAGE ON SCHEMA worker TO libredi_worker;
GRANT USAGE ON SCHEMA connectors TO libredi_connectors;
-- The worker reaches api only through the functions it is granted (0003, 0004), never its tables.
GRANT USAGE ON SCHEMA api TO libredi_worker;

-- Each service reads and writes the tables of its own schema, those to come included.
ALTER DEFAULT PRIVILEGES FOR ROLE libredi_owner IN SCHEMA worker
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO libredi_worker;
ALTER DEFAULT PRIVILEGES FOR ROLE libredi_owner IN SCHEMA connectors
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO libredi_connectors;

-- The job queue (ADR 10): pgmq, installed in its SQL form by infra/postgres. A job is sent in the
-- same transaction as the state change, so every service that changes state uses the queue.
DO $pgmq$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = 'pgmq') THEN
    RAISE EXCEPTION 'pgmq is not installed in this database: use the image of infra/postgres, or install pgmq first';
  END IF;
END
$pgmq$;
-- Queues are created by migrations, as the owner (pgmq.create makes a table for each queue);
-- the services use them.
GRANT USAGE, CREATE ON SCHEMA pgmq TO libredi_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgmq TO libredi_owner;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA pgmq TO libredi_owner;
GRANT USAGE ON SCHEMA pgmq TO libredi_api, libredi_worker, libredi_connectors;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgmq TO libredi_api, libredi_worker, libredi_connectors;
GRANT SELECT ON ALL TABLES IN SCHEMA pgmq TO libredi_api, libredi_worker, libredi_connectors;
ALTER DEFAULT PRIVILEGES FOR ROLE libredi_owner IN SCHEMA pgmq
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO libredi_api, libredi_worker, libredi_connectors;
ALTER DEFAULT PRIVILEGES FOR ROLE libredi_owner IN SCHEMA pgmq
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO libredi_api, libredi_worker, libredi_connectors;
