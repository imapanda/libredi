-- What the services need to keep their state in the database rather than in memory: the API
-- tokens of the api (#264), and the functions through which the worker reads and records what
-- its pipeline does (services/worker, src/pipeline/ports.ts). The worker reads and writes no
-- table of api directly (ADR 10): each function does one thing, checks what it is given, and
-- runs with the rights of its owner.

SET LOCAL ROLE libredi_owner;

-- API tokens (#264). Only the SHA-256 of the secret is kept. A token is never deleted: it is
-- revoked, and the date of the first revocation stays.
CREATE TABLE api.tokens (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  role text NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  -- The short-lived token of .env (LIBREDI_ADMIN_TOKEN), not shown in the API.
  bootstrap boolean NOT NULL DEFAULT false,
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX ON api.tokens (created_at DESC, id);
GRANT SELECT, INSERT ON api.tokens TO libredi_api;
GRANT UPDATE (revoked_at) ON api.tokens TO libredi_api;

-- A file of an output is delivered when the connectors say so (transport.result): per file,
-- since an output can have several, each sent on its own.
ALTER TABLE api.output_files ADD COLUMN delivered_at timestamptz;

-- The message as the worker sees it. `since` is when it entered its state; `run_started` when its
-- current run began (its intake, or its last replay), which tells this run's output from an
-- earlier one.
CREATE FUNCTION api.worker_message(p_message_id uuid)
RETURNS TABLE (
  id uuid, environment text, direction text, flow_id bigint, partner_id bigint, state text,
  file_sha256 text, file_name text, since timestamptz, run_started timestamptz
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, e.key, m.direction, m.flow_id, m.partner_id, m.state,
    encode(m.file_sha256, 'hex'), m.file_name,
    coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id), m.received_at),
    coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id AND t.to_state = 'received'), m.received_at)
  FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
  WHERE m.id = p_message_id
$$;

-- The files of the output of the current run of a message, if it has one.
CREATE FUNCTION api.worker_output_files(p_message_id uuid)
RETURNS TABLE (sha256 text, file_name text, delivered boolean)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT encode(f.sha256, 'hex'), f.file_name, f.delivered_at IS NOT NULL
  FROM api.outputs o
  JOIN api.output_files f ON f.output_id = o.id
  CROSS JOIN api.worker_message(p_message_id) w
  WHERE o.message_id = p_message_id AND o.created_at >= w.run_started
    AND o.version = (SELECT max(o2.version) FROM api.outputs o2 WHERE o2.message_id = p_message_id)
  ORDER BY f.file_name
$$;

-- A move that answers false rather than failing when the message is no longer in `p_from`, so
-- that the worker's transaction goes on (an error would abort it). Moves that send a job go
-- through api.move_and_enqueue, as before.
CREATE FUNCTION api.try_transition(
  p_message_id uuid,
  p_from_state text,
  p_to_state text,
  p_component text,
  p_detail jsonb DEFAULT NULL,
  p_flow_id bigint DEFAULT NULL,
  p_mapping_version_ids bigint[] DEFAULT NULL,
  p_error jsonb DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM api.messages WHERE id = p_message_id AND state = p_from_state FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM api.record_transition(p_message_id, p_from_state, p_to_state, p_component, p_detail,
    p_flow_id, p_mapping_version_ids, p_error);
  RETURN true;
END
$$;

-- The output of the current run, once: false when this run has one already. The files are
-- archived objects ({"sha256": hex, "size": n, "fileName": name}).
CREATE FUNCTION api.worker_record_output(p_message_id uuid, p_mapping_version_ids bigint[], p_files jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  file jsonb;
BEGIN
  PERFORM 1 FROM api.messages WHERE id = p_message_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM api.worker_output_files(p_message_id)) THEN
    RETURN false;
  END IF;
  FOR file IN SELECT * FROM jsonb_array_elements(p_files) LOOP
    INSERT INTO api.archive_objects (sha256, size)
    VALUES (decode(file ->> 'sha256', 'hex'), (file ->> 'size')::bigint)
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM api.record_output(p_message_id, coalesce(p_mapping_version_ids, '{}'), p_files);
  RETURN true;
END
$$;

-- A file of the current output delivered: unknown (not one of its files), already, some or all.
CREATE FUNCTION api.worker_mark_delivered(p_message_id uuid, p_sha256 text, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  output bigint;
  marked integer;
BEGIN
  PERFORM 1 FROM api.messages WHERE id = p_message_id FOR UPDATE;
  SELECT o.id INTO output FROM api.outputs o WHERE o.message_id = p_message_id ORDER BY o.version DESC LIMIT 1;
  IF output IS NULL OR NOT EXISTS (
    SELECT 1 FROM api.output_files f WHERE f.output_id = output AND f.sha256 = decode(p_sha256, 'hex')
  ) THEN
    RETURN 'unknown';
  END IF;
  UPDATE api.output_files f SET delivered_at = p_at
    WHERE f.output_id = output AND f.sha256 = decode(p_sha256, 'hex') AND f.delivered_at IS NULL;
  GET DIAGNOSTICS marked = ROW_COUNT;
  IF marked = 0 THEN
    RETURN 'already';
  END IF;
  RETURN CASE WHEN EXISTS (SELECT 1 FROM api.output_files f WHERE f.output_id = output AND f.delivered_at IS NULL)
    THEN 'some' ELSE 'all' END;
END
$$;

-- The interchange an outbound message sent, to recognise its CONTRL. The unique index of 0003 on
-- the parties and the control reference is the last guard against a reference used twice.
CREATE FUNCTION api.worker_record_sent(
  p_message_id uuid,
  p_sender_id text, p_sender_qualifier text,
  p_recipient_id text, p_recipient_qualifier text,
  p_control_reference text
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
    sender_qualifier, recipient_id, recipient_qualifier, control_reference)
  SELECT m.id, coalesce((SELECT max(i.position) FROM api.interchanges i WHERE i.message_id = m.id), 0) + 1,
    m.environment_id, m.direction, p_sender_id, coalesce(p_sender_qualifier, ''), p_recipient_id,
    coalesce(p_recipient_qualifier, ''), p_control_reference
  FROM api.messages m WHERE m.id = p_message_id AND m.direction = 'outbound'
$$;

-- The delivered outbound messages of an environment, with the interchange they sent: those that
-- wait for a CONTRL.
CREATE FUNCTION api.worker_awaiting_acknowledgement(p_environment text)
RETURNS TABLE (
  id uuid, partner_id bigint, flow_id bigint, since timestamptz, sender_id text,
  sender_qualifier text, recipient_id text, recipient_qualifier text, control_reference text
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, m.partner_id, m.flow_id,
    coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id), m.received_at),
    i.sender_id, i.sender_qualifier, i.recipient_id, i.recipient_qualifier, i.control_reference
  FROM api.messages m
  JOIN api.environments e ON e.id = m.environment_id
  JOIN LATERAL (
    SELECT * FROM api.interchanges i WHERE i.message_id = m.id ORDER BY i.position DESC LIMIT 1
  ) i ON true
  WHERE e.key = p_environment AND m.direction = 'outbound' AND m.state = 'delivered'
$$;

-- The next control reference of the partner and environment of a flow (api.allocate_reference):
-- the counter is locked until the transaction ends, and given back if it rolls back.
CREATE FUNCTION api.allocate_flow_reference(p_flow_id bigint, p_kind text DEFAULT 'interchange')
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  flow api.flows;
BEGIN
  SELECT * INTO flow FROM api.flows WHERE id = p_flow_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no flow %', p_flow_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN api.allocate_reference(flow.environment_id, flow.partner_id, p_kind);
END
$$;

DO $grants$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['worker_message(uuid)', 'worker_output_files(uuid)',
    'try_transition(uuid, text, text, text, jsonb, bigint, bigint[], jsonb)',
    'worker_record_output(uuid, bigint[], jsonb)', 'worker_mark_delivered(uuid, text, timestamptz)',
    'worker_record_sent(uuid, text, text, text, text, text)', 'worker_awaiting_acknowledgement(text)',
    'allocate_flow_reference(bigint, text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION api.%s FROM PUBLIC', name);
    EXECUTE format('GRANT EXECUTE ON FUNCTION api.%s TO libredi_worker', name);
  END LOOP;
END
$grants$;
