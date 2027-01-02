-- The functions of the seeding tool (src/seed.ts, packages/db/README.md, "A database of a year"):
-- they fill a scratch database with invented traffic, in a schema `seed` of their own. They are not
-- a migration, and no installation ever has them.
--
-- Everything drawn comes from a hash of the message's number and of the run's seed, never from
-- random(), so that two runs with the same options give the same rows, and a run that was stopped
-- goes on where it was.

CREATE SCHEMA seed;

-- The options of the run: a later call must give the same ones.
CREATE TABLE seed.run (
  single boolean PRIMARY KEY DEFAULT true CHECK (single),
  messages bigint NOT NULL,
  days integer NOT NULL,
  partners integer NOT NULL,
  seed bigint NOT NULL,
  until timestamptz NOT NULL
);

-- The days of the year, each filled in a transaction of its own. `first` is the number of its first
-- message.
CREATE TABLE seed.days (
  day integer PRIMARY KEY,
  starts_at timestamptz NOT NULL,
  first bigint NOT NULL,
  messages integer NOT NULL,
  filled_at timestamptz
);

-- The configuration of each partner, by its rank in the traffic (1 sends and receives the most).
CREATE TABLE seed.partners (
  environment_id smallint NOT NULL,
  rank integer NOT NULL,
  partner_id bigint NOT NULL,
  endpoint_in bigint NOT NULL,
  endpoint_erp bigint NOT NULL,
  flow_in bigint NOT NULL,
  versions_in bigint[] NOT NULL,
  flows_out bigint[] NOT NULL,
  types_out text[] NOT NULL,
  versions_out bigint[] NOT NULL,
  PRIMARY KEY (environment_id, rank)
);

-- A number in [0, 1) for the message `n`; `purpose` tells its draws apart.
CREATE FUNCTION seed.draw(n bigint, purpose integer, seed bigint) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT (hashint8extended(n, seed * 1000 + purpose) & 4503599627370495)::double precision
    / 4503599627370496
$$;

-- The SHA-256 of an invented file.
CREATE FUNCTION seed.sha(what text, n bigint, part integer, seed bigint) RETURNS bytea
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT sha256(convert_to('seed/' || seed || '/' || what || '/' || n || '/' || part, 'UTF8'))
$$;

-- A UUID version 7 of the time given, as uuidv7() makes them now.
CREATE FUNCTION seed.uuid(at timestamptz, what text, n bigint, seed bigint) RETURNS uuid
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT (lpad(to_hex(floor(extract(epoch FROM at) * 1000)::bigint), 12, '0') || '7'
    || substr(h, 1, 3) || substr('89ab', 1 + (n & 3)::integer, 1) || substr(h, 4, 15))::uuid
  FROM md5(seed || '/' || what || '/' || n) AS h
$$;

-- When in the day a message comes, `p` being its place among those of the day (0 to 1): a fifth in
-- the batches of the night, two thirds in office hours. The days start at the time of day of `until`.
CREATE FUNCTION seed.hour(p double precision) RETURNS interval
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT make_interval(secs => 3600 * CASE
    WHEN p < 0.05 THEN p / 0.05 * 2
    WHEN p < 0.25 THEN 2 + (p - 0.05) / 0.20 * 2
    WHEN p < 0.30 THEN 4 + (p - 0.25) / 0.05 * 3
    WHEN p < 0.95 THEN 7 + (p - 0.30) / 0.65 * 12
    ELSE 19 + (p - 0.95) / 0.05 * 5
  END)
$$;

-- The partner of a message: a few have most of the traffic (of 200, the first has a fifth of it, the
-- first ten a half).
CREATE FUNCTION seed.rank(u double precision, partners integer) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT least(partners, floor(power(partners + 1, power(u, 1.3)))::integer)
$$;

-- The partners, endpoints, mappings, flows and tokens, with every constraint and trigger of the
-- schema.
CREATE PROCEDURE seed.configure()
LANGUAGE plpgsql AS $$
DECLARE
  run seed.run;
  env record;
  r integer;
  mapping_in bigint[];
  mapping_out bigint[];
  partner bigint;
  inbox bigint;
  outbox bigint;
  erp bigint;
  flow_in bigint;
  flow bigint;
  flows_out bigint[];
  types_out text[];
  versions_out bigint[];
  kind text;
  k integer;
BEGIN
  SELECT * INTO run FROM seed.run;
  -- One mapping per document, with three promoted versions: the flows run the last one.
  INSERT INTO api.mappings (name)
  SELECT 'seeded-' || m FROM unnest(ARRAY['orders-in', 'desadv-out', 'invoic-out', 'ordrsp-out']) AS m;
  INSERT INTO api.mapping_versions (mapping_id, version, document, sha256, status, promoted_at)
  SELECT m.id, v, jsonb_build_object('name', m.name, 'version', v, 'fields', f.fields),
    sha256(convert_to(m.name || v, 'UTF8')), 'promoted', now()
  FROM api.mappings m, generate_series(1, 3) AS v, (
    SELECT jsonb_agg(jsonb_build_object('target', 'field' || i, 'source', 'segment' || i))
    FROM generate_series(1, 60) AS i) AS f(fields)
  WHERE m.name LIKE 'seeded-%'
  ORDER BY m.id, v;
  mapping_in := ARRAY(SELECT v.id FROM api.mapping_versions v JOIN api.mappings m ON m.id = v.mapping_id
    WHERE m.name = 'seeded-orders-in' AND v.version = 3);
  mapping_out := ARRAY(SELECT v.id FROM api.mapping_versions v JOIN api.mappings m ON m.id = v.mapping_id
    WHERE m.name IN ('seeded-desadv-out', 'seeded-invoic-out', 'seeded-ordrsp-out') AND v.version = 3
    ORDER BY m.id);

  FOR env IN SELECT id FROM api.environments WHERE key IN ('test', 'production') ORDER BY key LOOP
    FOR r IN 1..run.partners LOOP
      INSERT INTO api.partners (environment_id, name)
      VALUES (env.id, 'Seeded partner ' || lpad(r::text, 4, '0')) RETURNING id INTO partner;
      INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
      VALUES (env.id, partner, 'edifact', 'ZZ', 'SEED-' || r);
      INSERT INTO api.endpoints (environment_id, partner_id, name, kind)
      VALUES (env.id, partner, 'seeded-in-' || r, 'sftp-folder') RETURNING id INTO inbox;
      INSERT INTO api.endpoints (environment_id, partner_id, name, kind)
      VALUES (env.id, partner, 'seeded-out-' || r, 'sftp-folder') RETURNING id INTO outbox;
      INSERT INTO api.endpoints (environment_id, name, kind)
      VALUES (env.id, 'seeded-erp-' || r, 'local-folder') RETURNING id INTO erp;
      INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
        message_version, source_endpoint_id, destination_endpoint_id)
      VALUES (env.id, partner, 'Orders of partner ' || r, 'inbound', 'ORDERS', 'D:96A:UN', inbox, erp)
      RETURNING id INTO flow_in;
      INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id)
      VALUES (flow_in, 1, mapping_in[1]);
      flows_out := '{}';
      types_out := '{}';
      versions_out := '{}';
      -- Invoices for all, despatch advices for two partners in three, responses for one in three. A
      -- partner of an odd rank acknowledges what it receives.
      FOREACH kind IN ARRAY ARRAY['DESADV', 'INVOIC', 'ORDRSP'] LOOP
        CONTINUE WHEN (kind = 'DESADV' AND r % 3 = 0) OR (kind = 'ORDRSP' AND r % 3 <> 1);
        k := array_position(ARRAY['DESADV', 'INVOIC', 'ORDRSP'], kind);
        INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
          message_version, source_endpoint_id, destination_endpoint_id, acknowledgement)
        VALUES (env.id, partner, kind || ' to partner ' || r, 'outbound', kind, 'D:96A:UN', erp,
          outbox, CASE WHEN r % 2 = 1 THEN 'contrl' ELSE 'none' END)
        RETURNING id INTO flow;
        INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id)
        VALUES (flow, 1, mapping_out[k]);
        flows_out := flows_out || flow;
        types_out := types_out || kind;
        versions_out := versions_out || mapping_out[k];
      END LOOP;
      INSERT INTO seed.partners VALUES (env.id, r, partner, inbox, erp, flow_in, mapping_in,
        flows_out, types_out, versions_out);
    END LOOP;
  END LOOP;
  INSERT INTO api.tokens (id, name, role, secret_hash, created_at, environments)
  SELECT 'seeded-' || i, 'Seeded token ' || i,
    CASE WHEN i <= 2 THEN 'admin' WHEN i <= 10 THEN 'operator' ELSE 'viewer' END,
    encode(seed.sha('token', i, 0, run.seed), 'hex'), run.until - make_interval(days => run.days),
    CASE WHEN i % 3 = 0 THEN '{test}'::text[] ELSE '{test,production}'::text[] END
  FROM generate_series(1, 30) AS i;
END
$$;

-- The messages of a day, with all that hangs on them. Run with session_replication_role = replica:
-- the triggers of the schema refuse a message that is not new, and its foreign keys would be read
-- once per row; seed.orphans says afterwards whether one is broken. What the triggers would write
-- (the audit entries of a refusal or of a duplicate) is written here.
--
-- The messages come in sixes: three files of partners, an outbound file of a partner that sends no
-- acknowledgement, one of a partner that does, and that acknowledgement (a CONTRL). One time in
-- two, a message of a six may repeat the same one of the six before: a file received twice, or the
-- replay of a failure.
CREATE PROCEDURE seed.fill_day(p_day integer)
LANGUAGE plpgsql AS $$
DECLARE
  run seed.run;
  today seed.days;
  environment_test smallint;
  environment_production smallint;
  kept_test timestamptz;
  kept_production timestamptz;
BEGIN
  SELECT * INTO run FROM seed.run;
  SELECT * INTO today FROM seed.days WHERE day = p_day AND filled_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT id INTO environment_test FROM api.environments WHERE key = 'test';
  SELECT id INTO environment_production FROM api.environments WHERE key = 'production';
  -- Retention has run: a quarter of the year is kept in test, eleven twelfths in production, and a
  -- failed or delivered message 30 days more (api.retention_grace).
  kept_test := run.until - make_interval(days => run.days / 4);
  kept_production := run.until - make_interval(days => run.days - run.days / 12);

  CREATE TEMP TABLE drawn ON COMMIT DROP AS
  WITH base AS (
    SELECT n, n - today.first AS i, (n - today.first) % 6 AS slot,
      (n - today.first) / 6 % 2 = 1 AND n - today.first >= 6 AS may_repeat,
      today.starts_at + seed.hour((n - today.first + seed.draw(n, 1, run.seed)) / today.messages)
        AS at
    FROM generate_series(today.first, today.first + today.messages - 1) AS n
  ), own AS (
    SELECT b.*,
      CASE WHEN seed.draw(n, 2, run.seed) < 0.05 THEN environment_test
        ELSE environment_production END AS env,
      seed.rank(seed.draw(n, 3, run.seed), run.partners) AS ranked,
      seed.draw(n, 4, run.seed) < 0.02 AS fails,
      seed.draw(n, 5, run.seed) < 0.02 AS resent,
      seed.draw(n, 6, run.seed) AS step
    FROM base b
  ), placed AS (
    -- An acknowledged file goes to a partner of an odd rank, the other to one of an even rank.
    SELECT o.*, x.rank - CASE WHEN x.rank > run.partners THEN 2 ELSE 0 END AS rank
    FROM own o CROSS JOIN LATERAL (SELECT CASE slot WHEN 3 THEN (ranked + 1) / 2 * 2
      WHEN 4 THEN ranked / 2 * 2 + 1 ELSE ranked END AS rank) AS x
  ), related AS (
    SELECT p.n, p.slot, p.at, p.fails, p.step,
      -- The message of the six before, which repeats none itself.
      e.n AS earlier, e.at AS earlier_at,
      coalesce(p.may_repeat AND p.slot < 5 AND NOT e.fails AND p.resent, false) AS duplicate,
      coalesce(p.may_repeat AND p.slot < 5 AND e.fails AND seed.draw(e.n, 7, run.seed) < 0.6, false)
        AS replay,
      p.env, p.rank, e.env AS earlier_env, e.rank AS earlier_rank
    FROM placed p LEFT JOIN placed e ON e.n = p.n - 6 AND p.may_repeat
  )
  SELECT r.n, r.slot, r.at, r.duplicate, r.replay,
    CASE WHEN r.duplicate OR r.replay THEN r.earlier END AS original,
    CASE WHEN r.duplicate OR r.replay THEN r.earlier_at END AS original_at,
    CASE WHEN r.duplicate OR r.replay THEN r.earlier_env ELSE r.env END AS env,
    CASE WHEN r.duplicate OR r.replay THEN r.earlier_rank ELSE r.rank END AS rank,
    -- A replay fails again one time in ten.
    CASE WHEN r.duplicate THEN false WHEN r.replay THEN r.step < 0.1 ELSE r.fails END AS fails,
    r.step
  FROM related r;
  CREATE INDEX ON drawn (n);
  ANALYZE drawn;

  CREATE TEMP TABLE received ON COMMIT DROP AS
  WITH sent AS (
    SELECT d.*,
      -- The CONTRL of the file sent just before, which it follows by a few minutes to a few hours.
      -- One in fifty never comes; the partner then sends another file in its place.
      d.slot = 5 AND NOT s.fails AND NOT s.duplicate AND seed.draw(d.n, 8, run.seed) < 0.98
        AS contrl,
      s.at + make_interval(secs => 90 + 10800 * power(seed.draw(d.n, 9, run.seed), 3)) AS contrl_at,
      s.env AS sent_env, s.rank AS sent_rank
    FROM drawn d LEFT JOIN drawn s ON d.slot = 5 AND s.n = d.n - 1
  ), timed AS (
    SELECT s.n, s.slot, s.duplicate, s.replay, s.original, s.original_at, s.step,
      coalesce(s.contrl, false) AS contrl,
      CASE WHEN s.contrl THEN s.contrl_at ELSE s.at END AS at,
      CASE WHEN s.contrl THEN s.sent_env ELSE s.env END AS env,
      CASE WHEN s.contrl THEN s.sent_rank ELSE s.rank END AS rank,
      s.fails AND NOT coalesce(s.contrl, false) AS fails,
      CASE WHEN s.slot IN (3, 4) THEN 'outbound' ELSE 'inbound' END AS direction,
      -- Its CONTRL, when the partner sent one in time.
      a.contrl_at AS acknowledged_at
    FROM sent s
    LEFT JOIN sent a ON s.slot = 4 AND a.n = s.n + 1 AND a.contrl AND a.contrl_at < run.until
  ), stated AS (
    SELECT t.*,
      CASE
        WHEN duplicate THEN 'duplicate'
        WHEN contrl THEN 'acknowledged'
        WHEN fails THEN 'failed'
        WHEN acknowledged_at IS NOT NULL THEN 'acknowledged'
        -- In a step: what came in the last minutes, and a few that nothing moves any more.
        WHEN at > run.until - interval '3 minutes' OR seed.draw(n, 10, run.seed) < 0.00005
          THEN (ARRAY['received', 'parsed', 'validated', 'mapped'])[1 + floor(4 * step)::integer]
        ELSE 'delivered'
      END AS state
    FROM timed t
    WHERE at < run.until
  )
  SELECT s.n, s.direction, s.contrl, s.replay, s.env, s.rank, s.state, s.at,
    CASE WHEN s.contrl THEN 'contrl' WHEN s.direction = 'inbound' THEN 'in' ELSE 'out' END AS kind,
    seed.uuid(s.at, 'message', s.n, run.seed) AS id,
    -- The message it repeats, and the same while it is still there.
    r.id AS repeats,
    CASE WHEN s.original_at >= k.kept - interval '30 days' THEN r.id END AS original_id,
    -- The number of its file: a copy and a replay have the file of their original.
    coalesce(s.original, s.n) AS file,
    -- A tenth of the files received twice differ, and repeat its interchange only.
    s.duplicate AND s.direction = 'inbound' AND s.step < 0.1 AS same_interchange,
    -- How far it went: 0 received, 1 parsed, 2 validated, 3 mapped, 4 delivered, 5 acknowledged.
    CASE s.state
      WHEN 'failed' THEN CASE WHEN s.step < 0.25 THEN 0 WHEN s.step < 0.75 THEN 1
        WHEN s.step < 0.9 THEN 2 ELSE 3 END
      WHEN 'parsed' THEN 1 WHEN 'validated' THEN 2 WHEN 'mapped' THEN 3 WHEN 'delivered' THEN 4
      WHEN 'acknowledged' THEN CASE WHEN s.contrl THEN 2 ELSE 4 END
      ELSE 0
    END AS reached,
    s.acknowledged_at,
    p.partner_id, p.endpoint_in, p.endpoint_erp,
    CASE WHEN s.direction = 'inbound' THEN p.flow_in ELSE p.flows_out[t.k] END AS flow_id,
    CASE WHEN s.direction = 'inbound' THEN 'ORDERS' ELSE p.types_out[t.k] END AS message_type,
    CASE WHEN s.direction = 'inbound' THEN p.versions_in ELSE p.versions_out[t.k:t.k] END AS versions,
    CASE WHEN s.contrl THEN 0 WHEN c.u < 0.90 THEN 1 WHEN c.u < 0.98 THEN 2 + floor(4 * c.v)::integer
      ELSE 6 + floor(15 * c.v)::integer END AS documents,
    CASE WHEN s.state = 'duplicate' THEN s.original_at ELSE s.at END
      >= k.kept - CASE WHEN s.state IN ('acknowledged', 'duplicate') THEN interval '0'
        WHEN s.state IN ('failed', 'delivered') THEN interval '30 days'
        ELSE make_interval(days => run.days) END AS kept
  FROM stated s
  JOIN seed.partners p ON p.environment_id = s.env AND p.rank = s.rank
  CROSS JOIN LATERAL (SELECT 1 + floor(cardinality(p.flows_out)
    * seed.draw(coalesce(s.original, s.n), 11, run.seed))::integer AS k) AS t
  CROSS JOIN LATERAL (SELECT seed.draw(coalesce(s.original, s.n), 12, run.seed) AS u,
    seed.draw(coalesce(s.original, s.n), 13, run.seed) AS v) AS c
  -- What retention removed already: a copy with its original, and the original of a replay perhaps
  -- before its replay.
  CROSS JOIN LATERAL (SELECT CASE WHEN s.env = environment_test THEN kept_test
    ELSE kept_production END AS kept) AS k
  CROSS JOIN LATERAL (SELECT CASE WHEN s.original IS NOT NULL
    THEN seed.uuid(s.original_at, 'message', s.original, run.seed) END AS id) AS r;
  CREATE TEMP TABLE day_messages ON COMMIT DROP AS SELECT * FROM received WHERE kept;
  ANALYZE day_messages;

  -- Each move, in the order of time: the worker's steps, then the partner's acknowledgement.
  CREATE TEMP TABLE moves ON COMMIT DROP AS
  SELECT m.n, m.id, v.from_state, v.to_state,
    least(v.at, run.until) AS at, v.position
  FROM day_messages m
  CROSS JOIN LATERAL (SELECT
    m.at + make_interval(secs => 0.2 + 2 * seed.draw(m.n, 14, run.seed)) AS parsed,
    0.05 + seed.draw(m.n, 15, run.seed) * 0.4 AS step) AS s
  CROSS JOIN LATERAL (VALUES
    (1, 'received', 'parsed', s.parsed, m.reached >= 1),
    (2, 'parsed', 'validated', s.parsed + make_interval(secs => s.step), m.reached >= 2),
    (3, 'validated', 'mapped', s.parsed + make_interval(secs => 2 * s.step), m.reached >= 3),
    (4, 'mapped', 'delivered', s.parsed + make_interval(secs => 2 * s.step
      + 1 + 40 * seed.draw(m.n, 16, run.seed)), m.reached >= 4),
    (5, 'delivered', 'acknowledged', m.acknowledged_at + interval '2 seconds',
      m.state = 'acknowledged' AND NOT m.contrl),
    (5, 'validated', 'acknowledged', s.parsed + make_interval(secs => s.step + 0.05),
      m.state = 'acknowledged' AND m.contrl),
    (5, (ARRAY['received', 'parsed', 'validated', 'mapped'])[m.reached + 1], 'failed',
      s.parsed + make_interval(secs => 3 * s.step), m.state = 'failed'),
    (5, 'received', 'duplicate', s.parsed, m.same_interchange)
  ) AS v(position, from_state, to_state, at, made)
  WHERE v.made;
  CREATE INDEX ON moves (n);
  ANALYZE moves;

  -- The archive: the file of each message that is not a copy, its documents, and what it gave.
  INSERT INTO api.archive_objects (sha256, size, stored_at)
  SELECT x.sha256, floor(1000 * exp(1 + 4 * x.u))::bigint, x.at
  FROM (
    SELECT seed.sha('file', m.n, 0, run.seed) AS sha256, m.at, seed.draw(m.n, 17, run.seed) AS u
    FROM day_messages m
    WHERE m.original_id IS NULL AND m.file = m.n OR m.same_interchange
    UNION ALL
    SELECT seed.sha('file', m.file, 0, run.seed), m.at, seed.draw(m.file, 17, run.seed)
    FROM day_messages m WHERE m.original_id IS NULL AND m.file <> m.n
    UNION ALL
    SELECT seed.sha(f.form, m.file, d, run.seed), m.at, seed.draw(m.file, 18, run.seed)
    FROM day_messages m
    CROSS JOIN generate_series(1, m.documents) AS d
    CROSS JOIN (VALUES ('edifact', 'in'), ('canonical', 'out'), ('edifact', 'out'),
      ('canonical', 'in')) AS f(form, kind)
    WHERE m.kind = f.kind AND m.reached >= CASE WHEN (f.form = 'edifact') = (m.kind = 'in') THEN 1
      ELSE 3 END
    UNION ALL
    SELECT seed.sha('output', m.n, 0, run.seed), m.at, seed.draw(m.n, 19, run.seed)
    FROM day_messages m WHERE m.reached >= 3
  ) AS x
  ON CONFLICT DO NOTHING;

  INSERT INTO api.messages (id, environment_id, direction, partner_id, flow_id, endpoint_id,
    file_sha256, file_name, state, duplicate_of, replay_of, replay_mapping_version_ids, error,
    idempotency_key, received_at, recorded_at, updated_at)
  SELECT m.id, m.env, m.direction, m.partner_id, m.flow_id,
    CASE WHEN m.direction = 'inbound' THEN m.endpoint_in ELSE m.endpoint_erp END,
    f.sha256,
    CASE m.kind WHEN 'contrl' THEN 'CONTRL_' WHEN 'in' THEN 'ORDERS_' ELSE 'EXPORT_' END
      || m.rank || '_' || to_char(m.at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS') || '_' || m.n
      || CASE m.kind WHEN 'out' THEN '.csv' ELSE '.edi' END,
    m.state, CASE WHEN m.state = 'duplicate' THEN m.original_id END,
    CASE WHEN m.replay THEN m.original_id END,
    CASE WHEN m.replay AND m.original_id IS NOT NULL THEN m.versions END,
    CASE WHEN m.state = 'failed' THEN seed.error(m.n, m.reached, run.seed) END,
    CASE WHEN m.original_id IS NULL AND m.file = m.n THEN 'connectors:seeded-'
      || CASE m.direction WHEN 'inbound' THEN 'in-' ELSE 'erp-' END || m.rank || ':'
      || encode(f.sha256, 'hex') END,
    m.at, m.at + interval '40 milliseconds',
    coalesce((SELECT max(v.at) FROM moves v WHERE v.n = m.n), m.at)
  FROM day_messages m
  CROSS JOIN LATERAL (SELECT seed.sha('file', CASE WHEN m.same_interchange THEN m.n ELSE m.file END,
    0, run.seed) AS sha256) AS f
  ORDER BY m.at, m.n;

  INSERT INTO api.messages_in_progress (message_id)
  SELECT m.id FROM day_messages m WHERE m.state IN ('received', 'parsed', 'validated', 'mapped');

  INSERT INTO api.transitions (message_id, from_state, to_state, at, component, login_role, flow_id,
    mapping_version_ids, detail)
  SELECT v.id, v.from_state, v.to_state, v.at, 'worker', 'libredi_worker_login', m.flow_id,
    CASE WHEN v.to_state = 'mapped' THEN m.versions END,
    jsonb_build_object('at', to_char(v.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      || CASE v.to_state
        WHEN 'mapped' THEN '{"engine": "0.0.0"}'::jsonb
        WHEN 'duplicate' THEN '{"duplicate": "interchange"}'::jsonb
        WHEN 'failed' THEN jsonb_build_object('error',
          seed.error(m.n, m.reached, run.seed) - 'issues' - 'issueCount')
        ELSE '{}'::jsonb END
  FROM moves v JOIN day_messages m ON m.n = v.n
  ORDER BY v.at, v.n, v.position;

  -- The interchange of a file read, and of one sent. A CONTRL claims none, nor does a copy.
  INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
    sender_qualifier, recipient_id, recipient_qualifier, control_reference, replay,
    acknowledgement_requested, acknowledgement_awaited_since)
  SELECT m.id, 1, m.env, m.direction,
    CASE m.kind WHEN 'in' THEN 'SEED-' || m.rank ELSE 'SEED-US' END, 'ZZ',
    CASE m.kind WHEN 'in' THEN 'SEED-US' ELSE 'SEED-' || m.rank END, 'ZZ',
    (CASE m.kind WHEN 'in' THEN m.file ELSE m.n END)::text, m.kind = 'in' AND m.original_id IS NOT NULL,
    -- A partner of an odd rank is asked for one, which is awaited while the message is delivered.
    CASE m.kind WHEN 'out' THEN m.rank % 2 = 1 END,
    CASE WHEN m.kind = 'out' AND m.rank % 2 = 1 AND m.state = 'delivered' THEN v.at END
  FROM day_messages m LEFT JOIN moves v ON v.n = m.n AND v.to_state = 'delivered'
  WHERE m.reached >= CASE m.kind WHEN 'in' THEN 1 WHEN 'out' THEN 3 ELSE 9 END
  ORDER BY m.at, m.n;

  INSERT INTO api.documents (message_id, position, reference, message_type, message_version,
    edifact_sha256, canonical_sha256)
  SELECT m.id, d.position, d.position::text, m.message_type, 'D:96A:UN',
    CASE WHEN m.reached >= CASE m.kind WHEN 'in' THEN 1 ELSE 3 END
      THEN seed.sha('edifact', m.file, d.position, run.seed) END,
    CASE WHEN m.reached >= CASE m.kind WHEN 'in' THEN 3 ELSE 1 END
      THEN seed.sha('canonical', m.file, d.position, run.seed) END
  FROM day_messages m CROSS JOIN generate_series(1, m.documents) AS d(position)
  WHERE m.reached >= 1
  ORDER BY m.at, m.n, d.position;

  WITH given AS (
    INSERT INTO api.outputs (message_id, version, mapping_version_ids, idempotency_key, created_at)
    SELECT m.id, 1, m.versions, seed.uuid(m.at, 'output', m.n, run.seed), m.at
    FROM day_messages m WHERE m.reached >= 3
    ORDER BY m.at, m.n
    RETURNING id, message_id
  )
  INSERT INTO api.output_files (output_id, sha256, file_name, delivered_at)
  SELECT g.id, seed.sha('output', m.n, 0, run.seed),
    CASE m.direction WHEN 'inbound' THEN 'order-' || m.n || '.csv' ELSE m.message_type || '-' || m.n || '.edi' END,
    (SELECT v.at FROM moves v WHERE v.n = m.n AND v.to_state = 'delivered')
  FROM given g JOIN day_messages m ON m.id = g.message_id
  ORDER BY g.id;

  -- The alerts of the failures (the worker forgets those sent 90 days ago), each on one channel, and
  -- who said "I am on it".
  INSERT INTO worker.alert_sends (key, status, at, delivery_id, attempts, reason)
  SELECT encode(i.incident, 'hex') || ':' || md5('seeded-channel'),
    CASE WHEN f.lost THEN 'failed' ELSE 'sent' END, least(v.at + interval '40 seconds', run.until),
    seed.uuid(v.at, 'alert', m.n, run.seed), CASE WHEN f.lost THEN 6 ELSE 1 END,
    CASE WHEN f.lost THEN 'the mail server refused the message' END
  FROM day_messages m
  JOIN moves v ON v.n = m.n AND v.to_state = 'failed'
  CROSS JOIN LATERAL (SELECT seed.sha('incident', m.n, 0, run.seed) AS incident) AS i
  CROSS JOIN LATERAL (SELECT seed.draw(m.n, 20, run.seed) < 0.01 AS lost) AS f
  WHERE f.lost OR v.at > run.until - interval '90 days'
  ORDER BY v.at;
  INSERT INTO api.alert_acknowledgements (environment_id, incident, acknowledged_at, token_id, note)
  SELECT m.env, encode(seed.sha('incident', m.n, 0, run.seed), 'hex'), v.at + interval '20 minutes',
    'seeded-' || 1 + m.n % 10, 'Seen with the partner.'
  FROM day_messages m JOIN moves v ON v.n = m.n AND v.to_state = 'failed'
  WHERE seed.draw(m.n, 21, run.seed) < 0.6 AND v.at + interval '20 minutes' < run.until
  ORDER BY v.at;

  -- The dead letters of the jobs given up, a tenth of the failures, never taken out of their queue.
  INSERT INTO pgmq.q_messages_dlq (vt, enqueued_at, message)
  SELECT v.at, v.at, jsonb_build_object('id', m.n::text, 'attempts', 5, 'reason', 'Error: seeded',
    'message', jsonb_build_object('type', 'message.parse', 'version', 1, 'messageId', m.id,
      'environment', e.key, 'payload', '{}'::jsonb))
  FROM day_messages m JOIN moves v ON v.n = m.n AND v.to_state = 'failed'
  JOIN api.environments e ON e.id = m.env
  WHERE seed.draw(m.n, 22, run.seed) < 0.1
  ORDER BY v.at;

  -- The audit log: every file received, the calls of the MCP clients (one for eight messages), what
  -- people change, and what the database writes itself. Retention never removes an entry.
  INSERT INTO api.audit_log (at, environment_id, actor_kind, actor, action, entity_type, entity_id,
    details)
  SELECT x.at, x.env, x.actor_kind, x.actor, x.action, x.entity_type, x.entity_id,
    CASE WHEN x.actor_kind = 'service' THEN x.details ELSE jsonb_build_object('recordedBy', 'api',
      'environment', x.env_key, 'tokenName', 'Seeded token', 'role', 'operator', 'via', x.via,
      'outcome', 'success', 'details', x.details) END
  FROM (
    SELECT d.at + interval '60 milliseconds' AS at, d.env, k.key AS env_key, 'token' AS actor_kind,
      'seeded-1' AS actor, 'message.receive' AS action, 'message' AS entity_type,
      d.id::text AS entity_id, 'api' AS via,
      jsonb_build_object('via', 'archive', 'partnerId', d.partner_id::text, 'size', 24000,
        'sha256', encode(seed.sha('file', d.file, 0, run.seed), 'hex'), 'replayed', false,
        'state', CASE WHEN d.state = 'duplicate' THEN 'duplicate' ELSE 'received' END) AS details
    FROM received d JOIN api.environments k ON k.id = d.env
    WHERE NOT d.replay
    UNION ALL
    SELECT d.at + interval '7 seconds', d.env, k.key, 'token', 'seeded-' || 11 + d.n % 20, 'mcp.call',
      'tool', (ARRAY['list_messages', 'get_message', 'list_alerts', 'get_usage'])[1 + d.n % 4], 'mcp',
      jsonb_build_object('tool', 'list_messages', 'arguments', jsonb_build_object('limit', 50))
    FROM received d JOIN api.environments k ON k.id = d.env
    WHERE seed.draw(d.n, 23, run.seed) < 0.125
    UNION ALL
    SELECT d.at + interval '9 seconds', d.env, k.key, 'token', 'seeded-' || 1 + d.n % 10,
      a.action, a.entity_type, a.entity_id, 'console', '{"reason": "seeded"}'::jsonb
    FROM received d JOIN api.environments k ON k.id = d.env
    CROSS JOIN LATERAL (SELECT * FROM (VALUES (0, 'partner.update', 'partner', d.rank::text),
      (1, 'flow.update', 'flow', d.rank::text), (2, 'alert.acknowledge', 'alert', d.n::text),
      (3, 'endpoint.test', 'endpoint', d.rank::text)) AS v(i, action, entity_type, entity_id)
      WHERE v.i = d.n % 4) AS a
    WHERE seed.draw(d.n, 24, run.seed) < 0.005
    UNION ALL
    SELECT d.at, d.env, k.key, 'token', 'seeded-' || 1 + d.n % 10, 'message.replay', 'message',
      d.repeats::text, 'console', jsonb_build_object('replayId', d.id)
    FROM received d JOIN api.environments k ON k.id = d.env WHERE d.replay
    UNION ALL
    SELECT d.at, d.env, k.key, 'service', 'worker', 'message.duplicate-interchange', 'message',
      d.id::text, NULL, jsonb_build_object('duplicateOf', d.repeats)
    FROM received d JOIN api.environments k ON k.id = d.env WHERE d.same_interchange
    UNION ALL
    SELECT today.starts_at + h * interval '1 hour', k.id, k.key, 'service', 'worker',
      'retention.apply', 'environment', k.key, NULL,
      jsonb_build_object('messages', today.messages / 24, 'files', today.messages / 8)
    FROM generate_series(0, 23) AS h, api.environments k
    WHERE today.starts_at + h * interval '1 hour' < run.until
      -- Since there is something old enough to remove.
      AND p_day >= CASE k.key WHEN 'test' THEN run.days / 4 ELSE run.days - run.days / 12 END
  ) AS x
  ORDER BY x.at;

  UPDATE seed.days SET filled_at = now() WHERE day = p_day;
END
$$;

-- The error of a failed message, as the worker records it: up to five problems, with their place in
-- the file, for the validation.
CREATE FUNCTION seed.error(n bigint, reached integer, seed bigint) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE reached
    WHEN 0 THEN '{"code": "EMPTY_INTERCHANGE", "message": "The file holds no message."}'::jsonb
    WHEN 1 THEN jsonb_build_object('code', 'VALIDATION_FAILED',
      'message', 'The file does not follow its message type.', 'issueCount', i.count,
      'issues', (SELECT jsonb_agg(jsonb_build_object('code', 'MISSING_ELEMENT', 'severity', 'error',
          'message', 'A mandatory element is missing in this segment.', 'expected', 'a value',
          'found', NULL, 'tag', 'LIN', 'element', 3, 'component', 1, 'offset', 120 * p))
        FROM generate_series(1, i.count) AS p))
    WHEN 2 THEN '{"code": "MAPPING_FAILED", "message": "The mapping gave no document."}'::jsonb
    ELSE '{"code": "DELIVERY_FAILED", "message": "The endpoint refused the file."}'::jsonb
  END
  FROM (SELECT 1 + floor(5 * seed.draw(n, 25, seed))::integer AS count) AS i
$$;

-- The rows that refer to one that is not there, by foreign key of the schemas of the services: the
-- seeder fills the tables with these checks off, and must leave none.
CREATE FUNCTION seed.orphans() RETURNS TABLE (constraint_name text, orphans bigint)
LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  FOR f IN
    SELECT c.conname, c.conrelid::regclass AS child, c.confrelid::regclass AS parent,
      string_agg(format('p.%I = c.%I', pa.attname, ca.attname), ' AND ') AS matches,
      string_agg(format('c.%I IS NOT NULL', ca.attname), ' AND ') AS given
    FROM pg_constraint c
    CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k(child, parent)
    JOIN pg_attribute ca ON ca.attrelid = c.conrelid AND ca.attnum = k.child
    JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = k.parent
    WHERE c.contype = 'f' AND c.connamespace IN ('api'::regnamespace, 'worker'::regnamespace)
    GROUP BY c.oid, c.conname, c.conrelid, c.confrelid
  LOOP
    constraint_name := f.child || '.' || f.conname;
    EXECUTE format('SELECT count(*) FROM %s c WHERE %s AND NOT EXISTS (SELECT 1 FROM %s p WHERE %s)',
      f.child, f.given, f.parent, f.matches) INTO orphans;
    IF orphans > 0 THEN
      RETURN NEXT;
    END IF;
  END LOOP;
END
$$;
