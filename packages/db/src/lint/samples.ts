import type { Rule } from "./rules.ts";

/*
 * For each rule, migrations that break it and the form that does not. lint.test.ts checks that the
 * linter tells them apart; observe.test.ts, for the rules about the size of a table, that
 * PostgreSQL does: what the linter refuses reads or rewrites api.messages, what it accepts does not.
 */

export interface Sample {
  readonly rule: Rule;
  readonly name: string;
  readonly refused: string;
  /** The same intent, as the rule asks. */
  readonly accepted?: string;
  /** The large table it goes through, when it is not api.messages. */
  readonly table?: string;
}

const definer = (path: string, close = "REVOKE ALL ON FUNCTION api.worker_x() FROM PUBLIC;") =>
  `CREATE FUNCTION api.worker_x() RETURNS integer LANGUAGE sql SECURITY DEFINER ${path} AS 'SELECT 1';
  ${close}`;
const FIXED = "SET search_path = pg_catalog, pg_temp";

/** Rules about what a statement costs on a table of millions of rows. */
export const SIZE_SAMPLES: readonly Sample[] = [
  {
    rule: "large-index",
    name: "an index on the messages",
    refused: "CREATE INDEX by_name ON api.messages (file_name)",
    accepted: "CREATE INDEX by_kind ON api.endpoints (kind)",
  },
  {
    rule: "table-rewrite",
    name: "a column whose default differs by row",
    refused: "ALTER TABLE api.messages ADD COLUMN token uuid DEFAULT gen_random_uuid()",
    accepted: `ALTER TABLE api.messages ADD COLUMN seen_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE api.messages ADD COLUMN marks jsonb NOT NULL DEFAULT json_build_object()`,
  },
  {
    rule: "table-rewrite",
    name: "a stored generated column",
    refused:
      "ALTER TABLE api.messages ADD COLUMN n integer GENERATED ALWAYS AS (length(file_name)) STORED",
    accepted:
      "ALTER TABLE api.messages ADD COLUMN n integer GENERATED ALWAYS AS (length(file_name)) VIRTUAL",
  },
  {
    rule: "table-rewrite",
    name: "a numbered column",
    refused: "ALTER TABLE api.messages ADD COLUMN n bigint GENERATED ALWAYS AS IDENTITY",
    accepted: "ALTER TABLE api.messages ADD COLUMN n bigint",
  },
  {
    rule: "table-rewrite",
    name: "a column of a domain that checks its values",
    refused: `CREATE DOMAIN api.short AS text CHECK (length(VALUE) < 9);
      ALTER TABLE api.messages ADD COLUMN mark api.short`,
    accepted: `CREATE DOMAIN api.short AS text;
      ALTER TABLE api.messages ADD COLUMN mark api.short`,
  },
  {
    rule: "table-rewrite",
    name: "another type",
    table: "api.transitions",
    refused: "ALTER TABLE api.transitions ALTER COLUMN login_role TYPE varchar(100)",
    accepted: "ALTER TABLE api.transitions ADD COLUMN login varchar(100)",
  },
  {
    rule: "one-step-constraint",
    name: "a check",
    refused: "ALTER TABLE api.messages ADD CONSTRAINT short CHECK (length(file_name) < 500)",
    accepted:
      "ALTER TABLE api.messages ADD CONSTRAINT short CHECK (length(file_name) < 500) NOT VALID",
  },
  {
    rule: "one-step-constraint",
    name: "a column that may no longer be null",
    refused: "ALTER TABLE api.messages ALTER COLUMN file_name SET NOT NULL",
    accepted:
      "ALTER TABLE api.messages ADD CONSTRAINT file_name_given NOT NULL file_name NOT VALID",
  },
  {
    rule: "one-step-constraint",
    name: "a unique constraint",
    refused: "ALTER TABLE api.messages ADD CONSTRAINT one_name UNIQUE (file_name)",
  },
  {
    rule: "one-step-constraint",
    name: "a new column with a check",
    refused: "ALTER TABLE api.messages ADD COLUMN size bigint CHECK (size >= 0)",
    accepted: `ALTER TABLE api.messages ADD COLUMN size bigint;
      ALTER TABLE api.messages ADD CONSTRAINT size_positive CHECK (size >= 0) NOT VALID`,
  },
  {
    rule: "one-step-constraint",
    name: "a foreign key",
    refused: `ALTER TABLE api.messages ADD COLUMN reader_id bigint;
      ALTER TABLE api.messages ADD CONSTRAINT reader FOREIGN KEY (reader_id) REFERENCES api.partners`,
    accepted: "ALTER TABLE api.messages ADD COLUMN reader_id bigint REFERENCES api.partners",
  },
  {
    rule: "one-step-constraint",
    name: "a constraint validated under the lock that added it",
    refused: `ALTER TABLE api.messages ADD CONSTRAINT short CHECK (length(file_name) < 500) NOT VALID;
      ALTER TABLE api.messages VALIDATE CONSTRAINT short`,
  },
  {
    rule: "large-data-change",
    name: "an update of every message",
    refused: "UPDATE api.messages SET file_name = lower(file_name)",
    accepted: "UPDATE api.endpoints SET name = btrim(name)",
  },
  {
    rule: "large-data-change",
    name: "rows made from the messages",
    refused: `CREATE TABLE api.names (name text);
      INSERT INTO api.names SELECT file_name FROM api.messages`,
    accepted: `CREATE TABLE api.names (name text);
      INSERT INTO api.names VALUES ('a')`,
  },
  {
    rule: "large-data-change",
    name: "a row that counts the messages when it is there already",
    refused: `INSERT INTO api.message_states VALUES ('received', false) ON CONFLICT (state)
      DO UPDATE SET final = (SELECT count(*) > 0 FROM api.messages)`,
  },
  {
    rule: "large-data-change",
    name: "a row that gives back a count of the messages",
    refused: `INSERT INTO api.message_states VALUES ('draft', false)
      RETURNING (SELECT count(*) FROM api.messages)`,
  },
  {
    rule: "large-data-change",
    name: "an update in a DO block",
    refused: "DO $$ BEGIN UPDATE api.messages SET file_name = NULL; END $$",
  },
  {
    rule: "large-data-change",
    name: "an update in a string that a DO block runs",
    refused: "DO $$ BEGIN EXECUTE 'UPDATE api.messages SET file_name = NULL'; END $$",
  },
];

export const OTHER_SAMPLES: readonly Sample[] = [
  {
    rule: "one-step-constraint",
    name: "a column without a value for the rows there, even of a small table",
    refused: "ALTER TABLE api.endpoints ADD COLUMN owner text NOT NULL",
    accepted: "ALTER TABLE api.endpoints ADD COLUMN owner text NOT NULL DEFAULT ''",
  },
  {
    rule: "lock-timeout",
    name: "no limit",
    refused: "SET LOCAL lock_timeout = 0",
    accepted: "SET LOCAL lock_timeout = '10s'",
  },
  { rule: "lock-timeout", name: "a long limit", refused: "SET LOCAL lock_timeout = '5min'" },
  { rule: "lock-timeout", name: "the server's limit", refused: "RESET lock_timeout" },
  {
    rule: "lock-timeout",
    name: "a limit that PostgreSQL may round to none",
    refused: "SET LOCAL lock_timeout = '400us'",
    accepted: "SET LOCAL lock_timeout = '1.5s'",
  },
  {
    rule: "outside-transaction",
    name: "an index built concurrently",
    refused: "CREATE INDEX CONCURRENTLY by_name ON api.messages (file_name)",
  },
  {
    rule: "outside-transaction",
    name: "an index dropped concurrently",
    refused: "DROP INDEX CONCURRENTLY api.transitions_at",
    accepted: "DROP INDEX api.transitions_at",
  },
  { rule: "outside-transaction", name: "a commit", refused: "COMMIT", accepted: "SAVEPOINT a" },
  { rule: "outside-transaction", name: "a vacuum", refused: "VACUUM api.messages" },
  {
    rule: "outside-transaction",
    name: "a commit in a DO block",
    refused: "DO $$ BEGIN COMMIT; END $$",
  },
  {
    rule: "definer-search-path",
    name: "a function of its owner without a search_path",
    refused: definer(""),
    accepted: definer(FIXED),
  },
  {
    rule: "definer-search-path",
    name: "a search_path with public",
    refused: definer("SET search_path = pg_catalog, public, pg_temp"),
  },
  {
    rule: "definer-search-path",
    name: "a search_path without pg_temp",
    refused: definer("SET search_path = pg_catalog"),
  },
  {
    rule: "definer-search-path",
    name: "a function that becomes its owner's",
    refused: "ALTER FUNCTION api.check_new_message() SECURITY DEFINER",
    accepted: `ALTER FUNCTION api.check_new_message() SECURITY DEFINER ${FIXED}`,
  },
  {
    rule: "excess-grant",
    name: "a function of its owner that everyone may run",
    refused: definer(FIXED, ""),
    accepted: definer(FIXED),
  },
  {
    rule: "excess-grant",
    name: "a second function of the same name that everyone may run",
    refused: `${definer(FIXED)}
      CREATE FUNCTION api.worker_x(text) RETURNS integer LANGUAGE sql SECURITY DEFINER ${FIXED}
        AS 'SELECT 1'`,
  },
  {
    rule: "excess-grant",
    name: "a function of the worker for the api",
    refused: "GRANT EXECUTE ON FUNCTION api.worker_flow(bigint, bigint[]) TO libredi_api",
  },
  {
    rule: "excess-grant",
    name: "a table that becomes a service's",
    refused: "ALTER TABLE api.messages OWNER TO libredi_api",
    accepted: "ALTER TABLE api.messages OWNER TO libredi_owner",
  },
  {
    rule: "excess-grant",
    name: "a table of another service",
    refused: "GRANT SELECT ON api.messages TO libredi_worker",
    accepted: "GRANT SELECT ON api.messages TO libredi_api",
  },
  {
    rule: "excess-grant",
    name: "everything on a table",
    refused: "GRANT ALL ON api.partners TO libredi_api",
    accepted: "GRANT SELECT, UPDATE (name) ON api.partners TO libredi_api",
  },
  {
    rule: "excess-grant",
    name: "every table of a schema",
    refused: "GRANT SELECT ON ALL TABLES IN SCHEMA api TO libredi_api",
  },
  {
    rule: "excess-grant",
    name: "a queue by hand",
    refused: "GRANT SELECT ON pgmq.q_messages TO libredi_connectors",
    accepted: "SELECT api.grant_send('messages', 'libredi_connectors')",
  },
  {
    rule: "excess-grant",
    name: "a function that only functions call",
    refused:
      "GRANT EXECUTE ON FUNCTION api.allocate_reference(smallint, bigint, text) TO libredi_api",
    accepted: "GRANT EXECUTE ON FUNCTION api.worker_alert_settings(text) TO libredi_worker",
  },
  {
    rule: "excess-grant",
    name: "the role of the owner",
    refused: "GRANT libredi_owner TO libredi_api",
  },
  {
    rule: "excess-grant",
    name: "the tables to come",
    refused: `ALTER DEFAULT PRIVILEGES FOR ROLE libredi_owner IN SCHEMA api
      GRANT SELECT ON TABLES TO libredi_api`,
  },
  {
    rule: "contract-step",
    name: "a column dropped",
    refused: "ALTER TABLE api.messages DROP COLUMN file_name",
  },
  { rule: "contract-step", name: "a table dropped", refused: "DROP TABLE api.message_files" },
  {
    rule: "contract-step",
    name: "a function dropped",
    refused: "DROP FUNCTION api.worker_alert_settings(text)",
    accepted: "DROP TRIGGER check_new ON api.messages",
  },
  {
    rule: "contract-step",
    name: "a column renamed",
    refused: "ALTER TABLE api.messages RENAME COLUMN file_name TO name",
    accepted: "ALTER INDEX api.transitions_at RENAME TO transitions_by_time",
  },
  {
    rule: "contract-step",
    name: "a table emptied",
    refused: "TRUNCATE api.message_files",
  },
  {
    rule: "contract-step",
    name: "a small table emptied row by row",
    refused: "DELETE FROM api.mappings",
    accepted: "DELETE FROM api.mappings WHERE name = 'draft'",
  },
  {
    rule: "contract-step",
    name: "a column of a small table that takes another type",
    refused: "ALTER TABLE api.endpoints ALTER COLUMN name TYPE varchar(200)",
  },
  {
    rule: "contract-step",
    name: "a right taken from a service",
    refused: "REVOKE INSERT ON api.partners FROM libredi_api",
    accepted: "REVOKE ALL ON api.partners FROM PUBLIC",
  },
  {
    rule: "contract-step",
    name: "a schema renamed",
    refused: "ALTER SCHEMA worker RENAME TO workers",
  },
  {
    rule: "contract-step",
    name: "a role taken from a service",
    refused: "REVOKE pg_monitor FROM libredi_api",
  },
  { rule: "unchecked-sql", name: "a procedure", refused: "CALL api.backfill()" },
  {
    rule: "unchecked-sql",
    name: "a statement without a rule",
    refused: "COPY api.messages TO STDOUT",
    accepted: "COMMENT ON TABLE api.messages IS 'A file received or made'",
  },
  {
    rule: "unchecked-sql",
    name: "a change of a large table without a rule",
    refused: "ALTER TABLE api.messages ATTACH PARTITION api.y DEFAULT",
    accepted: `ALTER TABLE api.messages ALTER COLUMN file_name SET STATISTICS 500;
      ALTER TABLE api.messages ENABLE ROW LEVEL SECURITY`,
  },
  {
    rule: "unchecked-sql",
    name: "a block in another language",
    refused: "DO LANGUAGE plpython3u $$ plpy.execute('DELETE FROM api.messages') $$",
  },
  {
    rule: "unchecked-sql",
    name: "names that no longer say their schema",
    refused: "SET LOCAL search_path = api",
  },
  {
    rule: "unchecked-sql",
    name: "a setting changed by a function",
    refused: "DO $$ BEGIN PERFORM set_config('lock_timeout', '0', true); END $$",
  },
  {
    rule: "unchecked-sql",
    name: "SQL built at run time",
    refused: "DO $$ BEGIN EXECUTE format('DROP TABLE %I', 'x'); END $$",
    accepted: "DO $$ BEGIN EXECUTE 'CREATE TABLE api.x (id integer)'; END $$",
  },
  {
    rule: "unchecked-sql",
    name: "a function whose body is elsewhere",
    refused: "SELECT api.worker_take_alert_tests('test')",
    accepted: "SELECT pgmq.create('a_queue')",
  },
  { rule: "syntax", name: "half a statement", refused: "ALTER TABLE api.messages ADD COLUMN" },
  {
    rule: "syntax",
    name: "half a statement in a DO block",
    refused: "DO $$ BEGIN UPDATE api.messages SET; x := ; END $$",
  },
];
