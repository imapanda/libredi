-- Title: stored secrets of endpoints that the new version cannot open
--
-- From migration 0022 on, the secrets that an admin stores are sealed in another format (lsec2),
-- and no service opens those of 1.0.0-rc.1 (lsec1) any more: the connectors stop at their start
-- when their configuration names one. Run before the upgrade (scripts/check-upgrade.sh): each row
-- is a secret to take out of the way first, used or not: a value is never shown, here or by the
-- api, so the one in use has to be known, or asked for again. It reads only.
--
-- Columns: environment | endpoint | field | what to do.
SELECT e.key AS environment, format('%s (id %s)', ep.name, ep.id) AS endpoint, s.field,
  'if the connectors use it, give them its value in a file (docs/upgrades.md); then remove the stored one'
    AS action
FROM api.endpoint_secrets s
JOIN api.endpoints ep ON ep.id = s.endpoint_id
JOIN api.environments e ON e.id = ep.environment_id
WHERE s.sealed LIKE 'lsec1.%'
ORDER BY 1, 2, 3;
