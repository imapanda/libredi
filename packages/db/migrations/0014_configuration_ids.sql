-- The api's configuration (#288) names a partner, an endpoint, a mapping or a flow before saving
-- it (ConfigurationRepository.nextId): one sequence gives those ids, which the inserts then give
-- with OVERRIDING SYSTEM VALUE. It starts past any id the identity columns handed out already.

SET LOCAL ROLE libredi_owner;

CREATE SEQUENCE api.configuration_ids;
SELECT setval('api.configuration_ids', greatest(
  (SELECT coalesce(max(id), 0) FROM api.partners),
  (SELECT coalesce(max(id), 0) FROM api.endpoints),
  (SELECT coalesce(max(id), 0) FROM api.mappings),
  (SELECT coalesce(max(id), 0) FROM api.flows),
  1));
GRANT USAGE ON SEQUENCE api.configuration_ids TO libredi_api;
