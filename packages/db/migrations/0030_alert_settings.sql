-- The alert settings of each environment, kept by the api (#548): what alerts (failed, stuck,
-- missing acknowledgement) and where (each channel names the connectors' outbound endpoint that
-- sends it). Before this table the api kept them in memory, and nothing used them.
--
-- The worker's sweeps read them every minute through api.worker_alert_settings, so a change
-- applies without a restart. An environment with a row here alerts from it; one without keeps
-- alerting from the worker's file (alerts/alerts.json), as before.
--
-- `settings` is an environment's entry of that file, as the api checked it with @libredi/alerts:
-- { failed, stuckAfterMinutes, acknowledgementWithinMinutes, consoleUrl, channels }. No secret:
-- the endpoint holds the server, its credentials and the webhook's signing secret.

SET LOCAL ROLE libredi_owner;

CREATE TABLE api.alert_settings (
  environment_id smallint PRIMARY KEY REFERENCES api.environments,
  -- At most 10 channels of 20 addresses or a 2000-character URL each: 64 KiB is plenty.
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object' AND length(settings::text) <= 65536),
  saved_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON api.alert_settings TO libredi_api;

-- The saved settings of an environment, for the worker's sweeps: NULL when none were saved.
CREATE FUNCTION api.worker_alert_settings(p_environment text)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.settings
  FROM api.alert_settings s
  JOIN api.environments e ON e.id = s.environment_id
  WHERE e.key = p_environment
$$;
REVOKE ALL ON FUNCTION api.worker_alert_settings(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_alert_settings(text) TO libredi_worker;

-- The test alerts an administrator asks for (`POST .../alert-settings/test`): the api records the
-- request, and the next sweep of its environment takes it, once, and sends a test alert to each
-- channel of the settings saved through the api, through the connectors like any alert. `id` is
-- the event id the receivers see (64 hex). One request at most waits per environment (the unique
-- index): the api refuses another until a sweep took it, or until it has waited 10 minutes, when
-- the api replaces it (a sweep runs every minute, so a request that old is one no sweep will take:
-- the environment alerts from the file, or has no channel). The api inserts, reads and replaces
-- them; the worker takes them only through api.worker_take_alert_tests, which drops the requests
-- that waited 10 minutes, never to send a test nobody is waiting for, and forgets those taken a
-- week ago.
CREATE TABLE api.alert_tests (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  environment_id smallint NOT NULL REFERENCES api.environments,
  requested_at timestamptz NOT NULL DEFAULT now(),
  -- When a sweep took it to send it; NULL while it waits.
  taken_at timestamptz
);
CREATE UNIQUE INDEX alert_tests_one_waiting ON api.alert_tests (environment_id)
  WHERE taken_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON api.alert_tests TO libredi_api;

-- The test alerts of an environment that wait, marked taken in the caller's transaction: a sweep
-- that rolls back leaves them for the next one, and two sweeps never take the same.
CREATE FUNCTION api.worker_take_alert_tests(p_environment text)
RETURNS TABLE (id text, requested_at timestamptz)
LANGUAGE sql VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM api.alert_tests
  WHERE taken_at < now() - interval '7 days'
    OR (taken_at IS NULL AND requested_at < now() - interval '10 minutes');
  UPDATE api.alert_tests t SET taken_at = now()
  FROM api.environments e
  WHERE e.id = t.environment_id AND e.key = p_environment AND t.taken_at IS NULL
  RETURNING t.id, t.requested_at;
$$;
REVOKE ALL ON FUNCTION api.worker_take_alert_tests(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_take_alert_tests(text) TO libredi_worker;
