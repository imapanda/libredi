-- A consumer is woken as soon as a job arrives, instead of waiting for its next poll: pgmq
-- notifies `pgmq.q_<queue>.INSERT` on each job sent (enable_notify_insert, a trigger on the queue
-- table), and the worker listens on a connection of its own. Polling stays, less often, as the
-- fallback when that connection is lost.
--
-- No throttling (0 ms): a throttled insert sends no notification, and its job would wait for the
-- next poll. The trigger then updates one row of pgmq.notify_insert_throttle per job sent, an
-- UNLOGGED table: no WAL. It runs with the rights of the role that sends, so the services that
-- send jobs need that row. pgmq.notify_insert_throttle belongs to the role that installed pgmq,
-- which runs the migrations: the grant comes before the owner's part.

GRANT SELECT, UPDATE ON pgmq.notify_insert_throttle TO libredi_api, libredi_worker, libredi_connectors;

SET LOCAL ROLE libredi_owner;

SELECT pgmq.enable_notify_insert(queue, 0)
FROM unnest(ARRAY['messages', 'worker_events', 'connectors_deliver']) AS queue;
