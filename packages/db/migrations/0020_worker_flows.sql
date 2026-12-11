-- The worker runs the flows the api stores (#452): the flow of a message, the mapping versions it
-- chains and the names of its endpoints, read through api.worker_flow in the transaction of a job,
-- as the other functions of 0009 (ADR 10: the worker reads no table of api itself). The files of
-- LIBREDI_FLOWS_DIR are no longer read.
--
-- A change of configuration notifies the channel `libredi_configuration` when it commits: each
-- worker drops the flows it keeps in memory, so that a promotion, a new mapping version or a new
-- endpoint takes effect at the next step of a message, without a restart. What changes without a
-- trigger (the data a restore loads) reaches the workers within a minute: they read a flow again
-- once it is that old.

SET LOCAL ROLE libredi_owner;

-- The flow, as stored now, with its mapping versions in the order they run: those of the flow, or
-- those given (a replay's, api.messages.replay_mapping_version_ids, chosen at replay time). A
-- version given that does not exist is left out: the worker compares the count. `mappings` is
-- [{"versionId", "mappingId", "name", "version", "status", "document"}]; the endpoints are named
-- as the connectors name them.
CREATE FUNCTION api.worker_flow(p_flow_id bigint, p_mapping_version_ids bigint[] DEFAULT NULL)
RETURNS TABLE (
  id bigint, environment text, is_production boolean, direction text, syntax text,
  message_type text, message_version text, association_code text, acknowledgement text,
  settings jsonb, enabled boolean, source_endpoint text, destination_endpoint text, mappings jsonb
)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT f.id, e.key, e.is_production, f.direction, f.syntax, f.message_type, f.message_version,
    f.association_code, f.acknowledgement, f.settings, f.enabled, s.name, d.name,
    coalesce((
      SELECT jsonb_agg(jsonb_build_object('versionId', v.id::text, 'mappingId', v.mapping_id::text,
          'name', m.name, 'version', v.version, 'status', v.status, 'document', v.document)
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
    ), '[]'::jsonb)
  FROM api.flows f
  JOIN api.environments e ON e.id = f.environment_id
  LEFT JOIN api.endpoints s ON s.id = f.source_endpoint_id
  LEFT JOIN api.endpoints d ON d.id = f.destination_endpoint_id
  WHERE f.id = p_flow_id
$$;
REVOKE ALL ON FUNCTION api.worker_flow(bigint, bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_flow(bigint, bigint[]) TO libredi_worker;

-- Once per statement, and PostgreSQL sends one notification per channel and payload per
-- transaction: a promotion that writes a flow and freezes three versions notifies three times at
-- most (one per table). The payload is the table, for the logs; the workers drop every flow.
CREATE FUNCTION api.notify_configuration() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_notify('libredi_configuration', TG_TABLE_NAME);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.notify_configuration() FROM PUBLIC;

DO $triggers$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['environments', 'endpoints', 'mappings', 'mapping_versions', 'flows',
    'flow_mappings'] LOOP
    EXECUTE format('CREATE TRIGGER notify_configuration AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE '
      'ON api.%I FOR EACH STATEMENT EXECUTE FUNCTION api.notify_configuration()', name);
  END LOOP;
END
$triggers$;
