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
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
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
