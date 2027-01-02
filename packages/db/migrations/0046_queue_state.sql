-- The state of a queue, for a producer that must slow down before the queue overflows and for the
-- gauges (#811): how many jobs are ready, and how long the one ready the longest has waited. Its
-- cost does not depend on the queue: the jobs are counted up to a cap, and the longest wait is read
-- from the head of each group, by the indexes of api.prepare_queue (0043).
--
-- It runs with the rights of its owner: a service that may only send to a queue (0032) learns how
-- long it is. It gives numbers, never a job, nor whose jobs wait.

SET LOCAL ROLE libredi_owner;

-- ready: the jobs that can be taken now. Exact below p_cap; from there on, `estimated` is true and
-- it is the larger of what was counted and of an estimate of the table, made as the planner does:
-- its size now, and the rows of a page when it was last looked at, or 10 when it was all but empty
-- then. For one group, it is what was counted: at least that many.
-- oldest_seconds: how long the job ready the longest has waited since it was; 0 when none is ready.
CREATE FUNCTION api.queue_state(p_queue text, p_cap integer DEFAULT 10000, p_group text DEFAULT NULL)
RETURNS TABLE (ready bigint, estimated boolean, oldest_seconds double precision)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
-- The statistics of a queue are old as soon as they are made: it is never read whole, whatever
-- they say.
SET enable_seqscan = off
SET enable_bitmapscan = off
AS $$
DECLARE
  q regclass;
  g constant text := '(coalesce(headers->>''x-pgmq-group'', '''') COLLATE "C")';
  mine text := CASE WHEN p_group IS NULL THEN '' ELSE ' AND ' || g || ' = $2' END;
  kind text;
  counted bigint;
  head timestamptz;
  oldest timestamptz;
BEGIN
  IF p_cap IS NULL OR p_cap NOT BETWEEN 1 AND 1000000 THEN
    RAISE EXCEPTION 'the cap of a count is from 1 to 1000000' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT format('pgmq.%I', 'q_' || m.queue_name)::regclass INTO q
    FROM pgmq.meta m WHERE m.queue_name = p_queue;
  -- Nor a queue without the indexes this walks: a dead-letter queue would be read whole per group.
  IF q IS NULL OR to_regclass(format('pgmq.%I', 'q_' || p_queue || '_fresh_idx')) IS NULL THEN
    RAISE EXCEPTION 'there is no queue % with a consumer', p_queue USING ERRCODE = 'undefined_table';
  END IF;
  ready := 0;
  estimated := false;
  FOREACH kind IN ARRAY ARRAY['last_read_at IS NULL', 'last_read_at IS NOT NULL'] LOOP
    EXECUTE format('SELECT count(*) FROM (SELECT FROM %s WHERE %s%s
        AND vt <= (SELECT clock_timestamp()) LIMIT $1) AS counted_jobs', q, kind, mine)
      INTO counted USING p_cap, p_group;
    ready := ready + counted;
    estimated := estimated OR counted = p_cap;
    IF p_group IS NULL THEN
      EXECUTE format('WITH RECURSIVE heads AS (
          (SELECT %2$s AS job_group, vt FROM %1$s WHERE %3$s ORDER BY %2$s, vt LIMIT 1)
          UNION ALL
          SELECT next.job_group, next.vt FROM heads CROSS JOIN LATERAL (
            SELECT %2$s AS job_group, vt FROM %1$s
              WHERE %3$s AND %2$s > heads.job_group ORDER BY %2$s, vt LIMIT 1
          ) AS next
        ) SELECT min(vt) FROM heads', q, g, kind) INTO head;
    ELSE
      EXECUTE format('SELECT vt FROM %s WHERE %s%s ORDER BY %s, vt LIMIT 1', q, kind, mine, g)
        INTO head USING p_cap, p_group;
    END IF;
    oldest := least(oldest, head);
  END LOOP;
  IF estimated AND p_group IS NULL THEN
    ready := greatest(ready, (SELECT (pg_relation_size(q) / current_setting('block_size')::int
        * CASE WHEN c.relpages >= 10 AND c.reltuples > 0 THEN c.reltuples / c.relpages ELSE 10 END)::bigint
      FROM pg_class c WHERE c.oid = q));
  END IF;
  oldest_seconds := greatest(0, coalesce(extract(epoch FROM clock_timestamp() - oldest), 0));
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION api.queue_state FROM PUBLIC;
-- lint: allow excess-grant: numbers only, never a job nor whose it is: a service that sends to a queue must know that it does not drain, and the worker shows its own
GRANT EXECUTE ON FUNCTION api.queue_state TO libredi_api, libredi_worker;

-- The same for the connectors, in their own schema: they have no access to api (0001).
CREATE FUNCTION connectors.queue_state(p_queue text, p_cap integer DEFAULT 10000)
RETURNS TABLE (ready bigint, estimated boolean, oldest_seconds double precision)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ready, estimated, oldest_seconds FROM api.queue_state(p_queue, p_cap)
$$;
REVOKE ALL ON FUNCTION connectors.queue_state FROM PUBLIC;
GRANT EXECUTE ON FUNCTION connectors.queue_state TO libredi_connectors;
