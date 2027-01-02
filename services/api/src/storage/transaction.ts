import type pg from "pg";

/**
 * Runs `work` on one connection of the pool, in one transaction. What `work` throws is what the
 * caller gets, also when the connection was lost and ROLLBACK fails in turn; the pool then drops
 * that connection rather than hand it to the next request.
 */
export async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollback) {
      broken = rollback as Error;
    }
    throw error;
  } finally {
    client.release(broken);
  }
}
