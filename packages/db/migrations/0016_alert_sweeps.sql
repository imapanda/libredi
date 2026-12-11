-- The alerts of the worker (#420): the scheduled sweeps that find failed, stuck and unacknowledged
-- messages, and the record of the alerts sent, so that each goes once per incident and channel
-- whatever the number of replicas (@libredi/alerts).
--
--   worker_schedules   worker → worker   the jobs of worker.schedules (alerts.sweep)
--
-- Every replica of the worker calls worker.run_due_schedules (0007) now and then; each period of a
-- schedule sends one job to worker_schedules, which one replica takes.

SET LOCAL ROLE libredi_owner;

SELECT pgmq.create(queue) FROM unnest(ARRAY['worker_schedules', 'worker_schedules_dlq']) AS queue;
SELECT api.grant_queue('worker_schedules', 'libredi_worker');

-- One sweep per environment, every minute: test and production never share a job. The first runs
-- as soon as a worker runs.
INSERT INTO worker.schedules (name, queue, job, every, next_run_at)
SELECT 'alerts-' || environment, 'worker_schedules',
  jsonb_build_object('type', 'alerts.sweep', 'version', 1, 'environment', environment),
  interval '1 minute', now()
FROM unnest(ARRAY['test', 'production']) AS environment;

-- An alert of an incident to a channel: `key` is the incident and the channel (@libredi/alerts),
-- `delivery_id` the id of the transport.deliver job that carries it, which the connectors' result
-- names. A sweep claims, sends and records in its transaction: a row is `sent`, or `failed` and
-- tried again after a delay, up to a number of `attempts`. `sending` is the claim of a sweep still
-- running, never seen outside it.
CREATE TABLE worker.alert_sends (
  key text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 4096),
  status text NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
  at timestamptz NOT NULL,
  delivery_id uuid,
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  reason text CHECK (length(reason) <= 2000)
);
CREATE INDEX alert_sends_delivery ON worker.alert_sends (delivery_id) WHERE delivery_id IS NOT NULL;
-- The sweep forgets alerts sent long ago.
CREATE INDEX alert_sends_at ON worker.alert_sends (at);
GRANT SELECT, INSERT, UPDATE, DELETE ON worker.alert_sends TO libredi_worker;

-- The messages of an environment that alert under its settings, received since
-- `p_received_after`: failed (when `p_failed`), in a step of processing since `p_stuck_since` or
-- earlier, delivered and not acknowledged since `p_unacknowledged_since` or earlier (NULL: never).
-- The window keeps the scan on the index (environment_id, received_at). `since` is when each
-- entered its state, `reference` the control reference of its first interchange, `error` why it
-- failed. In the order of their ids, so that sweeps claim their alerts in one order.
CREATE FUNCTION api.worker_alert_messages(
  p_environment text, p_received_after timestamptz, p_failed boolean,
  p_stuck_since timestamptz, p_unacknowledged_since timestamptz
)
RETURNS TABLE (
  id uuid, state text, since timestamptz, partner text, reference text, error jsonb
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, m.state, entered.since, p.name,
    (SELECT i.control_reference FROM api.interchanges i WHERE i.message_id = m.id
      ORDER BY i.position LIMIT 1),
    m.error
  FROM api.messages m
  JOIN api.environments e ON e.id = m.environment_id
  CROSS JOIN LATERAL (
    SELECT coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id),
      m.received_at) AS since
  ) entered
  LEFT JOIN api.partners p ON p.id = m.partner_id
  WHERE e.key = p_environment
    AND m.received_at >= p_received_after
    AND m.state IN ('received', 'parsed', 'validated', 'mapped', 'delivered', 'failed')
    AND ((m.state = 'failed' AND p_failed)
      OR (m.state IN ('received', 'parsed', 'validated', 'mapped') AND entered.since <= p_stuck_since)
      OR (m.state = 'delivered' AND entered.since <= p_unacknowledged_since))
  ORDER BY m.id
$$;
REVOKE ALL ON FUNCTION api.worker_alert_messages(text, timestamptz, boolean, timestamptz, timestamptz)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_alert_messages(text, timestamptz, boolean, timestamptz, timestamptz)
  TO libredi_worker;
