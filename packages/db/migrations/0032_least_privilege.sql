-- Each role may do what its service does, and nothing else (#558, ADR 10 section 5):
--
-- - No service calls api.record_transition, api.allocate_reference, api.record_output,
--   api.record_delivery or api.move_and_enqueue itself: the worker goes through api.try_transition,
--   api.allocate_flow_reference and api.worker_record_output, which run as their owner, and the api
--   through none. A flaw of the api could otherwise move messages (failed to delivered), leave a
--   gap in a partner's numbering or record outputs.
-- - A service that only sends to a queue may send to it, and nothing more: insert a job (its
--   message, when it is visible, its headers) and get its id. It no longer reads, delays, changes
--   or deletes the jobs of the service that consumes the queue, nor its dead-letter queue, and it
--   cannot choose the id, the reads or the dates of a job. The api sends to messages, the
--   connectors to worker_events, the worker to connectors_deliver.
-- - The trigger that wakes a consumer (0013) updates last_notified_at of its queue's row, with the
--   rights of the role that sends: that column only, so that no service sets the throttle interval
--   of another's queue. A column is granted on every row: a service can still move when another's
--   queue was last notified, which delays its wake-ups, not its jobs (the consumer also polls).

-- pgmq.notify_insert_throttle belongs to the role that installed pgmq, which runs the migrations:
-- this part comes before the owner's (as in 0013).
REVOKE UPDATE ON pgmq.notify_insert_throttle FROM libredi_api, libredi_worker, libredi_connectors;
GRANT UPDATE (last_notified_at) ON pgmq.notify_insert_throttle
  TO libredi_api, libredi_worker, libredi_connectors;
-- A REVOKE by another role than the one that granted only warns: stop rather than go on wider,
-- or without the column the trigger of every send writes.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['libredi_api', 'libredi_worker', 'libredi_connectors'] LOOP
    IF has_table_privilege(r, 'pgmq.notify_insert_throttle', 'UPDATE')
      OR NOT has_column_privilege(r, 'pgmq.notify_insert_throttle', 'last_notified_at', 'UPDATE')
    THEN
      RAISE EXCEPTION 'pgmq.notify_insert_throttle: run the migrations as the role that installed pgmq';
    END IF;
  END LOOP;
END
$$;

SET LOCAL ROLE libredi_owner;

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'api' AND p.proname IN
      ('record_transition', 'allocate_reference', 'record_output', 'record_delivery',
        'move_and_enqueue')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM libredi_api, libredi_worker', f);
  END LOOP;
END
$$;

-- Gives a service that only sends to a queue what sending takes, and takes back what
-- api.grant_queue gave it: the queue, its archive and its dead-letter queue. Run by migrations,
-- as the owner. It runs with the rights of its caller (not SECURITY DEFINER): a role that does
-- not own the queues could not grant them, even if it could call it.
CREATE FUNCTION api.grant_send(p_queue text, p_role text) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  q text := 'q_' || p_queue;
  t text;
BEGIN
  IF p_role NOT IN ('libredi_api', 'libredi_worker', 'libredi_connectors') THEN
    RAISE EXCEPTION '% is not the role of a service', p_role;
  END IF;
  EXECUTE format('REVOKE ALL ON pgmq.%I, pgmq.%I FROM %I', q, 'a_' || p_queue, p_role);
  EXECUTE format('REVOKE ALL ON SEQUENCE pgmq.%I FROM %I', q || '_msg_id_seq', p_role);
  IF to_regclass(format('pgmq.%I', q || '_dlq')) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON pgmq.%I, pgmq.%I FROM %I',
      q || '_dlq', 'a_' || p_queue || '_dlq', p_role);
    EXECUTE format('REVOKE ALL ON SEQUENCE pgmq.%I FROM %I', q || '_dlq_msg_id_seq', p_role);
  END IF;
  -- pgmq.send (and send_batch) inserts these three columns and returns the id. The id comes from
  -- an identity column, which takes no right on its sequence.
  EXECUTE format('GRANT INSERT (vt, message, headers), SELECT (msg_id) ON pgmq.%I TO %I', q, p_role);
  -- A REVOKE by another role than the one that granted only warns: stop rather than go on wider.
  -- Nothing is left but these columns: no right on the table, its archive, the dead-letter queue
  -- and its archive, nor on their sequences.
  IF has_table_privilege(p_role, format('pgmq.%I', q),
      'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
    RAISE EXCEPTION '% still has more than sending on %: run grant_send as the owner', p_role, p_queue;
  END IF;
  FOREACH t IN ARRAY ARRAY['a_' || p_queue, q || '_dlq', 'a_' || p_queue || '_dlq'] LOOP
    IF to_regclass(format('pgmq.%I', t)) IS NOT NULL AND (
      has_any_column_privilege(p_role, format('pgmq.%I', t), 'SELECT, INSERT, UPDATE, REFERENCES')
      OR has_table_privilege(p_role, format('pgmq.%I', t), 'DELETE, TRUNCATE, TRIGGER')) THEN
      RAISE EXCEPTION '% still has rights on pgmq.%: run grant_send as the owner', p_role, t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY[q || '_msg_id_seq', q || '_dlq_msg_id_seq'] LOOP
    IF to_regclass(format('pgmq.%I', t)) IS NOT NULL
      AND has_sequence_privilege(p_role, format('pgmq.%I', t), 'USAGE, SELECT, UPDATE') THEN
      RAISE EXCEPTION '% still has rights on the sequence pgmq.%: run grant_send as the owner',
        p_role, t;
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION api.grant_send(text, text) FROM PUBLIC;

SELECT api.grant_send(queue, role)
FROM (VALUES
  ('messages', 'libredi_api'),
  ('worker_events', 'libredi_connectors'),
  ('connectors_deliver', 'libredi_worker')
) AS senders(queue, role);
