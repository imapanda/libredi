-- The transactional outbox (ADR 10, reliability rule 4): a state change and the job it triggers
-- are written in one transaction, so that there is never a job without its state change, nor a
-- state change without its job.
--
-- The moves that trigger a job are data (api.enqueuing_moves, filled by the migrations that
-- create the queues of the worker). Such a move can only be made by api.move_and_enqueue, which
-- records it and sends its job in one call; api.record_transition refuses it. The queue is the
-- one the table names, not one the caller chooses, and the job must be about the message moved.

SET LOCAL ROLE libredi_owner;

-- The moves that must send a job, and to which queue.
CREATE TABLE api.enqueuing_moves (
  from_state text NOT NULL,
  to_state text NOT NULL,
  queue text NOT NULL CHECK (queue ~ '^[a-z][a-z0-9_]{0,40}$'),
  PRIMARY KEY (from_state, to_state),
  FOREIGN KEY (from_state, to_state) REFERENCES api.state_moves
);
GRANT SELECT ON api.enqueuing_moves TO libredi_api, libredi_worker;

-- The function of 0003 becomes internal: services call the two functions below.
ALTER FUNCTION api.record_transition(uuid, text, text, text, jsonb, bigint, bigint[], jsonb, uuid)
  RENAME TO apply_transition;
REVOKE ALL ON FUNCTION api.apply_transition(uuid, text, text, text, jsonb, bigint, bigint[], jsonb, uuid)
  FROM PUBLIC, libredi_api, libredi_worker;

-- A move that sends no job, as before. One that must send a job is refused here.
CREATE FUNCTION api.record_transition(
  p_message_id uuid,
  p_from_state text,
  p_to_state text,
  p_component text,
  p_detail jsonb DEFAULT NULL,
  p_flow_id bigint DEFAULT NULL,
  p_mapping_version_ids bigint[] DEFAULT NULL,
  p_error jsonb DEFAULT NULL,
  p_duplicate_of uuid DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  queue_name text;
BEGIN
  SELECT queue INTO queue_name FROM api.enqueuing_moves
    WHERE from_state = p_from_state AND to_state = p_to_state;
  IF FOUND THEN
    RAISE EXCEPTION 'the move from % to % sends a job to %: make it with api.move_and_enqueue',
      p_from_state, p_to_state, queue_name
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN api.apply_transition(p_message_id, p_from_state, p_to_state, p_component, p_detail,
    p_flow_id, p_mapping_version_ids, p_error, p_duplicate_of);
END
$$;
REVOKE ALL ON FUNCTION api.record_transition FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.record_transition TO libredi_api, libredi_worker;

-- Makes a move that sends a job, and sends it, in the caller's transaction: both commit, or
-- neither. The job is the envelope of contracts/jobs, checked by the caller against its schema
-- (packages/queue); here, that it is an object about this message. Returns the transition and
-- the id of the job in its queue.
CREATE FUNCTION api.move_and_enqueue(
  p_message_id uuid,
  p_from_state text,
  p_to_state text,
  p_component text,
  p_job jsonb,
  p_delay_seconds integer DEFAULT 0,
  p_detail jsonb DEFAULT NULL,
  p_flow_id bigint DEFAULT NULL,
  p_mapping_version_ids bigint[] DEFAULT NULL
) RETURNS TABLE (transition_id bigint, job_id bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  queue_name text;
BEGIN
  SELECT queue INTO queue_name FROM api.enqueuing_moves
    WHERE from_state = p_from_state AND to_state = p_to_state;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the move from % to % sends no job: make it with api.record_transition',
      p_from_state, p_to_state
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(p_job) IS DISTINCT FROM 'object' OR p_job ->> 'messageId' IS DISTINCT FROM p_message_id::text
    OR jsonb_typeof(p_job -> 'type') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'the job must be an envelope with a type, about message %', p_message_id
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_delay_seconds < 0 THEN
    RAISE EXCEPTION 'a delay is not negative' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  transition_id := api.apply_transition(p_message_id, p_from_state, p_to_state, p_component,
    p_detail, p_flow_id, p_mapping_version_ids);
  SELECT pgmq.send(queue_name, p_job, p_delay_seconds) INTO job_id;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION api.move_and_enqueue FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.move_and_enqueue TO libredi_api, libredi_worker;
