-- The audit log: who changed what in the configuration, and who acted on a message (a replay, a
-- manual resend). Owned by the api service. It is only ever added to.

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  environment_id smallint REFERENCES api.environments,
  -- Who: a user, an API token, an MCP client, or a service; never a secret.
  actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'token', 'mcp', 'service')),
  actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  -- What: `flow.update`, `mapping.promote`, `message.replay`...
  action text NOT NULL CHECK (action ~ '^[a-z][a-z-]*\.[a-z][a-z-]*$'),
  entity_type text NOT NULL CHECK (length(entity_type) BETWEEN 1 AND 64),
  entity_id text NOT NULL CHECK (length(entity_id) BETWEEN 1 AND 64),
  -- What changed (before and after), without secrets.
  details jsonb CHECK (details IS NULL OR jsonb_typeof(details) = 'object')
);
CREATE INDEX ON api.audit_log (entity_type, entity_id, id);
CREATE INDEX audit_log_at ON api.audit_log USING brin (at);

-- Only added to: no service may change or remove an entry.
GRANT SELECT, INSERT ON api.audit_log TO libredi_api;
