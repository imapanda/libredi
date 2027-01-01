import type pg from "pg";

/*
 * Who may connect to the database: the roles of Libredi, and no other role of its server unless the
 * operator grants it that right by name (for monitoring). 0001 closes it to PUBLIC once, but
 * PostgreSQL keeps that outside what a dump holds: a database made again from a backup is open to
 * every role until somebody closes it. The runner does, each time it runs.
 */

const ROLES = ["libredi_owner", "libredi_api", "libredi_worker", "libredi_connectors"];

/**
 * Lets the roles of Libredi connect to the database of `client`, and takes that right from PUBLIC,
 * in the caller's transaction. Changes nothing when it is already so. Says whether
 * it was open.
 */
export async function closeDatabase(client: pg.Client): Promise<boolean> {
  const { rows } = await client.query<{ database: string; open: boolean; refused: string[] }>(
    `SELECT current_database() AS database,
        has_database_privilege('public', current_database(), 'CONNECT') AS open,
        ARRAY(SELECT r.rolname::text FROM pg_roles r WHERE r.rolname = ANY ($1)
          AND NOT EXISTS (
            SELECT FROM pg_database d, aclexplode(d.datacl) AS a
            WHERE d.datname = current_database() AND a.grantee = r.oid
              AND a.privilege_type = 'CONNECT')) AS refused`,
    [ROLES],
  );
  const state = rows[0];
  if (state === undefined) return false;
  const database = state.database.replaceAll('"', '""');
  if (state.refused.length > 0) {
    await client.query(`GRANT CONNECT ON DATABASE "${database}" TO ${state.refused.join(", ")}`);
  }
  if (state.open) await client.query(`REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`);
  return state.open;
}
