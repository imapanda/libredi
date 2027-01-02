-- The queues at volume: a job is taken without going through the others, in turn between partners,
-- and a service that sends one does not wait for the others that send.
--
-- - Taking a job (packages/queue/src/claims.ts, and the same statement in the connectors) walks one
--   of two indexes, by group (a partner, an endpoint: pgmq's own header x-pgmq-group) then by the
--   moment the job is ready: the jobs never read, and those read before. They replace pgmq's index
--   on vt: a job is in one of the two, so each change of a job writes as many entries as before.
--   pgmq.read, which a service of the release before still calls during an upgrade, works without
--   it: it reads by id.
-- - A queue table is rewritten whole every few minutes under load. Autovacuum waits for a fifth of a
--   table to be dead before it cleans it: with a million jobs waiting, that is 200,000 rows gone
--   that every claim goes past. It now starts at 1,000, whatever waits, and always cleans the
--   indexes, which it skips by default while few pages have dead rows.
-- - pgmq's trigger that wakes the consumers (0013) updated the one row of its queue in
--   pgmq.notify_insert_throttle at the first job sent, and kept it locked until its transaction
--   ended: every other service that sent to that queue waited for it, each in its turn, and two
--   jobs that took this row and another lock in a different order could end in a deadlock (#699).
--   The trigger below does it at the end of the transaction, and never waits: when the row is
--   locked, the transaction that holds it is committing its own notification, and the consumers
--   read the queue once more 100 ms after it (Wakeup in the worker). A job whose transaction takes
--   longer than that to commit waits for their next poll, 10 s at most, as a job sent within the
--   100 ms of a notification did before.
-- - That table is UNLOGGED: a crash of PostgreSQL empties it, and pgmq then notified no one, ever
--   (#699). The trigger puts the row of its queue back.

-- The trigger has the rights of its owner: the services have nothing left to write there. The table
-- belongs to the role that installed pgmq, which runs the migrations.
-- lint: allow contract-step: no service wrote this column itself, only pgmq's trigger with its rights, and the trigger below replaces it in this transaction
REVOKE UPDATE (last_notified_at) ON pgmq.notify_insert_throttle
  FROM libredi_api, libredi_worker, libredi_connectors;

SET LOCAL ROLE libredi_owner;

-- Makes a queue ready for its consumers' claims. For the migrations that create queues, as the
-- owner, after pgmq.create; not for a dead-letter queue, which no consumer claims from.
CREATE FUNCTION api.prepare_queue(p_queue text) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  q text := 'q_' || p_queue;
BEGIN
  EXECUTE format($sql$CREATE INDEX IF NOT EXISTS %I
    ON pgmq.%I ((coalesce(headers->>'x-pgmq-group', '') COLLATE "C"), vt) WHERE last_read_at IS NULL$sql$,
    q || '_fresh_idx', q);
  EXECUTE format($sql$CREATE INDEX IF NOT EXISTS %I
    ON pgmq.%I ((coalesce(headers->>'x-pgmq-group', '') COLLATE "C"), vt) WHERE last_read_at IS NOT NULL$sql$,
    q || '_read_idx', q);
  EXECUTE format('DROP INDEX IF EXISTS pgmq.%I', q || '_vt_idx');
  EXECUTE format('ALTER TABLE pgmq.%I SET (autovacuum_vacuum_scale_factor = 0,
    autovacuum_vacuum_threshold = 1000, vacuum_index_cleanup = on)', q);
END
$$;
REVOKE ALL ON FUNCTION api.prepare_queue FROM PUBLIC;

-- lint: allow unchecked-sql: two partial indexes, a drop of pgmq's own index and three storage
-- parameters per queue, as the function above says. Measured on a queue table, all five being alike:
-- 0.3 s on 1,000,000 rows of pgmq.q_messages,
-- 0.3 s on 1,000,000 rows of pgmq.q_worker_events,
-- 0.3 s on 1,000,000 rows of pgmq.q_connectors_deliver,
-- 0.3 s on 1,000,000 rows of pgmq.q_worker_schedules (a few jobs an hour),
-- 0.3 s on 1,000,000 rows of pgmq.q_worker_retention (a few jobs an hour)
SELECT api.prepare_queue(queue)
FROM unnest(ARRAY['messages', 'worker_events', 'connectors_deliver', 'worker_schedules',
  'worker_retention']) AS queue;

-- Wakes the consumers of the queue TG_ARGV[0], at most once per TG_ARGV[1] milliseconds (0013), at
-- the end of the sender's transaction.
CREATE FUNCTION api.notify_queue_listeners() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  done text := 'libredi.told_' || TG_ARGV[0];
BEGIN
  -- Once per transaction, however many jobs it sent: this runs for each of them.
  IF current_setting(done, true) = 'yes' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config(done, 'yes', true);
  PERFORM FROM pgmq.notify_insert_throttle
    WHERE queue_name = TG_ARGV[0]
      AND clock_timestamp() - last_notified_at >= throttle_interval_ms * interval '1 millisecond'
    FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    UPDATE pgmq.notify_insert_throttle SET last_notified_at = clock_timestamp()
      WHERE queue_name = TG_ARGV[0];
  ELSIF EXISTS (SELECT FROM pgmq.notify_insert_throttle WHERE queue_name = TG_ARGV[0]) THEN
    RETURN NULL;
  ELSIF NOT pg_try_advisory_xact_lock(hashtextextended('api.notify_queue_listeners ' || TG_ARGV[0], 0)) THEN
    RETURN NULL; -- another transaction is putting the row back, and notifies
  ELSE
    INSERT INTO pgmq.notify_insert_throttle (queue_name, throttle_interval_ms, last_notified_at)
      VALUES (TG_ARGV[0], TG_ARGV[1]::integer, clock_timestamp())
      ON CONFLICT DO NOTHING;
  END IF;
  PERFORM pg_notify('pgmq.q_' || TG_ARGV[0] || '.INSERT', NULL);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.notify_queue_listeners FROM PUBLIC;

-- The name pgmq gives its trigger, so that pgmq.disable_notify_insert still finds it.
-- lint: allow unchecked-sql: for each of three queues, drops pgmq's trigger and creates the one above under its name, which waits for the transactions that are sending, and reads no row
DO $$
DECLARE
  queue text;
BEGIN
  FOREACH queue IN ARRAY ARRAY['messages', 'worker_events', 'connectors_deliver'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trigger_notify_queue_insert_listeners ON pgmq.%I', 'q_' || queue);
    EXECUTE format('CREATE CONSTRAINT TRIGGER trigger_notify_queue_insert_listeners
      AFTER INSERT ON pgmq.%I DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION api.notify_queue_listeners(%L, 100)', 'q_' || queue, queue);
  END LOOP;
END
$$;
