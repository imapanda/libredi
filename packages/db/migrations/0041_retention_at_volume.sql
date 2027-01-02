-- Retention at the volume of a year of production (docs/performance.md, "Retention"). A sweep removes
-- 1,000 messages a job, oldest first, and each job found every message past its retention before it
-- took the first 1,000: 12 million pages read for a job when a year was due. And it began again at the
-- oldest message, so that those that stay (a longer retention, a hold, a state that waits) were read
-- again by each.

SET LOCAL ROLE libredi_owner;
SET LOCAL lock_timeout = '5s';

-- A replay outlives its original (#683): retention removes a message that a younger one replays, and
-- the replay then loses its link (ON DELETE SET NULL, 0008). Two rules took the link for the sign of a
-- replay, and refused that: the one on its mapping versions, and the one on equal contents, once an
-- original had two replays. Each refusal undid the whole batch, which began with the same message the
-- next hour: nothing was removed any more. Now a column says that a message is a replay, for good.
ALTER TABLE api.messages ADD COLUMN replay boolean NOT NULL DEFAULT false;
CREATE FUNCTION api.mark_replay() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.replay := NEW.replay_of IS NOT NULL;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION api.mark_replay() FROM PUBLIC;
CREATE TRIGGER mark_replay BEFORE INSERT ON api.messages
  FOR EACH ROW EXECUTE FUNCTION api.mark_replay();
-- lint: allow large-data-change: the replays only, by their index: 0.1 s on 473210 rows of api.messages
UPDATE api.messages SET replay = true WHERE replay_of IS NOT NULL;
ALTER TABLE api.messages DROP CONSTRAINT messages_check3;
-- lint: allow one-step-constraint: 0.1 s on 473210 rows of api.messages, services stopped
ALTER TABLE api.messages ADD CONSTRAINT messages_replay
  CHECK (replay OR (replay_of IS NULL AND replay_mapping_version_ids IS NULL));
DROP INDEX api.messages_same_content;
-- lint: allow large-index: 0.6 s on 473210 rows of api.messages, services stopped
CREATE UNIQUE INDEX messages_same_content ON api.messages
  (environment_id, direction, partner_id, file_sha256) NULLS NOT DISTINCT
  WHERE duplicate_of IS NULL AND NOT replay AND file_sha256 IS NOT NULL;
-- The interchanges of an inbound replay, as in 0008, by the column.
CREATE OR REPLACE FUNCTION api.mark_replayed_interchange() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.replay := EXISTS (
    SELECT 1 FROM api.messages m
    WHERE m.id = NEW.message_id AND m.replay AND m.direction = 'inbound'
  );
  RETURN NEW;
END
$$;

-- What the worker reads of a message (0009), the same but for one thing: a replay whose original is
-- gone repeats itself. The worker must still know it for a replay, which sends the partner no second
-- CONTRL (#606).
CREATE OR REPLACE FUNCTION api.worker_message(p_message_id uuid)
RETURNS TABLE (
  id uuid, environment text, direction text, flow_id bigint, partner_id bigint, state text,
  file_sha256 text, file_name text, since timestamptz, replay_of uuid, mapping_version_ids text[]
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.id, e.key, m.direction, m.flow_id, m.partner_id, m.state,
    encode(m.file_sha256, 'hex'), m.file_name,
    coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id), m.received_at),
    coalesce(m.replay_of, CASE WHEN m.replay THEN m.id END), m.replay_mapping_version_ids::text[]
  FROM api.messages m JOIN api.environments e ON e.id = m.environment_id
  WHERE m.id = p_message_id
$$;

-- The messages on legal hold: a few, which a dry run looked for among all those past their retention.
-- lint: allow large-index: 0.3 s on 330917 rows of api.messages, services stopped
CREATE INDEX messages_held ON api.messages (environment_id, received_at, id) WHERE legal_hold;

-- The same function, without a search_path of its own (it reads nothing): PostgreSQL then puts it
-- in the query that calls it, instead of calling it for each message.
CREATE OR REPLACE FUNCTION api.retention_grace(p_state text) RETURNS interval
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE p_state
    WHEN 'acknowledged' THEN interval '0'
    WHEN 'duplicate' THEN interval '0'
    WHEN 'failed' THEN interval '30 days'
    WHEN 'delivered' THEN interval '30 days'
  END
$$;

-- Where the sweep of an environment is, between two of its jobs: after this message, or after all
-- (`infinity`) once a job found fewer than it may remove, since the jobs that follow may have files
-- left to remove and no message. Here and not in the job, which a worker of an earlier version would
-- refuse with a field it does not know.
CREATE TABLE worker.retention_progress (
  environment text PRIMARY KEY CHECK (length(environment) BETWEEN 1 AND 64),
  received_at timestamptz NOT NULL,
  message_id uuid NOT NULL
);
REVOKE ALL ON worker.retention_progress FROM libredi_worker;

-- The messages of an environment past their retention at `p_now`, oldest first, after the one given,
-- at most `p_limit`; with `p_held`, those on legal hold instead (which stay). As api.retention_expired
-- (0021), which it replaces, with the same rules, read in the order of messages_received (0039): it
-- stops at the limit.
-- lint: allow contract-step: api.retention_due replaces it, and nothing else calls it
DROP FUNCTION api.retention_expired(text, text, text[], text[], timestamptz, boolean, integer);
CREATE FUNCTION api.retention_due(
  p_environment_id smallint, p_default text, p_types text[], p_retentions text[], p_now timestamptz,
  p_held boolean, p_after timestamptz, p_after_id uuid, p_limit integer
)
RETURNS TABLE (id uuid, received_at timestamptz)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
-- Planned for the values of each call: a plan for any `p_held` could not use messages_held, nor one
-- for any limit know that it stops early.
SET plan_cache_mode = force_custom_plan
AS $$
  SELECT m.id, m.received_at
  FROM api.messages m
  -- The retention of a message: that of its message types, from its flow and from the documents it
  -- holds, the longest when it has several. A type the policy does not name takes `p_default`, and
  -- so does a message of no type; with no default, such a message is kept. A policy that names no
  -- type needs neither.
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN count(*) = 0 THEN p_default::interval
      WHEN bool_or(coalesce(p.retention::interval, p_default::interval) IS NULL) THEN NULL
      ELSE max(coalesce(p.retention::interval, p_default::interval))
    END AS retention
    FROM (
      SELECT f.message_type AS type FROM api.flows f
      WHERE cardinality(p_types) > 0 AND f.id = m.flow_id
      UNION
      SELECT d.message_type FROM api.documents d
      WHERE cardinality(p_types) > 0 AND d.message_id = m.id AND d.message_type IS NOT NULL
    ) AS t
    LEFT JOIN unnest(p_types, p_retentions) AS p(type, retention) ON p.type = t.type
  ) AS kept
  WHERE m.environment_id = p_environment_id
    -- The shortest retention bounds the messages read, with days to spare: a month counted from the
    -- 31st ends on the 28th.
    AND m.received_at <= ((p_now AT TIME ZONE 'UTC') - (
      SELECT min(x.retention::interval) FROM unnest(p_retentions || p_default) AS x(retention)
    ) + interval '4 days') AT TIME ZONE 'UTC'
    AND (m.received_at, m.id) > (p_after, p_after_id)
    AND m.legal_hold = p_held
    AND api.retention_grace(m.state) IS NOT NULL
    -- On the calendar in UTC from when the message was received, as @libredi/archive counts.
    AND (m.received_at AT TIME ZONE 'UTC') + kept.retention + api.retention_grace(m.state)
      <= (p_now AT TIME ZONE 'UTC')
    -- An original that a resend repeats waits for it while the resend stays (on hold, in progress,
    -- or within the same retention), and must not fill every batch meanwhile.
    AND NOT EXISTS (
      SELECT 1 FROM api.messages d
      WHERE d.duplicate_of = m.id
        AND (d.legal_hold OR api.retention_grace(d.state) IS NULL
          OR (d.received_at AT TIME ZONE 'UTC') + kept.retention + api.retention_grace(d.state)
            > (p_now AT TIME ZONE 'UTC')))
    AND NOT EXISTS (
      SELECT 1 FROM api.interchanges o
      JOIN api.interchanges d ON d.duplicate_of = o.id
      JOIN api.messages dm ON dm.id = d.message_id
      WHERE o.message_id = m.id AND dm.id <> m.id
        AND (dm.legal_hold OR api.retention_grace(dm.state) IS NULL
          OR (dm.received_at AT TIME ZONE 'UTC') + kept.retention + api.retention_grace(dm.state)
            > (p_now AT TIME ZONE 'UTC')))
  ORDER BY m.received_at, m.id
  LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION api.retention_due(smallint, text, text[], text[], timestamptz, boolean,
  timestamptz, uuid, integer) FROM PUBLIC;

-- What a dry run reports now (0021), in one reading of each kind.
CREATE OR REPLACE FUNCTION api.worker_retention_report(
  p_environment text, p_default text, p_types text[], p_retentions text[], p_limit integer
)
RETURNS TABLE (expired bigint, on_hold bigint, oldest timestamptz)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT due.messages, held.messages, due.oldest
  FROM (
    SELECT count(*) AS messages, min(x.received_at) AS oldest
    FROM api.environments e, api.retention_due(e.id, p_default, p_types, p_retentions, now(), false,
      '-infinity', '00000000-0000-0000-0000-000000000000', p_limit) AS x
    WHERE e.key = p_environment
  ) AS due, (
    SELECT count(*) AS messages
    FROM api.environments e, api.retention_due(e.id, p_default, p_types, p_retentions, now(), true,
      '-infinity', '00000000-0000-0000-0000-000000000000', p_limit) AS x
    WHERE e.key = p_environment
  ) AS held
$$;

-- Removes at most `p_limit` (up to 1,000) messages of an environment past their retention now, oldest
-- first, with what hangs on them, as api.worker_retention_apply did (0021, 0029), with the same
-- rules. With `p_continue`, from where the job before stopped; otherwise from the oldest. Returns what
-- was removed, how many of the messages past their retention stayed, and whether there may be more.
CREATE FUNCTION api.worker_retention_sweep(
  p_environment text, p_default text, p_types text[], p_retentions text[], p_limit integer,
  p_continue boolean
)
RETURNS TABLE (messages integer, files integer, kept integer, more boolean)
LANGUAGE plpgsql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Files checked and removed together: few enough for the pages read to check them to be in memory
  -- still when their foreign keys are checked again, as they go.
  files_at_once CONSTANT integer := 500;
  batch CONSTANT integer := least(greatest(p_limit, 0), 1000);
  env_id smallint;
  shortest_allowed interval;
  after_at timestamptz := '-infinity';
  after_id uuid := '00000000-0000-0000-0000-000000000000';
  ids uuid[];
  waiting uuid[];
  expired_count integer;
  shas bytea[];
  removed_messages integer;
  removed_files integer := 0;
  removed integer;
  received_from timestamptz;
  received_to timestamptz;
BEGIN
  SELECT e.id INTO env_id FROM api.environments e WHERE e.key = p_environment;
  shortest_allowed := api.retention_floor(p_environment);
  IF NOT coalesce(
    api.retention_policy_allowed(shortest_allowed, p_default, p_types, p_retentions), false)
  THEN
    RAISE EXCEPTION
      'a retention is at least the floor of its environment (%: api.retention_floors), as a number of years, months or days (P6Y), and each message type has one',
      coalesce(shortest_allowed::text, 'no such environment')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_continue THEN
    SELECT r.received_at, r.message_id INTO after_at, after_id
    FROM worker.retention_progress r WHERE r.environment = p_environment;
    IF NOT FOUND THEN
      after_at := '-infinity';
      after_id := '00000000-0000-0000-0000-000000000000';
    END IF;
  END IF;
  SELECT coalesce(array_agg(x.id ORDER BY x.received_at, x.id), '{}'),
    (array_agg(x.received_at ORDER BY x.received_at DESC, x.id DESC))[1]
  INTO ids, after_at
  FROM api.retention_due(env_id, p_default, p_types, p_retentions, now(), false, after_at, after_id,
    batch) AS x;
  more := batch > 0 AND cardinality(ids) = batch;
  INSERT INTO worker.retention_progress AS r (environment, received_at, message_id)
  VALUES (p_environment, CASE WHEN more THEN after_at ELSE 'infinity' END,
    CASE WHEN more THEN ids[batch] ELSE 'ffffffff-ffff-ffff-ffff-ffffffffffff' END)
  ON CONFLICT (environment) DO UPDATE SET received_at = EXCLUDED.received_at,
    message_id = EXCLUDED.message_id;
  -- Locked, and read again under the lock: a hold set, or a move to a state that stays, since the
  -- read above keeps its message (its reception and so its retention do not change).
  ids := ARRAY(
    SELECT m.id FROM api.messages m
    WHERE m.id = ANY (ids) AND NOT m.legal_hold AND api.retention_grace(m.state) IS NOT NULL
    ORDER BY m.id FOR UPDATE
  );
  expired_count := cardinality(ids);
  LOOP
    waiting := ARRAY(
      SELECT i FROM unnest(ids) AS i
      WHERE EXISTS (
          SELECT 1 FROM api.messages d WHERE d.duplicate_of = i AND NOT (d.id = ANY (ids)))
        OR EXISTS (
          SELECT 1 FROM api.interchanges o JOIN api.interchanges d ON d.duplicate_of = o.id
          WHERE o.message_id = i AND NOT (d.message_id = ANY (ids)))
    );
    EXIT WHEN cardinality(waiting) = 0;
    ids := ARRAY(SELECT i FROM unnest(ids) AS i WHERE NOT (i = ANY (waiting)));
  END LOOP;
  IF cardinality(ids) = 0 THEN
    messages := 0;
    files := 0;
    kept := expired_count;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT min(m.received_at), max(m.received_at) INTO received_from, received_to
  FROM api.messages m WHERE m.id = ANY (ids);
  shas := ARRAY(
    SELECT m.file_sha256 FROM api.messages m WHERE m.id = ANY (ids) AND m.file_sha256 IS NOT NULL
    UNION
    SELECT f.sha256 FROM api.message_files f WHERE f.message_id = ANY (ids)
    UNION
    SELECT f.sha256 FROM api.output_files f JOIN api.outputs o ON o.id = f.output_id
    WHERE o.message_id = ANY (ids)
    UNION
    SELECT d.canonical_sha256 FROM api.documents d
    WHERE d.message_id = ANY (ids) AND d.canonical_sha256 IS NOT NULL
    UNION
    SELECT d.edifact_sha256 FROM api.documents d
    WHERE d.message_id = ANY (ids) AND d.edifact_sha256 IS NOT NULL
  );
  DELETE FROM api.messages m WHERE m.id = ANY (ids) AND NOT m.legal_hold;
  GET DIAGNOSTICS removed_messages = ROW_COUNT;

  FOR starts IN 1 .. cardinality(shas) BY files_at_once LOOP
    WITH gone AS (
      DELETE FROM api.archive_objects o
      WHERE o.sha256 = ANY (shas[starts : starts + files_at_once - 1])
        AND NOT EXISTS (SELECT 1 FROM api.messages m WHERE m.file_sha256 = o.sha256)
        AND NOT EXISTS (SELECT 1 FROM api.message_files f WHERE f.sha256 = o.sha256)
        AND NOT EXISTS (SELECT 1 FROM api.output_files f WHERE f.sha256 = o.sha256)
        AND NOT EXISTS (SELECT 1 FROM api.documents d WHERE d.canonical_sha256 = o.sha256)
        AND NOT EXISTS (SELECT 1 FROM api.documents d WHERE d.edifact_sha256 = o.sha256)
      RETURNING o.sha256
    )
    INSERT INTO worker.archive_removals AS r (sha256, environment, planned_at)
    SELECT encode(g.sha256, 'hex'), p_environment, now() FROM gone g
    ON CONFLICT (sha256) DO UPDATE SET environment = EXCLUDED.environment,
      planned_at = EXCLUDED.planned_at;
    GET DIAGNOSTICS removed = ROW_COUNT;
    removed_files := removed_files + removed;
  END LOOP;

  INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id,
    details)
  VALUES (env_id, 'service', 'worker', 'retention.apply', 'environment', p_environment,
    jsonb_build_object('messages', removed_messages, 'files', removed_files,
      'receivedFrom', received_from, 'receivedTo', received_to,
      'policy', jsonb_build_object('default', p_default, 'types', to_jsonb(p_types),
        'retentions', to_jsonb(p_retentions))));
  messages := removed_messages;
  files := removed_files;
  kept := expired_count - removed_messages;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION api.worker_retention_sweep(text, text, text[], text[], integer, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_retention_sweep(text, text, text[], text[], integer, boolean)
  TO libredi_worker;

-- For a worker of the version before, during an upgrade: each call from the oldest, as it did.
CREATE OR REPLACE FUNCTION api.worker_retention_apply(
  p_environment text, p_default text, p_types text[], p_retentions text[], p_limit integer
)
RETURNS TABLE (messages integer, files integer, kept integer)
LANGUAGE sql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.messages, s.files, s.kept
  FROM api.worker_retention_sweep(p_environment, p_default, p_types, p_retentions, p_limit, false) AS s
$$;
