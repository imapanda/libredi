-- Title: endpoints of the ERP whose files several outbound flows take (only the first one runs)
-- Advice: the upgrade goes on. After it, give each flow an endpoint of its own, or disable those that never run (docs/upgrades.md).
--
-- An ERP file does not say which flow it is for: the api gives every file of an endpoint to the
-- first enabled flow that takes it, whatever partner the file is for. The new version refuses a
-- second one (SOURCE_TAKEN), and leaves those that are there: what it lists works as it did, and a
-- flow of production can be disabled once it runs, which earlier versions do not. It reads only.
--
-- Columns: environment | endpoint | flow that runs | flows that never run.
SELECT e.key AS environment, n.name AS endpoint,
  (array_agg(f.name || ' (' || p.name || ')' ORDER BY f.id))[1] AS runs,
  array_to_string((array_agg(f.name || ' (' || p.name || ')' ORDER BY f.id))[2:], ', ') AS never
FROM api.flows f
JOIN api.environments e ON e.id = f.environment_id
JOIN api.partners p ON p.id = f.partner_id
JOIN api.endpoints n ON n.id = f.source_endpoint_id
WHERE f.direction = 'outbound' AND f.enabled AND n.partner_id IS NULL
GROUP BY e.key, n.id, n.name
HAVING count(*) > 1
ORDER BY 1, 2;
