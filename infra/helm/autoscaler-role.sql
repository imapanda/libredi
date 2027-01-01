-- The login that KEDA counts the waiting jobs with (docs/kubernetes.md, "Autoscaling"): it reads
-- when the jobs of three queues are due, and nothing of what they hold. Run as the owner of the
-- database, once the migrations have run, and again after a restore or to change the password:
--
--   psql "$OWNER_URL" --set=password="$LIBREDI_AUTOSCALER_DB_PASSWORD" --file=infra/helm/autoscaler-role.sql
\set ON_ERROR_STOP on
BEGIN;
SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'libredi_autoscaler') AS missing \gset
\if :missing
CREATE ROLE libredi_autoscaler;
\endif
ALTER ROLE libredi_autoscaler WITH LOGIN CONNECTION LIMIT 8 PASSWORD :'password';
-- A count is short: one that waits must not hold on.
ALTER ROLE libredi_autoscaler SET statement_timeout = '5s';
ALTER ROLE libredi_autoscaler SET default_transaction_read_only = on;
-- The migrations took the right to connect from everyone but the services.
GRANT CONNECT ON DATABASE :"DBNAME" TO libredi_autoscaler;
GRANT USAGE ON SCHEMA pgmq TO libredi_autoscaler;
SET LOCAL ROLE libredi_owner;
GRANT SELECT (vt) ON pgmq.q_messages, pgmq.q_worker_events, pgmq.q_connectors_deliver
  TO libredi_autoscaler;
COMMIT;
