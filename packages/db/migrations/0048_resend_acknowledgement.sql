-- Sending a CONTRL again (#684). When its delivery is given up, its job waits in the dead-letter
-- queue of the connectors: a person fixes the cause, then the same job goes back to the queue, so
-- that the partner gets the same file under the same name and reference, never a new one.

SET LOCAL ROLE libredi_owner;

-- `sent`: the job is back in the queue, and the CONTRL on its way again. `not-failed`: its delivery
-- was not given up (under way, or done). `no-job`: its dead letter is gone (sent again or removed by
-- hand). `unknown`: the message has no such CONTRL in the environment. Of two calls at the same
-- moment, the second waits for the first, and finds it on its way.
CREATE FUNCTION api.resend_acknowledgement(p_environment text, p_message_id uuid, p_sha256 text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  given record;
  letter record;
BEGIN
  SELECT a.id, a.failed_at INTO given
  FROM api.acknowledgements a
  JOIN api.messages m ON m.id = a.message_id
  JOIN api.environments e ON e.id = m.environment_id
  WHERE a.message_id = p_message_id AND a.role = 'acknowledgement-sent'
    AND a.sha256 = decode(p_sha256, 'hex') AND e.key = p_environment
  FOR UPDATE OF a;
  IF NOT FOUND THEN
    RETURN 'unknown';
  END IF;
  IF given.failed_at IS NULL THEN
    RETURN 'not-failed';
  END IF;
  -- A letter holds the job as it was: {"id", "message", "reason", "attempts"}. Removed first, and sent
  -- only if this call removed it: an operator who moves the same letter in SQL at the same moment
  -- leaves nothing to send here. Its headers go with the job.
  WITH removed AS (
    DELETE FROM pgmq.q_connectors_deliver_dlq l
    WHERE l.message #>> '{message,messageId}' = p_message_id::text
      AND l.message #>> '{message,payload,archiveSha256}' = lower(p_sha256)
      AND l.message #>> '{message,type}' = 'transport.deliver'
    RETURNING l.msg_id, l.message -> 'message' AS job, l.headers
  )
  SELECT r.job, r.headers INTO letter FROM removed r ORDER BY r.msg_id DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN 'no-job';
  END IF;
  PERFORM pgmq.send('connectors_deliver', letter.job, letter.headers);
  UPDATE api.acknowledgements a SET failed_at = NULL, error = NULL WHERE a.id = given.id;
  RETURN 'sent';
END
$$;
REVOKE ALL ON FUNCTION api.resend_acknowledgement(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.resend_acknowledgement(text, uuid, text) TO libredi_api;
