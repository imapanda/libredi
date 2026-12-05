-- The queues between the services (ADR 10), each with its dead-letter queue (`<queue>_dlq`), and
-- who may use them. A service gets a queue's tables through api.grant_queue, which the fenced
-- statements of @libredi/queue need.
--
--   messages            api → worker        the steps of a message (message.parse, map, render,
--                                            contrl.receive)
--   worker_events       connectors → worker  the results of deliveries (transport.result)
--   connectors_deliver  worker → connectors  the files to send (transport.deliver)

SET LOCAL ROLE libredi_owner;

SELECT pgmq.create(queue)
FROM unnest(ARRAY['messages', 'messages_dlq', 'worker_events', 'worker_events_dlq',
  'connectors_deliver', 'connectors_deliver_dlq']) AS queue;

SELECT api.grant_queue(queue, role)
FROM (VALUES
  ('messages', 'libredi_api'),
  ('messages', 'libredi_worker'),
  ('worker_events', 'libredi_worker'),
  ('worker_events', 'libredi_connectors'),
  ('connectors_deliver', 'libredi_worker'),
  ('connectors_deliver', 'libredi_connectors')
) AS grants(queue, role);
