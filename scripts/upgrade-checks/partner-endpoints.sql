-- Title: flows that exchange their files through an endpoint of another partner
-- Advice: the upgrade goes on, and they run as they did. Give each an endpoint of its partner, or one without a partner (docs/upgrades.md).
--
-- The partner of an endpoint says whose files go through it: what a flow sends to the endpoint of
-- another partner, CONTRLs included, is read by that partner. The new version refuses to create,
-- enable or promote such a flow (#781), and leaves those that run. It reads only.
--
-- Columns: environment | flow | partner of the flow | endpoint | partner of the endpoint.
SELECT DISTINCT e.key AS environment, f.name AS flow, p.name AS partner, n.name AS endpoint,
  o.name AS owner
FROM api.flows f
JOIN api.environments e ON e.id = f.environment_id
JOIN api.partners p ON p.id = f.partner_id
JOIN api.endpoints n ON n.environment_id = f.environment_id
  AND (n.id IN (f.source_endpoint_id, f.destination_endpoint_id)
    OR (f.direction = 'inbound' AND f.acknowledgement = 'contrl'
      AND n.name = f.settings #>> '{acknowledgements,endpoint}'))
JOIN api.partners o ON o.id = n.partner_id
WHERE f.enabled AND n.partner_id <> f.partner_id
ORDER BY 1, 2, 4;
