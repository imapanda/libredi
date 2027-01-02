/*
 * What the linter of the migrations knows about the tables of Libredi: which ones stay small. A
 * table that is not listed is taken to grow with the traffic, millions of rows on an installation
 * of a few years, so that a new table is judged as a large one until someone says otherwise here.
 */

/**
 * The last migration of the first published release (v1.0.0-rc.1). A migration up to this one only
 * ever runs on an empty database: whatever it locks, rewrites or drops, nobody waits for it and
 * nothing is lost.
 */
export const FIRST_RELEASE = 21;

/** The migration that settled what each service may do (#558): later grants are judged by it. */
export const LEAST_PRIVILEGE = 32;

/** The tables whose size does not follow the traffic, and what bounds each. */
export const BOUNDED_TABLES: ReadonlyMap<string, string> = new Map([
  ["api.environments", "two rows"],
  ["api.partners", "one row per partner and environment"],
  ["api.partner_identifiers", "a few rows per partner"],
  ["api.endpoints", "a few rows per partner"],
  ["api.endpoint_secrets", "a few rows per endpoint"],
  ["api.mappings", "a few rows per partner"],
  ["api.mapping_versions", "one row per revision a person makes"],
  ["api.flows", "a few rows per partner"],
  ["api.flow_mappings", "a few rows per flow"],
  ["api.message_states", "the lifecycle"],
  ["api.state_moves", "the lifecycle"],
  ["api.enqueuing_moves", "the lifecycle"],
  ["api.reference_counters", "two rows per partner and environment"],
  ["api.tokens", "one row per token an administrator makes"],
  ["api.alert_settings", "one row per environment"],
  ["api.alert_tests", "forgotten after a week"],
  ["api.alert_acknowledgements", "one row per incident a person takes"],
  ["api.retention_floors", "one row per environment"],
  ["worker.schedules", "a few rows per environment"],
  ["pgmq.meta", "one row per queue"],
  ["pgmq.notify_insert_throttle", "one row per queue"],
]);
