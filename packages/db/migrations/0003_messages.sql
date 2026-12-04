-- Messages and their history. Owned by the api service; the worker changes the state of a message
-- only through api.record_transition. packages/db/README.md gives the reason for each choice and
-- how the load test of PR #201 shaped them.

SET LOCAL ROLE libredi_owner;

-- A file of the content-addressed archive (ADR 5), stored once whatever refers to it. The bytes
-- are in the archive (a volume or S3), under their SHA-256; this row says they are there.
CREATE TABLE api.archive_objects (
  sha256 bytea PRIMARY KEY CHECK (length(sha256) = 32),
  size bigint NOT NULL CHECK (size >= 0),
  stored_at timestamptz NOT NULL DEFAULT now()
);

-- The states of docs/architecture.md, and the moves between them. A transition that is not in
-- this table cannot be recorded: the foreign key of api.transitions enforces the lifecycle.
CREATE TABLE api.message_states (
  state text PRIMARY KEY,
  final boolean NOT NULL
);
INSERT INTO api.message_states VALUES
  ('received', false), ('duplicate', true), ('parsed', false), ('validated', false),
  ('mapped', false), ('delivered', false), ('acknowledged', true), ('failed', false);

CREATE TABLE api.state_moves (
  from_state text NOT NULL REFERENCES api.message_states,
  to_state text NOT NULL REFERENCES api.message_states,
  PRIMARY KEY (from_state, to_state)
);
INSERT INTO api.state_moves VALUES
  ('received', 'duplicate'), ('received', 'parsed'), ('parsed', 'validated'),
  ('validated', 'mapped'), ('mapped', 'delivered'), ('delivered', 'acknowledged'),
  ('received', 'failed'), ('parsed', 'failed'), ('validated', 'failed'), ('mapped', 'failed'),
  -- A delivery that the partner rejects (a CONTRL that refuses the interchange).
  ('delivered', 'failed'),
  -- Replay, with the same or a newer mapping version.
  ('failed', 'received');

-- One message: a file received from a partner or the ERP, or a file produced for them. It is
-- recorded, with its bytes archived, before receipt is acknowledged (reliability rule 1), and
-- goes through the states as one unit. Its interchanges and documents are below.
--
-- Its id is a UUID, as `messageId` in the job envelope (contracts/jobs), version 7: ordered by
-- time, so that new rows go to the end of the primary key as with a sequence, and it can be
-- shown outside without telling how many messages there are.
CREATE TABLE api.messages (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  environment_id smallint NOT NULL REFERENCES api.environments,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  -- Known at intake from the endpoint, or later from the interchange; the flow once resolved.
  partner_id bigint,
  flow_id bigint,
  endpoint_id bigint,
  -- The bytes as received (inbound) or as produced (outbound, once mapped).
  file_sha256 bytea REFERENCES api.archive_objects,
  file_name text CHECK (length(file_name) <= 1024),
  state text NOT NULL DEFAULT 'received' REFERENCES api.message_states,
  -- The message this one repeats: set when, and only when, it is a duplicate.
  duplicate_of uuid REFERENCES api.messages,
  -- The last error, in plain language, with its code and position (docs/validation-errors.md).
  error jsonb CHECK (error IS NULL OR (jsonb_typeof(error) = 'object' AND octet_length(error::text) <= 16384)),
  -- The Idempotency-Key of the intake request that created it (#83): a retry with the same key
  -- gets this message back; the same key with other bytes is refused (409) by the api.
  idempotency_key text CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,255}$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- A message and its partner, flow or endpoint are in one environment.
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id),
  FOREIGN KEY (flow_id, environment_id) REFERENCES api.flows (id, environment_id),
  FOREIGN KEY (endpoint_id, environment_id) REFERENCES api.endpoints (id, environment_id),
  UNIQUE (id, environment_id, direction),
  CHECK ((state = 'duplicate') = (duplicate_of IS NOT NULL)),
  CHECK (duplicate_of <> id)
) WITH (fillfactor = 80);
-- Room on each page (fillfactor) so that the update of each step can stay on its page (HOT).
-- No index has `state` or `updated_at`, which change at every step: an index on either makes every
-- update non-HOT (load test, finding 6), even one with a predicate on `state`. Failed messages,
-- which a person must see, are listed from api.transitions, or by a scan of a partition later.
CREATE INDEX ON api.messages (environment_id, received_at);
-- Duplicate detection on content (ADR 5): one original per environment, direction, partner and
-- content, a message without a partner included (NULLS NOT DISTINCT). A resend is recorded too,
-- in state `duplicate`, so that it can be seen and explained.
CREATE UNIQUE INDEX messages_same_content ON api.messages (environment_id, direction, partner_id, file_sha256)
  NULLS NOT DISTINCT
  WHERE duplicate_of IS NULL AND file_sha256 IS NOT NULL;
CREATE INDEX ON api.messages (duplicate_of) WHERE duplicate_of IS NOT NULL;
-- One message per key and environment; requests without a key are not limited.
CREATE UNIQUE INDEX messages_idempotency_key ON api.messages (environment_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- A message enters the database as `received`, or as `duplicate` of an original, without an
-- error: every other state is reached through api.record_transition, which records the move.
CREATE FUNCTION api.check_new_message() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state NOT IN ('received', 'duplicate') OR NEW.error IS NOT NULL THEN
    RAISE EXCEPTION 'a new message is received or a duplicate, not %', NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER check_new BEFORE INSERT ON api.messages
  FOR EACH ROW EXECUTE FUNCTION api.check_new_message();

-- An interchange (UNB to UNZ) of a message, with what identifies it. Its control reference is
-- the second duplicate key (ADR 5), and, outbound, what api.allocate_reference numbers. The
-- environment and direction are those of its message (composite foreign key): they are copied
-- here because a unique index covers one table.
CREATE TABLE api.interchanges (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position >= 1),
  environment_id smallint NOT NULL,
  direction text NOT NULL,
  -- UNB S002 and S003: identifier and qualifier, as written.
  sender_id text NOT NULL CHECK (length(sender_id) BETWEEN 1 AND 35),
  sender_qualifier text NOT NULL DEFAULT '',
  recipient_id text NOT NULL CHECK (length(recipient_id) BETWEEN 1 AND 35),
  recipient_qualifier text NOT NULL DEFAULT '',
  -- UNB 0020, repeated in UNZ.
  control_reference text NOT NULL CHECK (length(control_reference) BETWEEN 1 AND 14),
  -- Set when it is recorded, and never changed: the original interchange it repeats.
  duplicate_of bigint REFERENCES api.interchanges,
  FOREIGN KEY (message_id, environment_id, direction)
    REFERENCES api.messages (id, environment_id, direction) ON DELETE CASCADE,
  UNIQUE (message_id, position),
  UNIQUE (id, message_id),
  CHECK (duplicate_of <> id)
);
-- One original per environment, direction, sender, recipient and control reference (ADR 5). Inbound
-- it detects a partner's resend; outbound it is the last guard against a reference used twice.
CREATE UNIQUE INDEX interchanges_same_reference ON api.interchanges
  (environment_id, direction, sender_id, sender_qualifier, recipient_id, recipient_qualifier, control_reference)
  WHERE duplicate_of IS NULL;
CREATE INDEX ON api.interchanges (duplicate_of) WHERE duplicate_of IS NOT NULL;

-- A document of a message: an EDIFACT message (UNH to UNT) or a document of an ERP file. What
-- a mapping reads or writes, one at a time. Its interchange belongs to the same message.
CREATE TABLE api.documents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES api.messages ON DELETE CASCADE,
  interchange_id bigint,
  position integer NOT NULL CHECK (position >= 1),
  -- UNH 0062, and the type and version of the message: ORDERS, D.96A.
  reference text CHECK (length(reference) BETWEEN 1 AND 14),
  message_type text,
  message_version text,
  -- The canonical document it gave or came from, in the archive.
  canonical_sha256 bytea REFERENCES api.archive_objects,
  FOREIGN KEY (interchange_id, message_id) REFERENCES api.interchanges (id, message_id) ON DELETE CASCADE,
  UNIQUE (message_id, position)
);
CREATE INDEX ON api.documents (interchange_id);

-- Files a message refers to besides the one it is: the rendered ERP files, the CONTRL sent or
-- received.
CREATE TABLE api.message_files (
  message_id uuid NOT NULL REFERENCES api.messages ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('rendered', 'acknowledgement-sent', 'acknowledgement-received')),
  sha256 bytea NOT NULL REFERENCES api.archive_objects,
  file_name text CHECK (length(file_name) <= 1024),
  PRIMARY KEY (message_id, role, sha256)
);

-- Every change of state, never changed afterwards: when, from what to what, by which component and
-- login role, and with which configuration (the flow and its mapping versions at that moment).
-- Written only by api.record_transition.
CREATE TABLE api.transitions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES api.messages ON DELETE CASCADE,
  from_state text NOT NULL,
  to_state text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- What the caller says it is (`worker`, `api`, `console`), and the login role it connected as.
  component text NOT NULL CHECK (component ~ '^[a-z][a-z0-9-]{0,63}$'),
  login_role text NOT NULL DEFAULT session_user,
  flow_id bigint,
  -- The mapping versions the flow used, in the order they ran. Not a foreign key (an array):
  -- versions are never deleted, only retired.
  mapping_version_ids bigint[],
  detail jsonb CHECK (detail IS NULL OR (jsonb_typeof(detail) = 'object' AND octet_length(detail::text) <= 16384)),
  FOREIGN KEY (from_state, to_state) REFERENCES api.state_moves
);
CREATE INDEX ON api.transitions (message_id, id);
-- Time ranges for retention, reports and stuck or failed messages, at a few pages per million rows.
CREATE INDEX transitions_at ON api.transitions USING brin (at);

-- Moves a message from one state to the next and records it, in the caller's transaction, so
-- that the job the change triggers (pgmq.send) commits with it. The message must be in
-- `from_state`: of two workers that got the same job (delivery is at least once), the second
-- finds it moved on and gets a serialization failure, which it can treat as already done.
-- A flow given must be of the environment of the message (foreign key); `p_error` is kept for a
-- move to `failed` and cleared otherwise; `p_duplicate_of` is required for a move to `duplicate`.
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
  transition_id bigint;
  current_flow bigint;
BEGIN
  IF p_error IS NOT NULL AND p_to_state <> 'failed' THEN
    RAISE EXCEPTION 'an error goes with a move to failed, not to %', p_to_state
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE api.messages
    SET state = p_to_state,
      updated_at = now(),
      flow_id = coalesce(p_flow_id, flow_id),
      error = p_error,
      duplicate_of = CASE WHEN p_to_state = 'duplicate' THEN p_duplicate_of END
    WHERE id = p_message_id AND state = p_from_state
    RETURNING flow_id INTO current_flow;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'message % is not in state %', p_message_id, p_from_state
      USING ERRCODE = 'serialization_failure',
        HINT = 'Another worker may have moved it already: the job is done or obsolete.';
  END IF;
  INSERT INTO api.transitions (message_id, from_state, to_state, component, flow_id, mapping_version_ids, detail)
  VALUES (p_message_id, p_from_state, p_to_state, p_component, current_flow, p_mapping_version_ids, p_detail)
  RETURNING id INTO transition_id;
  RETURN transition_id;
END
$$;
REVOKE ALL ON FUNCTION api.record_transition FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.record_transition TO libredi_api, libredi_worker;

GRANT SELECT ON api.message_states, api.state_moves TO libredi_api;
GRANT SELECT, INSERT ON api.archive_objects, api.interchanges, api.documents, api.message_files TO libredi_api;
GRANT SELECT ON api.messages, api.transitions TO libredi_api;
-- The api records a message (received, or a duplicate of an original) and what intake learns of it.
-- The state and the error change only through api.record_transition, which writes the history.
GRANT INSERT (environment_id, direction, partner_id, flow_id, endpoint_id, file_sha256, file_name, state, duplicate_of, idempotency_key)
  ON api.messages TO libredi_api;
GRANT UPDATE (partner_id, flow_id, file_sha256, file_name) ON api.messages TO libredi_api;
GRANT UPDATE (canonical_sha256) ON api.documents TO libredi_api;
