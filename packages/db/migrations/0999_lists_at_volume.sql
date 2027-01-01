-- The lists of the api at the volume of a year of production: 2 million messages, and an entry of
-- the audit log for each file received (docs/performance.md, "The database at a year of
-- production"). GET /messages and GET /audit read a whole table as soon as what they looked for was
-- rare: a partner or an environment with little traffic, a state almost no message is in, a word of
-- a file name, an action nobody did lately.
--
-- Building an index keeps the writers of its table out meanwhile. The services are stopped while
-- the migrations run (docs/upgrades.md); each time below is the one of that year, on the limits of
-- compose.yaml.

-- Words of a file name are found by their groups of three letters. As the role that runs the
-- migrations, which may create an extension; its objects are in a schema of their own, where no
-- service creates anything.
CREATE SCHEMA extensions AUTHORIZATION libredi_owner;
CREATE EXTENSION pg_trgm WITH SCHEMA extensions;

SET LOCAL ROLE libredi_owner;
SET LOCAL lock_timeout = '5s';

-- GET /messages, newest first by reception: those of an environment, those of one of its partners.
-- The first also does all that the index it replaces did, which stopped at the time.
-- lint: allow large-index: 13 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_received ON api.messages (environment_id, received_at, id);
DROP INDEX api.messages_environment_id_received_at_idx;
-- lint: allow large-index: 13 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_partner ON api.messages (environment_id, partner_id, received_at, id);

-- The messages in a state that few are in: those a step is working on, or left behind. Still no
-- btree has `state` (0003), or every move of a message would write to every index of the table. A
-- BRIN index only notes which states each range of 16 pages has held, and PostgreSQL keeps an update
-- on its page (HOT) when BRIN indexes are all it changes. A range is noted when the table is
-- vacuumed, by which time its messages have reached their last state.
-- lint: allow large-index: 2 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_states ON api.messages
  USING brin (state text_bloom_ops) WITH (pages_per_range = 16);

-- GET /messages?q=: a part of a file name. Each new message writes its entries at once
-- (fastupdate = off): kept for later, they would all be written by one unlucky file, for seconds.
-- lint: allow large-index: 9 s on 2081612 rows of api.messages, services stopped
CREATE INDEX messages_file_name ON api.messages
  USING gin (file_name extensions.gin_trgm_ops) WITH (fastupdate = off);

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
