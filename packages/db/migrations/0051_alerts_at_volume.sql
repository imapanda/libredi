-- The alerts at volume. Each minute, for each environment, the sweep of the worker read every
-- message of the days it looks back, and the last move of each one sent, to find the few that wait.
-- So did the list of alerts of the console. What it cost grew with the traffic, not with what is
-- wrong. Now each kind of alert starts from the rows that wait:
--
--   failed            the partial index of the failed messages (0039)
--   stuck             api.messages_in_progress (0039)
--   unacknowledged    the partial index of the acknowledgements awaited (0038)
--
-- and the worker and the api read them by one function, where each had its own copy of the rules.

SET LOCAL ROLE libredi_owner;
SET LOCAL lock_timeout = '5s';

-- As in 0038, and also for an interchange that is not known to ask (`acknowledgement_requested` null:
-- a worker of a version before 0038 recorded it), since its message alerts too: the worker then
-- reads the file sent.
CREATE OR REPLACE FUNCTION api.await_acknowledgement() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE api.interchanges i
    SET acknowledgement_awaited_since = CASE WHEN NEW.to_state = 'delivered' THEN NEW.at END
    WHERE i.message_id = NEW.message_id AND i.direction = 'outbound'
      AND i.acknowledgement_requested IS NOT FALSE;
  RETURN NULL;
END
$$;

-- Those delivered before 0038, once, of the days that the alerts look back (9, and one more).
-- lint: allow large-data-change: by the index of the last 10 days: 0.1 s on 473533 rows of api.messages
-- lint: allow large-data-change: those of these messages: 0.1 s on 394083 rows of api.interchanges
-- lint: allow large-data-change: those of these messages: 0.1 s on 1863493 rows of api.transitions
UPDATE api.interchanges i
  SET acknowledgement_awaited_since = (SELECT max(t.at) FROM api.transitions t
    WHERE t.message_id = i.message_id AND t.to_state = 'delivered')
  FROM api.messages m
  WHERE m.id = i.message_id AND i.direction = 'outbound' AND i.acknowledgement_requested IS NULL
    AND m.state = 'delivered' AND m.direction = 'outbound'
    AND m.environment_id = ANY (ARRAY(SELECT e.id FROM api.environments e))
    AND m.received_at >= now() - interval '10 days';

-- The messages of an environment that alert, among those received since `p_received_after`: the
-- failed ones, when `p_failed`; those in a step of processing since `p_stuck_since` or before; those
-- delivered to a partner since `p_unacknowledged_since` or before, whose acknowledgement has not
-- come, and was asked for or is not known to have been. One sent without an interchange waits for
-- none. A null time leaves its kind out. `since` is when the message entered its state. With
-- `p_limit`, the oldest of each kind only: many of one do not hide the others.
CREATE FUNCTION api.alert_messages(
  p_environment text, p_received_after timestamptz, p_failed boolean,
  p_stuck_since timestamptz, p_unacknowledged_since timestamptz, p_limit integer DEFAULT NULL
)
RETURNS TABLE (
  id uuid, state text, since timestamptz, partner text, file_name text, error jsonb,
  acknowledgement_requested boolean
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH asked AS MATERIALIZED (
    SELECT e.id FROM api.environments e WHERE e.key = p_environment
  )
  SELECT w.id, w.state, w.since, p.name, w.file_name, w.error, w.acknowledgement_requested
  FROM (
    (SELECT m.id, m.state, entered.since, m.partner_id, m.file_name, m.error,
      NULL::boolean AS acknowledgement_requested
    FROM api.messages m
    CROSS JOIN LATERAL (
      SELECT coalesce(max(t.at), m.received_at) AS since FROM api.transitions t WHERE t.message_id = m.id
    ) entered
    WHERE p_failed AND m.environment_id = (SELECT asked.id FROM asked)
      AND m.received_at >= p_received_after
      -- The predicate of the index: a failed message has its error (0039).
      AND m.error IS NOT NULL AND m.state = 'failed'
    ORDER BY entered.since, m.id LIMIT p_limit)
    UNION ALL
    (SELECT m.id, m.state, entered.since, m.partner_id, m.file_name, m.error, NULL
    FROM api.messages_in_progress working
    JOIN api.messages m ON m.id = working.message_id
    CROSS JOIN LATERAL (
      SELECT coalesce(max(t.at), m.received_at) AS since FROM api.transitions t WHERE t.message_id = m.id
    ) entered
    WHERE p_stuck_since IS NOT NULL AND m.environment_id = (SELECT asked.id FROM asked)
      AND m.received_at >= p_received_after AND entered.since <= p_stuck_since
      AND m.state IN ('received', 'parsed', 'validated', 'mapped')
    ORDER BY entered.since, m.id LIMIT p_limit)
    UNION ALL
    (SELECT m.id, m.state, i.acknowledgement_awaited_since, m.partner_id, m.file_name, m.error,
      i.acknowledgement_requested
    FROM api.interchanges i
    JOIN api.messages m ON m.id = i.message_id
    WHERE i.environment_id = (SELECT asked.id FROM asked)
      AND i.acknowledgement_awaited_since <= p_unacknowledged_since
      -- It was received before it was delivered, but for an hour: two clocks may say it. Without
      -- this, each sweep would read again all that partners never answered, years of it.
      AND i.acknowledgement_awaited_since >= p_received_after - interval '1 hour'
      AND m.received_at >= p_received_after
      AND m.state = 'delivered' AND m.direction = 'outbound'
      -- Its last interchange, the one its partner has: none after it that asks for nothing, nor
      -- that is awaited itself.
      AND NOT EXISTS (SELECT FROM api.interchanges later
        WHERE later.message_id = i.message_id AND later.position > i.position
          AND (later.acknowledgement_requested IS FALSE OR later.acknowledgement_awaited_since IS NOT NULL))
    ORDER BY i.acknowledgement_awaited_since, m.id LIMIT p_limit)
  ) w
  LEFT JOIN api.partners p ON p.id = w.partner_id
$$;
REVOKE ALL ON FUNCTION api.alert_messages(text, timestamptz, boolean, timestamptz, timestamptz, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.alert_messages(text, timestamptz, boolean, timestamptz, timestamptz, integer)
  TO libredi_api;

-- As in 0038, with the same result.
CREATE OR REPLACE FUNCTION api.worker_alert_messages(
  p_environment text, p_received_after timestamptz, p_failed boolean,
  p_stuck_since timestamptz, p_unacknowledged_since timestamptz
)
RETURNS TABLE (
  id uuid, state text, since timestamptz, partner text, reference text, error jsonb,
  acknowledgement_requested boolean
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.id, a.state, a.since, a.partner,
    (SELECT i.control_reference FROM api.interchanges i WHERE i.message_id = a.id
      ORDER BY i.position LIMIT 1),
    a.error, a.acknowledgement_requested
  FROM api.alert_messages(p_environment, p_received_after, p_failed, p_stuck_since,
    p_unacknowledged_since) a
  ORDER BY a.id
$$;

-- 0038 added the column of the third index to a table that exists: PostgreSQL knows nothing of its
-- values until autovacuum comes, and takes a third of the table for the few that are awaited.
-- lint: allow unchecked-sql: ANALYZE reads a sample of the table
ANALYZE api.interchanges;
