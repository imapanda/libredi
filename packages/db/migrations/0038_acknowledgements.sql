-- What became of each acknowledgement (CONTRL), both ways: the ones Libredi sends for what it
-- receives, which left no trace once handed to the connectors (a delivery that failed told nobody,
-- and the file, in no table, was never removed by retention), and the ones partners send for what
-- it sent. And whether an interchange sent asked for one (#653), so that nobody waits for an
-- acknowledgement that was never asked for.

SET LOCAL ROLE libredi_owner;

-- UNB 0031 of an interchange sent: whether its partner is to answer with a CONTRL. Null when it is
-- not known: an interchange recorded before this migration, or an inbound one. Added without a
-- default, so the table is not rewritten.
ALTER TABLE api.interchanges ADD COLUMN acknowledgement_requested boolean;

-- Since when the CONTRL an interchange asked for is awaited: from the moment its message is
-- `delivered` until it is anything else (acknowledged, or failed: the partner refused it). What is
-- outstanding is read from the index alone, whatever the history: the metrics count it every minute.
-- Of the messages delivered before this migration, it is not known whether they asked: null.
ALTER TABLE api.interchanges ADD COLUMN acknowledgement_awaited_since timestamptz;
-- lint: allow large-index: 0.2 s on 2,000,000 rows of api.interchanges, of which it holds none yet
CREATE INDEX interchanges_acknowledgement_awaited
  ON api.interchanges (environment_id, acknowledgement_awaited_since)
  WHERE acknowledgement_awaited_since IS NOT NULL;

-- Kept with the move, whoever makes it, as the audit entry of a late delivery (0008).
CREATE FUNCTION api.await_acknowledgement() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE api.interchanges i
    SET acknowledgement_awaited_since = CASE WHEN NEW.to_state = 'delivered' THEN NEW.at END
    WHERE i.message_id = NEW.message_id AND i.direction = 'outbound' AND i.acknowledgement_requested;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.await_acknowledgement() FROM PUBLIC;
CREATE TRIGGER await_acknowledgement AFTER INSERT ON api.transitions
  FOR EACH ROW WHEN (NEW.to_state = 'delivered' OR NEW.from_state = 'delivered')
  EXECUTE FUNCTION api.await_acknowledgement();

-- An acknowledgement of an interchange: its file is the one of api.message_files with the same role,
-- so that retention keeps it as long as the message it is about, and removes it then.
CREATE TABLE api.acknowledgements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The message acknowledged: the one received (acknowledgement-sent), or the one sent
  -- (acknowledgement-received).
  message_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('acknowledgement-sent', 'acknowledgement-received')),
  sha256 bytea NOT NULL,
  -- The interchange it answers: its place in the file (from 1), and its control reference as the
  -- CONTRL can write it (an interchange may be refused for its reference).
  position integer NOT NULL CHECK (position >= 1),
  interchange_reference text NOT NULL CHECK (length(interchange_reference) <= 35),
  -- `received`: the partner has the interchange, and says nothing of it yet.
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'partially_rejected', 'rejected', 'received')),
  -- When it was written (sent) or read (received).
  at timestamptz NOT NULL DEFAULT now(),
  -- Sent: the control reference of the CONTRL itself; when the connectors delivered it, or the error
  -- they gave up with ({"code", "message"}). A delivery sent again by hand may still succeed.
  control_reference text CHECK (length(control_reference) BETWEEN 1 AND 14),
  delivered_at timestamptz,
  failed_at timestamptz,
  error jsonb CHECK (error IS NULL OR (jsonb_typeof(error) = 'object' AND octet_length(error::text) <= 16384)),
  -- Received: the message of the CONTRL (null once retention removed it), and whether the message
  -- acknowledged took it: false for the contrary of an answer it had already.
  contrl_message_id uuid REFERENCES api.messages ON DELETE SET NULL,
  applied boolean,
  FOREIGN KEY (message_id, role, sha256)
    REFERENCES api.message_files (message_id, role, sha256) ON DELETE CASCADE,
  CHECK ((failed_at IS NULL) = (error IS NULL)),
  CHECK (delivered_at IS NULL OR failed_at IS NULL),
  CHECK (CASE role
    WHEN 'acknowledgement-sent'
      THEN control_reference IS NOT NULL AND contrl_message_id IS NULL AND applied IS NULL
    ELSE control_reference IS NULL AND delivered_at IS NULL AND failed_at IS NULL
      AND applied IS NOT NULL
  END)
);
-- The acknowledgements of a message, the one a delivery result is about, and the foreign key.
CREATE INDEX ON api.acknowledgements (message_id, role, sha256);
-- An interchange received is answered once: a second answer, which would contradict the first or
-- repeat it under another reference, is refused whatever wrote it.
CREATE UNIQUE INDEX acknowledgements_sent_once ON api.acknowledgements (message_id, position)
  WHERE role = 'acknowledgement-sent';
CREATE UNIQUE INDEX acknowledgements_contrl ON api.acknowledgements (contrl_message_id, message_id)
  WHERE contrl_message_id IS NOT NULL;
-- The few that did not reach their partner.
CREATE INDEX acknowledgements_undelivered ON api.acknowledgements (failed_at)
  WHERE failed_at IS NOT NULL;
GRANT SELECT ON api.acknowledgements TO libredi_api;

-- As in 0009, with whether the interchange asks for a CONTRL. A worker of the previous version gives
-- six arguments during a rolling upgrade: not known, as before.
-- lint: allow contract-step: made again below, and the six arguments of the previous release still
-- call it
DROP FUNCTION api.worker_record_sent(uuid, text, text, text, text, text);
CREATE FUNCTION api.worker_record_sent(
  p_message_id uuid,
  p_sender_id text, p_sender_qualifier text,
  p_recipient_id text, p_recipient_qualifier text,
  p_control_reference text,
  p_acknowledgement_requested boolean DEFAULT NULL
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
    sender_qualifier, recipient_id, recipient_qualifier, control_reference, acknowledgement_requested)
  SELECT m.id, coalesce((SELECT max(i.position) FROM api.interchanges i WHERE i.message_id = m.id), 0) + 1,
    m.environment_id, m.direction, p_sender_id, coalesce(p_sender_qualifier, ''), p_recipient_id,
    coalesce(p_recipient_qualifier, ''), p_control_reference, p_acknowledgement_requested
  FROM api.messages m WHERE m.id = p_message_id AND m.direction = 'outbound'
$$;
REVOKE ALL ON FUNCTION api.worker_record_sent(uuid, text, text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_record_sent(uuid, text, text, text, text, text, boolean)
  TO libredi_worker;

-- The CONTRLs written for an inbound message, in the transaction that hands them to the connectors:
-- {"sha256": hex, "size", "fileName", "position", "interchangeReference", "outcome",
-- "controlReference"}, one for each interchange that asked for one. Called once for a message, in the
-- step that reads it: a retry finds nothing of an attempt that did not commit, and the message moved
-- on by one that did. A second call is a fault, which the unique index refuses.
CREATE FUNCTION api.worker_record_acknowledgements_sent(p_message_id uuid, p_acknowledgements jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM api.messages m WHERE m.id = p_message_id AND m.direction = 'inbound'
  ) THEN
    RAISE EXCEPTION 'no inbound message %', p_message_id USING ERRCODE = 'no_data_found';
  END IF;
  -- In the order of their keys: two messages that recorded the same files would wait for each other.
  INSERT INTO api.archive_objects (sha256, size)
  SELECT decode(a.value ->> 'sha256', 'hex'), (a.value ->> 'size')::bigint
  FROM jsonb_array_elements(p_acknowledgements) AS a
  ORDER BY 1
  ON CONFLICT DO NOTHING;
  INSERT INTO api.message_files (message_id, role, sha256, file_name)
  SELECT p_message_id, 'acknowledgement-sent', decode(a.value ->> 'sha256', 'hex'),
    a.value ->> 'fileName'
  FROM jsonb_array_elements(p_acknowledgements) AS a;
  INSERT INTO api.acknowledgements (message_id, role, sha256, position, interchange_reference, outcome,
    control_reference)
  SELECT p_message_id, 'acknowledgement-sent', decode(a.value ->> 'sha256', 'hex'),
    (a.value ->> 'position')::integer, a.value ->> 'interchangeReference', a.value ->> 'outcome',
    a.value ->> 'controlReference'
  FROM jsonb_array_elements(p_acknowledgements) AS a;
END
$$;
REVOKE ALL ON FUNCTION api.worker_record_acknowledgements_sent(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_record_acknowledgements_sent(uuid, jsonb) TO libredi_worker;

-- What the connectors say of the delivery of a CONTRL (transport.result): false when the file is not
-- an acknowledgement of the message. A delivery that succeeds clears an earlier failure (sent again
-- from the dead-letter queue); a failure told late never undoes a delivery.
CREATE FUNCTION api.worker_acknowledgement_result(
  p_message_id uuid, p_sha256 text, p_delivered boolean, p_at timestamptz, p_error jsonb DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE api.acknowledgements a
    SET delivered_at = CASE WHEN p_delivered THEN coalesce(a.delivered_at, p_at) ELSE a.delivered_at END,
      failed_at = CASE WHEN p_delivered OR a.delivered_at IS NOT NULL THEN NULL ELSE p_at END,
      error = CASE WHEN p_delivered OR a.delivered_at IS NOT NULL THEN NULL
        ELSE coalesce(p_error, '{}'::jsonb) END
    WHERE a.message_id = p_message_id AND a.role = 'acknowledgement-sent'
      AND a.sha256 = decode(p_sha256, 'hex');
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION api.worker_acknowledgement_result(uuid, text, boolean, timestamptz, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_acknowledgement_result(uuid, text, boolean, timestamptz, jsonb)
  TO libredi_worker;

-- What the CONTRL of the message `p_contrl_message_id` answers of the outbound messages it was
-- matched with: {"messageId", "outcome", "applied"}, one for each. They are messages sent to the
-- partner of the CONTRL, in its environment: another one is refused.
CREATE FUNCTION api.worker_record_acknowledgements_received(
  p_contrl_message_id uuid, p_acknowledgements jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  recorded integer;
BEGIN
  INSERT INTO api.message_files (message_id, role, sha256, file_name)
  SELECT DISTINCT (a.value ->> 'messageId')::uuid, 'acknowledgement-received', c.file_sha256, c.file_name
  FROM api.messages c, jsonb_array_elements(p_acknowledgements) AS a
  WHERE c.id = p_contrl_message_id AND c.direction = 'inbound'
  ON CONFLICT DO NOTHING;
  INSERT INTO api.acknowledgements (message_id, role, sha256, position, interchange_reference, outcome,
    contrl_message_id, applied)
  SELECT m.id, 'acknowledgement-received', c.file_sha256, i.position, i.control_reference,
    a.value ->> 'outcome', c.id, (a.value ->> 'applied')::boolean
  FROM api.messages c
  CROSS JOIN jsonb_array_elements(p_acknowledgements) AS a
  JOIN api.messages m ON m.id = (a.value ->> 'messageId')::uuid AND m.direction = 'outbound'
    AND m.environment_id = c.environment_id AND m.partner_id = c.partner_id
  JOIN LATERAL (
    SELECT x.position, x.control_reference FROM api.interchanges x WHERE x.message_id = m.id
    ORDER BY x.position DESC LIMIT 1
  ) i ON true
  WHERE c.id = p_contrl_message_id AND c.direction = 'inbound';
  GET DIAGNOSTICS recorded = ROW_COUNT;
  IF recorded <> jsonb_array_length(p_acknowledgements) THEN
    RAISE EXCEPTION 'the CONTRL % answers a message that was not sent to its partner',
      p_contrl_message_id USING ERRCODE = 'invalid_parameter_value';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION api.worker_record_acknowledgements_received(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_record_acknowledgements_received(uuid, jsonb) TO libredi_worker;

-- As in 0021, without the messages whose interchange asked for no CONTRL (#653), and with whether
-- the others did: null when it is not known, and the worker then reads the file sent (#572). The
-- result of the function changes, so it is made again, with the same grants.
-- lint: allow contract-step: made again below with the same arguments, and a column the previous
-- release, which names those it reads, leaves out
DROP FUNCTION api.worker_alert_messages(text, timestamptz, boolean, timestamptz, timestamptz);
CREATE FUNCTION api.worker_alert_messages(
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
  SELECT m.id, m.state, entered.since, p.name,
    (SELECT i.control_reference FROM api.interchanges i WHERE i.message_id = m.id
      ORDER BY i.position LIMIT 1),
    m.error, sent.acknowledgement_requested
  FROM api.messages m
  JOIN api.environments e ON e.id = m.environment_id
  CROSS JOIN LATERAL (
    SELECT coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id),
      m.received_at) AS since
  ) entered
  LEFT JOIN LATERAL (
    SELECT i.acknowledgement_requested FROM api.interchanges i
    WHERE i.message_id = m.id AND m.state = 'delivered' AND m.direction = 'outbound'
    ORDER BY i.position DESC LIMIT 1
  ) sent ON true
  LEFT JOIN api.partners p ON p.id = m.partner_id
  WHERE e.key = p_environment
    AND m.received_at >= p_received_after
    AND m.state IN ('received', 'parsed', 'validated', 'mapped', 'delivered', 'failed')
    AND ((m.state = 'failed' AND p_failed)
      OR (m.state IN ('received', 'parsed', 'validated', 'mapped')
        AND entered.since <= p_stuck_since)
      OR (m.state = 'delivered' AND m.direction = 'outbound'
        AND entered.since <= p_unacknowledged_since
        AND sent.acknowledgement_requested IS NOT FALSE))
  ORDER BY m.id
$$;
REVOKE ALL ON FUNCTION api.worker_alert_messages(text, timestamptz, boolean, timestamptz, timestamptz)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_alert_messages(text, timestamptz, boolean, timestamptz, timestamptz)
  TO libredi_worker;

-- The inbound messages of an environment one of whose CONTRLs did not reach the partner, since
-- `p_failed_after`: the connectors gave the delivery up, and the partner waits for an answer. One row
-- for each message, with the first of its failures.
CREATE FUNCTION api.worker_undelivered_acknowledgements(p_environment text, p_failed_after timestamptz)
RETURNS TABLE (id uuid, state text, since timestamptz, partner text, reference text, error jsonb)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, m.state, a.failed_at, p.name, a.interchange_reference, a.error
  FROM (
    SELECT DISTINCT ON (x.message_id) x.message_id, x.failed_at, x.interchange_reference, x.error
    FROM api.acknowledgements x
    WHERE x.failed_at IS NOT NULL AND x.failed_at >= p_failed_after
    ORDER BY x.message_id, x.failed_at, x.id
  ) a
  JOIN api.messages m ON m.id = a.message_id
  JOIN api.environments e ON e.id = m.environment_id
  LEFT JOIN api.partners p ON p.id = m.partner_id
  WHERE e.key = p_environment
  ORDER BY a.failed_at, m.id
$$;
REVOKE ALL ON FUNCTION api.worker_undelivered_acknowledgements(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_undelivered_acknowledgements(text, timestamptz) TO libredi_worker;
