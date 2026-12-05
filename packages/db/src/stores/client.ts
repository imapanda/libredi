/** What the stores need of a connection: one, as pg.Client, a pool client or PGlite. */
export interface SqlClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[] }>;
}

/** A bigint id from text: the ports name rows by strings. */
export function bigintId(value: string, what: string): string {
  if (!/^[1-9][0-9]{0,18}$/.test(value))
    throw new RangeError(`${what} ${JSON.stringify(value)} is not the id of a row`);
  return value;
}
