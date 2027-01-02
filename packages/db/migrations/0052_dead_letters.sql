-- Dead letters by the thousand: counted by cause, sent again at a pace, and removed once nobody
-- needs them. One statement per letter, copied from the operations guide, does for 3 letters, not
-- for the 100,000 that a server down for a weekend leaves.
--
-- Functions for the operator (scripts/dead-letters.sh), as the owner of the database: no service
-- calls them. What may be done with a letter is decided in one place, api.letter_fate.

SET LOCAL ROLE libredi_owner;

-- What may be done with the letter of a job, from the message it is about, and from the reason of
-- the letter while the worker has not yet recorded on the message what the connectors reported:
--   waits       the job was not done: it can be sent again, and the letter is kept until then
--   alert       an alert that was not sent: the worker sends it again by itself while its incident
--               lasts, so this letter goes only when it is named
--   replay      a step of the worker whose message is failed: the message is replayed instead, since a
--               step starts only from the state it expects; the letter keeps the whole error until
--               then. When the message is not failed (the worker could not say so), the step waits
--   unsure      a mail whose server did not say whether it took it (UNCONFIRMED): its recipient may
--               have it, and is asked before this letter is sent, alone
--   replayed    the message was replayed, or the one it replays was, later: of a file, only the
--               newest message may still deliver it. So is a replay whose original is past its
--               retention (0041): nothing tells any more what the other replays did
--   done        nothing is left to do: this file was delivered, or its message was, or acknowledged,
--               or refused by the partner, who has the file then; or it is a duplicate, or past its
--               retention
--   scheduled   a job of a schedule, about no message: the next one does its work
--   unreadable  the job names no message and should: who sent it is to be found first
-- A delivery is judged by its own file first. A file of no output of the message is a CONTRL, as for
-- the worker: it waits whatever became of the message it answers, which may be delivered to the ERP,
-- or replayed, which does not answer the partner again.
CREATE FUNCTION api.letter_fate(p_queue text, p_job jsonb, p_reason text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  message_id text := p_job ->> 'messageId';
  message_state text;
  replayed boolean;
  received boolean; -- by who it is for, whatever became of the message then
  unconfirmed boolean;
  unsure boolean := p_queue = 'connectors_deliver'
    AND coalesce(p_reason ~ 'did not say whether it took the mail|past the point of no return', false);
  file text := CASE WHEN p_queue = 'connectors_deliver' THEN p_job #>> '{payload,archiveSha256}' END;
  output boolean; -- whether the file is one of the message's outputs, NULL when the job names none
  sent boolean;
BEGIN
  IF p_queue IN ('worker_schedules', 'worker_retention') THEN
    RETURN 'scheduled';
  ELSIF message_id IS NULL OR message_id !~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' THEN
    RETURN 'unreadable';
  END IF;
  SELECT m.state, (m.replay AND m.replay_of IS NULL) OR EXISTS (
        WITH RECURSIVE before AS (
          SELECT m.id, m.replay_of
          UNION SELECT b.id, b.replay_of FROM before JOIN api.messages b ON b.id = before.replay_of
        ), family AS (
          SELECT before.id FROM before WHERE before.replay_of IS NULL
          UNION SELECT r.id FROM family JOIN api.messages r ON r.replay_of = family.id
        ) SELECT FROM family WHERE family.id > m.id), -- ids of version 7 follow the time
      m.error ->> 'code' IS NOT DISTINCT FROM 'CONTRL_REJECTED'
        OR EXISTS (SELECT FROM api.transitions t WHERE t.message_id = m.id AND t.to_state = 'delivered'),
      p_queue = 'connectors_deliver' AND m.error ->> 'code' IS NOT DISTINCT FROM 'UNCONFIRMED',
      CASE WHEN file IS NOT NULL THEN outputs.found > 0 END, outputs.delivered > 0
    INTO message_state, replayed, received, unconfirmed, output, sent
    FROM api.messages m, LATERAL (
      SELECT count(*) AS found, count(f.delivered_at) AS delivered
        FROM api.outputs o JOIN api.output_files f ON f.output_id = o.id
        WHERE o.message_id = m.id AND encode(f.sha256, 'hex') = file
    ) AS outputs
    WHERE m.id = message_id::uuid;
  IF NOT FOUND THEN
    -- The id of an alert is a UUID of version 8, made of its event (services/worker, alerts.ts);
    -- those of messages are of version 7.
    RETURN CASE WHEN substr(message_id, 15, 1) = '8' THEN 'alert' ELSE 'done' END;
  ELSIF NOT output THEN
    RETURN CASE WHEN unsure THEN 'unsure' ELSE 'waits' END;
  ELSIF replayed THEN
    RETURN 'replayed';
  ELSIF sent OR received OR message_state IN ('delivered', 'acknowledged', 'duplicate') THEN
    RETURN 'done';
  ELSIF unsure OR unconfirmed THEN
    RETURN 'unsure';
  ELSIF p_queue = 'messages' AND message_state = 'failed' THEN
    RETURN 'replay';
  END IF;
  RETURN 'waits';
END
$$;
REVOKE ALL ON FUNCTION api.letter_fate FROM PUBLIC;

-- The table of the dead letters of a queue.
CREATE FUNCTION api.letters_of(p_queue text) RETURNS regclass
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  letters regclass;
BEGIN
  SELECT format('pgmq.%I', 'q_' || m.queue_name)::regclass INTO letters
    FROM pgmq.meta m WHERE m.queue_name = p_queue || '_dlq';
  IF letters IS NULL THEN
    RAISE EXCEPTION 'there is no queue % with dead letters', p_queue USING ERRCODE = 'undefined_table';
  END IF;
  RETURN letters;
END
$$;
REVOKE ALL ON FUNCTION api.letters_of FROM PUBLIC;

-- The kind of the error of a letter, for a list: the name that opens its reason, when it is one, and
-- otherwise `other`. Never the text that follows, which can quote a partner's document (ADR 14), or
-- hold anything a server answered.
CREATE FUNCTION api.letter_cause(p_reason text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(
    substring(regexp_replace(p_reason, '^[0-9]+ attempts, the last failed: ', '')
      FROM '^([A-Za-z][A-Za-z_-]{1,39}):'),
    'other')
$$;
REVOKE ALL ON FUNCTION api.letter_cause FROM PUBLIC;

-- The letters of a queue by what may be done with them, whose they are and their cause; only those
-- written more than p_older_than ago, or the letter p_letter alone, when they are given.
CREATE FUNCTION api.dead_letters(
  p_queue text,
  p_older_than interval DEFAULT NULL,
  p_letter bigint DEFAULT NULL
) RETURNS TABLE (fate text, whose text, cause text, letters bigint, first timestamptz, last timestamptz)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY EXECUTE format($sql$
    SELECT api.letter_fate($1, l.message -> 'message', l.message ->> 'reason'),
        regexp_replace(coalesce(l.headers ->> 'x-pgmq-group', ''), '[[:cntrl:]]', '?', 'g'),
        api.letter_cause(l.message ->> 'reason'), count(*), min(l.enqueued_at), max(l.enqueued_at)
      FROM %s l
      WHERE ($2 IS NULL OR l.enqueued_at < now() - $2) AND ($3 IS NULL OR l.msg_id = $3)
      GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1, 2, 3$sql$, api.letters_of(p_queue))
    USING p_queue, p_older_than, p_letter;
END
$$;
REVOKE ALL ON FUNCTION api.dead_letters FROM PUBLIC;

-- The last letter of a queue, 0 when it has none: where a run that sends letters again stops, so
-- that it does not take those that fail again meanwhile.
CREATE FUNCTION api.last_letter(p_queue text) RETURNS bigint
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  last_id bigint;
BEGIN
  EXECUTE format('SELECT coalesce(max(msg_id), 0) FROM %s', api.letters_of(p_queue)) INTO last_id;
  RETURN last_id;
END
$$;
REVOKE ALL ON FUNCTION api.last_letter FROM PUBLIC;

-- What an operator did with letters, in the audit log: the letters are gone after it.
CREATE FUNCTION api.record_letters(p_action text, p_queue text, p_letters bigint, p_first bigint, p_last bigint)
RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO api.audit_log (actor_kind, actor, action, entity_type, entity_id, details)
    SELECT 'user', left(session_user::text, 200), p_action, 'queue', p_queue,
      jsonb_build_object('letters', p_letters, 'first', p_first, 'last', p_last)
    WHERE p_letters > 0
$$;
REVOKE ALL ON FUNCTION api.record_letters FROM PUBLIC;

-- Sends letters back to their queue, as new jobs, in one transaction: each is back or still dead.
-- Only those that wait, p_limit at most, after the letter p_after and up to p_up_to, and of one group
-- when p_group is given; or the letter p_letter alone, which may also be unsure or an alert. With
-- p_per_minute, they become ready at that pace, p_already jobs of the same run having been placed
-- before these. A CONTRL is then on its way again in the history of its message, and its alert ends
-- (0038). Returns how many, and where to go on. It does not lock the messages: one replayed after its
-- job was sent again is delivered twice, in the next second as in the next hour.
--
-- The letters are walked in the order of their ids, by the primary key, and judged one by one until
-- there are enough: sorted first, each batch would judge every letter of the queue, 1.7 million pages
-- for 100,000 letters. PostgreSQL cannot tell how few a batch needs, so the plans that read them all
-- are off in this function and in the next.
CREATE FUNCTION api.redrive_letters(
  p_queue text,
  p_limit integer DEFAULT 100,
  p_after bigint DEFAULT 0,
  p_group text DEFAULT NULL,
  p_per_minute integer DEFAULT NULL,
  p_already bigint DEFAULT 0,
  p_up_to bigint DEFAULT NULL,
  p_letter bigint DEFAULT NULL
) RETURNS TABLE (moved bigint, last_id bigint)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
SET enable_seqscan = off SET enable_bitmapscan = off SET enable_sort = off
AS $$
DECLARE
  first_id bigint;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000 OR p_per_minute < 1 THEN
    RAISE EXCEPTION 'from 1 to 10000 letters at a time, at least one a minute'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  EXECUTE format($sql$
    WITH chosen AS (
      SELECT l.msg_id FROM %1$s l
        WHERE l.msg_id > $3 AND ($7 IS NULL OR l.msg_id <= $7) AND ($8 IS NULL OR l.msg_id = $8)
          AND ($4 IS NULL OR coalesce(l.headers ->> 'x-pgmq-group', '') = $4)
          AND api.letter_fate($1, l.message -> 'message', l.message ->> 'reason') = ANY ($9)
        ORDER BY l.msg_id LIMIT $2 FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM %1$s l USING chosen WHERE l.msg_id = chosen.msg_id
        RETURNING l.msg_id, l.message, l.headers
    ), placed AS (
      SELECT gone.*, row_number() OVER (ORDER BY gone.msg_id) - 1 AS place FROM gone
    ), sent AS (
      INSERT INTO pgmq.%2$I (vt, headers, message)
        SELECT clock_timestamp() + make_interval(secs => coalesce(($6 + place) * 60.0 / $5, 0)),
            headers, message -> 'message'
          FROM placed ORDER BY place
    ), on_its_way AS (
      UPDATE api.acknowledgements a SET failed_at = NULL, error = NULL
        FROM placed p
        WHERE $1 = 'connectors_deliver' AND a.role = 'acknowledgement-sent' AND a.failed_at IS NOT NULL
          -- Judged above: what it names is an id.
          AND a.message_id = (p.message #>> '{message,messageId}')::uuid
          AND encode(a.sha256, 'hex') = p.message #>> '{message,payload,archiveSha256}'
    )
    SELECT count(*), min(msg_id), max(msg_id) FROM placed$sql$, api.letters_of(p_queue), 'q_' || p_queue)
    INTO moved, first_id, last_id
    USING p_queue, p_limit, coalesce(p_after, 0), p_group, p_per_minute, coalesce(p_already, 0), p_up_to,
      p_letter,
      ARRAY['waits'] || CASE WHEN p_letter IS NULL THEN '{}' ELSE ARRAY['unsure', 'alert'] END;
  PERFORM api.record_letters('dead-letters.send', p_queue, moved, first_id, last_id);
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION api.redrive_letters FROM PUBLIC;

-- Removes the letters nobody needs, written more than p_older_than ago: done or replayed, and the
-- alerts, the scheduled jobs and the jobs that name no message, which are only a trace by then. Never
-- one whose job is still to be done, or may be (waits, unsure), nor the error of a message that is
-- still failed (replay). Or the letter p_letter alone, whatever it is: a person settled it.
CREATE FUNCTION api.purge_letters(
  p_queue text,
  p_older_than interval,
  p_limit integer DEFAULT 1000,
  p_after bigint DEFAULT 0,
  p_letter bigint DEFAULT NULL
) RETURNS TABLE (removed bigint, last_id bigint)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
SET enable_seqscan = off SET enable_bitmapscan = off SET enable_sort = off
AS $$
DECLARE
  first_id bigint;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000
    OR p_letter IS NULL AND (p_older_than IS NULL OR p_older_than < interval '1 day') THEN
    RAISE EXCEPTION 'from 1 to 10000 letters at a time, of a day or more'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  EXECUTE format($sql$
    WITH chosen AS (
      SELECT l.msg_id FROM %1$s l
        WHERE l.msg_id > $3 AND CASE WHEN $5 IS NOT NULL THEN l.msg_id = $5
          ELSE l.enqueued_at < now() - $4
            AND api.letter_fate($1, l.message -> 'message', l.message ->> 'reason')
              NOT IN ('waits', 'unsure', 'replay') END
        ORDER BY l.msg_id LIMIT $2 FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM %1$s l USING chosen WHERE l.msg_id = chosen.msg_id RETURNING l.msg_id
    )
    SELECT count(*), min(msg_id), max(msg_id) FROM gone$sql$, api.letters_of(p_queue))
    INTO removed, first_id, last_id
    USING p_queue, p_limit, coalesce(p_after, 0), p_older_than, p_letter;
  PERFORM api.record_letters('dead-letters.purge', p_queue, removed, first_id, last_id);
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION api.purge_letters FROM PUBLIC;
