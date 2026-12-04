-- Recurring jobs without a leader (#89): retention cleanup, certificate checks, acknowledgement
-- sweeps. Owned by the worker service.
--
-- A schedule is a row with the time it is next due. Every replica of the worker calls
-- worker.run_due_schedules now and then; the call takes the due rows that no other replica holds
-- (FOR UPDATE SKIP LOCKED), sends the job of each to its queue, and moves its next time on, in one
-- transaction. A period gives one job, whatever the number of replicas, and a replica that dies
-- changes nothing: there is no leader to elect or to lose.
--
-- A job due once (an acknowledgement expected by a given time) needs no schedule: it is sent with a
-- delay (pgmq.send(queue, job, seconds)), and becomes visible to every replica when it is due.

SET LOCAL ROLE libredi_owner;

CREATE TABLE worker.schedules (
  name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9-]{0,63}$'),
  -- The queue the job is sent to, which the worker must have been granted (api.grant_queue).
  queue text NOT NULL CHECK (queue ~ '^[a-z][a-z0-9_]{0,40}$'),
  -- The job, as the envelope of contracts/jobs without its dated fields, which the run adds.
  job jsonb NOT NULL CHECK (jsonb_typeof(job) = 'object'),
  -- Either every `every`, or every day at `daily_at` (UTC).
  every interval CHECK (every >= interval '1 minute'),
  daily_at time,
  next_run_at timestamptz NOT NULL,
  last_run_at timestamptz,
  enabled boolean NOT NULL DEFAULT true,
  CHECK ((every IS NULL) <> (daily_at IS NULL))
);
-- The rows a call looks at: due and enabled.
CREATE INDEX schedules_due ON worker.schedules (next_run_at) WHERE enabled;

-- The first time after `p_now` on the grid of a schedule: `p_due` plus a whole number of `every`,
-- so that a job every hour stays on the hour whenever the worker runs; or the next `daily_at`.
CREATE FUNCTION worker.next_run(p_every interval, p_daily_at time, p_due timestamptz, p_now timestamptz)
RETURNS timestamptz
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_every IS NOT NULL THEN
      p_due + p_every * (floor(greatest(extract(epoch FROM p_now - p_due), 0) / extract(epoch FROM p_every)) + 1)
    ELSE (
      SELECT d FROM (
        SELECT ((p_now AT TIME ZONE 'UTC')::date + p_daily_at) AT TIME ZONE 'UTC' AS d
        UNION ALL
        SELECT ((p_now AT TIME ZONE 'UTC')::date + 1 + p_daily_at) AT TIME ZONE 'UTC'
      ) AS candidates
      WHERE d > p_now ORDER BY d LIMIT 1
    )
  END
$$;

-- Sends the jobs of the schedules due at `p_now`, at most `p_limit`, and moves each on. A schedule
-- that was due several times while no worker ran (the service was stopped) sends one job, not one
-- per missed period, and its next time is the next one on its grid. Returns the schedules sent and
-- their jobs. It runs with the rights of its caller, so the worker can only send to the queues it
-- was given.
CREATE FUNCTION worker.run_due_schedules(p_limit integer DEFAULT 10, p_now timestamptz DEFAULT now())
RETURNS TABLE (schedule text, job_id bigint)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  due record;
BEGIN
  FOR due IN
    SELECT s.name, s.queue, s.job, s.every, s.daily_at, s.next_run_at
      FROM worker.schedules s
      WHERE s.enabled AND s.next_run_at <= p_now
      ORDER BY s.next_run_at
      LIMIT p_limit
      FOR UPDATE SKIP LOCKED
  LOOP
    schedule := due.name;
    SELECT pgmq.send(
      due.queue,
      due.job || jsonb_build_object(
        'enqueuedAt', to_char(p_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'payload', coalesce(due.job -> 'payload', '{}'::jsonb)
          || jsonb_build_object('scheduledFor', to_char(due.next_run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
      )
    ) INTO job_id;
    UPDATE worker.schedules
      SET last_run_at = p_now,
        next_run_at = worker.next_run(due.every, due.daily_at, due.next_run_at, p_now)
      WHERE name = due.name;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION worker.run_due_schedules FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker.run_due_schedules TO libredi_worker;
GRANT EXECUTE ON FUNCTION worker.next_run TO libredi_worker;
