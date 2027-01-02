-- The names of what goes to partners (#608). An interchange is named after its control reference,
-- numbered per partner: two partners whose flows deliver to one endpoint (a VAN, a hub's folder)
-- would write the same names, and the connectors refuse the second file (CONFLICT).
-- api.worker_flow now says whether the files of a flow go where those of another partner go, and
-- the worker then adds the id of the message to the name; every other name stays as it was.
--
-- A worker of the previous version ignores the two columns added, so the change is safe during a
-- rolling upgrade. The result of the function changes, so it is made again, with the same grants.

SET LOCAL ROLE libredi_owner;

-- Whether another partner of the environment writes references that could be this partner's: always,
-- unless each counter has a prefix of its own and neither starts with the other (prefix A and
-- number 11 is prefix A1 and number 1). A counter that does not exist yet has no prefix.
CREATE FUNCTION api.references_may_meet(p_environment_id smallint, p_partner_id bigint, p_other_id bigint)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT starts_with(mine.prefix, theirs.prefix) OR starts_with(theirs.prefix, mine.prefix)
  FROM (SELECT coalesce((SELECT c.prefix FROM api.reference_counters c WHERE c.kind = 'interchange'
      AND c.environment_id = p_environment_id AND c.partner_id = p_partner_id), '') AS prefix) mine,
    (SELECT coalesce((SELECT c.prefix FROM api.reference_counters c WHERE c.kind = 'interchange'
      AND c.environment_id = p_environment_id AND c.partner_id = p_other_id), '') AS prefix) theirs
$$;
REVOKE ALL ON FUNCTION api.references_may_meet(smallint, bigint, bigint) FROM PUBLIC;

-- As in 0033, with `destination_shared` (outbound: another partner's interchanges go to the
-- destination endpoint too) and `acknowledgements_shared` (inbound: another partner's CONTRLs go to
-- the endpoint of the flow's). A disabled flow counts: the files it sent may still be there.
-- lint: allow contract-step: made again in this transaction, with two more columns, which the workers of the version before ignore
DROP FUNCTION api.worker_flow(bigint, bigint[]);
CREATE FUNCTION api.worker_flow(p_flow_id bigint, p_mapping_version_ids bigint[] DEFAULT NULL)
RETURNS TABLE (
  id bigint, environment text, is_production boolean, direction text, syntax text,
  message_type text, message_version text, association_code text, acknowledgement text,
  settings jsonb, enabled boolean, source_endpoint text, destination_endpoint text, mappings json,
  destination_shared boolean, acknowledgements_shared boolean
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT f.id, e.key, e.is_production, f.direction, f.syntax, f.message_type, f.message_version,
    f.association_code, f.acknowledgement, f.settings, f.enabled, s.name, d.name,
    coalesce((
      SELECT json_agg(json_build_object('versionId', v.id::text, 'mappingId', v.mapping_id::text,
          'name', m.name, 'version', v.version, 'status', v.status, 'document', v.written_document)
        ORDER BY chain.position)
      FROM (
        SELECT fm.position::bigint AS position, fm.mapping_version_id AS version_id
          FROM api.flow_mappings fm
          WHERE fm.flow_id = f.id AND p_mapping_version_ids IS NULL
        UNION ALL
        SELECT given.position, given.id
          FROM unnest(p_mapping_version_ids) WITH ORDINALITY AS given(id, position)
      ) chain
      JOIN api.mapping_versions v ON v.id = chain.version_id
      JOIN api.mappings m ON m.id = v.mapping_id
    ), '[]'::json),
    f.direction = 'outbound' AND EXISTS (
      SELECT 1 FROM api.flows o
      WHERE o.environment_id = f.environment_id AND o.partner_id <> f.partner_id
        AND o.direction = 'outbound' AND o.destination_endpoint_id = f.destination_endpoint_id
        AND api.references_may_meet(f.environment_id, f.partner_id, o.partner_id)
    ),
    f.direction = 'inbound' AND f.acknowledgement = 'contrl' AND EXISTS (
      SELECT 1 FROM api.flows o
      WHERE o.environment_id = f.environment_id AND o.partner_id <> f.partner_id
        AND o.direction = 'inbound' AND o.acknowledgement = 'contrl'
        AND o.settings -> 'acknowledgements' ->> 'endpoint'
          = f.settings -> 'acknowledgements' ->> 'endpoint'
        AND api.references_may_meet(f.environment_id, f.partner_id, o.partner_id)
    )
  FROM api.flows f
  JOIN api.environments e ON e.id = f.environment_id
  LEFT JOIN api.endpoints s ON s.id = f.source_endpoint_id
  LEFT JOIN api.endpoints d ON d.id = f.destination_endpoint_id
  WHERE f.id = p_flow_id
$$;
REVOKE ALL ON FUNCTION api.worker_flow(bigint, bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_flow(bigint, bigint[]) TO libredi_worker;

-- A change of a counter's prefix reaches the workers at once, as the rest of the configuration
-- (0020). Not a number taken, which changes the counter at every interchange, nor a new counter: a
-- partner without one counts as having no prefix, whose numbers may meet any other's.
CREATE TRIGGER notify_configuration AFTER UPDATE OF prefix ON api.reference_counters
  FOR EACH STATEMENT EXECUTE FUNCTION api.notify_configuration();
