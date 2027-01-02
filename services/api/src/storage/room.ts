import type { ConnectionRoom } from "@libredi/db";

/**
 * Says at start when PostgreSQL has fewer connections free than the pool of this replica may open,
 * and refuses a pool larger than all it gives the services: under load, the requests would wait for
 * connections that never come. The pool opens them as requests need them, so a replica starts all
 * the same when they are only taken for now (docs/scaling.md#the-connections-of-postgresql).
 */
export async function checkConnections(
  room: () => Promise<ConnectionRoom>,
  pool: number,
  log: { warn(fields: object, message: string): void },
): Promise<void> {
  let free: number;
  let usable: number;
  try {
    const counted = await room();
    usable = counted.usable;
    // The query's own connection is one of the pool's.
    free = usable - counted.used + 1;
  } catch (error) {
    log.warn({ err: error }, "cannot count PostgreSQL's connections");
    return;
  }
  if (pool > usable) {
    throw new Error(
      `LIBREDI_API_DATABASE_CONNECTIONS is ${pool}, and PostgreSQL gives ${usable} connections to all the services: lower it, or raise LIBREDI_POSTGRES_MAX_CONNECTIONS (docs/scaling.md#the-connections-of-postgresql)`,
    );
  }
  if (free < pool) {
    log.warn(
      { pool, free },
      "PostgreSQL has fewer connections free than the pool of this replica may open: run fewer replicas, or raise LIBREDI_POSTGRES_MAX_CONNECTIONS (docs/scaling.md#the-connections-of-postgresql)",
    );
  }
}
