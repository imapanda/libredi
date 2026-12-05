-- A consumer is woken as soon as a job arrives, instead of waiting for its next poll: pgmq
-- notifies `pgmq.q_<queue>.INSERT` on each job sent (enable_notify_insert, a trigger on the queue
-- table), and the worker listens on a connection of its own. Polling stays, less often, as the
-- fallback when that connection is lost.
--
-- At most one notification per queue every 100 ms: under load, every listening worker is woken
-- by each notification, and a notification per job woke them all for each job. A job sent within
-- the 100 ms after a notification sends none: a worker woken by a notification reads its queue
-- once more 100 ms after it found it empty (Wakeup in the worker), so that job waits 100 ms at
-- most. The trigger updates one row of pgmq.notify_insert_throttle, an UNLOGGED table (no WAL),
-- with the rights of the role that sends: the services that send jobs need that row. pgmq.notify_insert_throttle belongs to the role that installed pgmq,
-- which runs the migrations: the grant comes before the owner's part.

GRANT SELECT, UPDATE ON pgmq.notify_insert_throttle TO libredi_api, libredi_worker, libredi_connectors;

SET LOCAL ROLE libredi_owner;

SELECT pgmq.enable_notify_insert(queue, 100)
FROM unnest(ARRAY['messages', 'worker_events', 'connectors_deliver']) AS queue;
