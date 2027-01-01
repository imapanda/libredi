import type { SqlClient } from "./stores/client.ts";

/** What PostgreSQL has left for the services, and who takes it (docs/scaling.md). */
export interface ConnectionRoom {
  /** The sessions a service may open in all: max_connections, less those kept for superusers. */
  readonly usable: number;
  /** The sessions open now, the one that asks included. */
  readonly used: number;
  /** Those of them that are not of the login that asks: the other services, backups, people. */
  readonly others: number;
}

/**
 * Counts the sessions of PostgreSQL, whatever their database: they share one limit. A service does
 * not see the kind of the sessions of other logins (`backend_type` is null without
 * pg_read_all_stats): those that have a user are counted as clients.
 */
export async function connectionRoom(client: SqlClient): Promise<ConnectionRoom> {
  const { rows } = await client.query<{ usable: number; used: number; others: number }>(
    `SELECT current_setting('max_connections')::int
        - current_setting('superuser_reserved_connections')::int
        - current_setting('reserved_connections')::int AS usable,
      count(*)::int AS used,
      (count(*) FILTER (WHERE usename IS DISTINCT FROM session_user))::int AS others
    FROM pg_stat_activity
    WHERE usesysid IS NOT NULL AND coalesce(backend_type, 'client backend') = 'client backend'`,
  );
  const [room] = rows;
  if (room === undefined) throw new Error("PostgreSQL did not count its connections");
  return room;
}
