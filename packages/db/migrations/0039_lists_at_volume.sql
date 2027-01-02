-- The lists of the api at the volume of a year of production: 2 million messages, and an entry of
-- the audit log for each file received (docs/performance.md, "The database at a year of
-- production"). GET /messages and GET /audit read a whole table as soon as what they looked for was
-- rare: a partner or an environment with little traffic, a state almost no message is in, a word of
-- a file name, an action nobody did lately.
--
-- Building an index keeps the writers of its table out meanwhile. The services are stopped while
-- the migrations run (docs/upgrades.md); each time below is the one of that year, on the limits of
-- compose.yaml.

-- GET /messages?q=: a part of a file name, found by its groups of three letters. As the role that
-- runs the migrations, which may create an extension; its objects are in a schema of their own,
-- where no service creates anything. An administrator may have created either: an extension that is
-- there already stays in its schema, which that role may use and the owner of `api` perhaps not.
-- lint: allow unchecked-sql: a schema for the objects of an extension, which the owner creates
CREATE SCHEMA IF NOT EXISTS extensions AUTHORIZATION libredi_owner;
-- lint: allow unchecked-sql: the trigram operators of the index messages_file_name
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
-- lint: allow unchecked-sql: only for the operator class of the next index
SELECT set_config('search_path', n.nspname, true)
FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
WHERE e.extname = 'pg_trgm';
SET LOCAL lock_timeout = '5s';
-- Each new message writes its entries at once (fastupdate = off): kept for later, they would all be
-- written by one unlucky file, for seconds.
-- lint: allow large-index: 9 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_file_name ON api.messages
  USING gin (file_name gin_trgm_ops) WITH (fastupdate = off);
-- lint: allow unchecked-sql: the end of it
SET LOCAL search_path TO DEFAULT;

SET LOCAL ROLE libredi_owner;

-- GET /messages, newest first by reception: those of an environment, those of one of its partners.
-- The first also does all that the index it replaces did, which stopped at the time.
-- lint: allow large-index: 13 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_received ON api.messages (environment_id, received_at, id);
DROP INDEX api.messages_environment_id_received_at_idx;
-- lint: allow large-index: 13 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_partner ON api.messages (environment_id, partner_id, received_at, id);

-- The messages in a state that few are in. No index has `state`, not even as its condition (0003), or
-- every move of a message would write to every index of the table. A BRIN index would not have that
-- cost, but it only ever adds the states a range of pages has held: once retention frees room in old
-- pages and new messages take it, every range has held them all.
--
-- Failed: a message has an error when it is failed, and only then (@libredi/lifecycle says so, and
-- now the database), which no other move changes. A move to failed that gives none, which
-- api.record_transition takes, gets one that says so, and so do the messages failed that way before.
CREATE FUNCTION api.failed_without_error() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.error := '{"code": "UNKNOWN", "message": "The message failed, and its error was not recorded."}';
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION api.failed_without_error() FROM PUBLIC;
CREATE TRIGGER failed_without_error BEFORE UPDATE OF state ON api.messages
  FOR EACH ROW WHEN (NEW.state = 'failed' AND NEW.error IS NULL)
  EXECUTE FUNCTION api.failed_without_error();
-- lint: allow large-data-change: 0.4 s on 2081612 rows of api.messages, services stopped
UPDATE api.messages SET state = state WHERE state = 'failed' AND error IS NULL;
-- lint: allow one-step-constraint: 0.3 s on 2081612 rows of api.messages, services stopped
ALTER TABLE api.messages ADD CONSTRAINT messages_failed_error
  CHECK ((state = 'failed') = (error IS NOT NULL));
-- lint: allow large-index: 1 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_failed ON api.messages (environment_id, received_at, id)
  WHERE error IS NOT NULL;
-- A duplicate has an original, and only it (0003).
-- lint: allow large-index: 1 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_duplicates ON api.messages (environment_id, received_at, id)
  WHERE duplicate_of IS NOT NULL;

-- In progress: the messages that a step is working on, or left behind, each from its reception until
-- it is delivered, acknowledged, failed or a duplicate. A few rows, whatever the size of
-- api.messages. Written by triggers, whoever moves the message.
CREATE TABLE api.messages_in_progress (
  message_id uuid PRIMARY KEY REFERENCES api.messages ON DELETE CASCADE
);
GRANT SELECT ON api.messages_in_progress TO libredi_api;

CREATE FUNCTION api.track_message_in_progress() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO api.messages_in_progress (message_id) VALUES (NEW.id);
  ELSE
    DELETE FROM api.messages_in_progress p WHERE p.message_id = NEW.id;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.track_message_in_progress() FROM PUBLIC;
-- No move leads back to a step (api.state_moves).
CREATE TRIGGER enters_progress AFTER INSERT ON api.messages
  FOR EACH ROW WHEN (NEW.state IN ('received', 'parsed', 'validated', 'mapped'))
  EXECUTE FUNCTION api.track_message_in_progress();
CREATE TRIGGER leaves_progress AFTER UPDATE OF state ON api.messages
  FOR EACH ROW WHEN (OLD.state IN ('received', 'parsed', 'validated', 'mapped')
    AND NEW.state NOT IN ('received', 'parsed', 'validated', 'mapped'))
  EXECUTE FUNCTION api.track_message_in_progress();
-- lint: allow large-data-change: 0.4 s on 2081612 rows of api.messages, services stopped
INSERT INTO api.messages_in_progress (message_id)
SELECT m.id FROM api.messages m WHERE m.state IN ('received', 'parsed', 'validated', 'mapped');

-- GET /audit, newest first: by action, by token, of one environment, by channel.
-- lint: allow large-index: 7 s on 2494853 rows of api.audit_log, services stopped
CREATE INDEX audit_log_action ON api.audit_log (action, id);
-- lint: allow large-index: 7 s on 2494853 rows of api.audit_log, services stopped
CREATE INDEX audit_log_actor ON api.audit_log (actor, id);
-- lint: allow large-index: 6 s on 2494853 rows of api.audit_log, services stopped
CREATE INDEX audit_log_environment ON api.audit_log (environment_id, id);
-- lint: allow large-index: 6 s on 2494853 rows of api.audit_log, services stopped
CREATE INDEX audit_log_via ON api.audit_log ((details->>'via'), id);
-- Nearly every entry is the api's own: without this, PostgreSQL believes that one in two hundred is,
-- and reads far more to fill a page.
CREATE STATISTICS api.audit_log_recorded_by ON (details->>'recordedBy') FROM api.audit_log;

-- What PostgreSQL knows of the new indexes' expressions, now: on tables this size, it would analyze
-- them by itself only once one row in ten is new.
-- lint: allow unchecked-sql: ANALYZE reads a sample of each table
ANALYZE api.messages, api.messages_in_progress, api.audit_log;
