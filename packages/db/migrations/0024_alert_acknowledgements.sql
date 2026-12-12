-- The acknowledgements of alerts (#447, console): a person says "I am on it" for an incident the
-- worker's sweeps alert on. An incident is the 64-hex id of @libredi/alerts (the kind, the message
-- and the moment it entered its state); the console lists the incidents of an environment and
-- shows who acknowledged each.
--
-- The api owns the table: it lists acknowledgements and records one, once. The worker neither
-- reads nor writes it; acknowledging does not stop the alerts, it tells the team someone is on it.

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.alert_acknowledgements (
  environment_id smallint NOT NULL REFERENCES api.environments,
  incident text NOT NULL CHECK (incident ~ '^[0-9a-f]{64}$'),
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  -- The id of the API token that acknowledged.
  token_id text NOT NULL CHECK (length(token_id) BETWEEN 1 AND 200),
  note text CHECK (length(note) <= 500),
  PRIMARY KEY (environment_id, incident)
);

GRANT SELECT, INSERT ON api.alert_acknowledgements TO libredi_api;
