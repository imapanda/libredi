import pg from "pg";

/*
 * The environments of an instance (#419). Every row of configuration and every message of the api
 * names one of them, and the api knows `test` and `production` (DEFAULT_ENVIRONMENTS of
 * services/api/src/configuration/model.ts). The migrations create the table only, so the migrate
 * runner creates the two rows, at each start, and keeps the name of a row that is there. It marks
 * `production` as production when an older setup left the flag off (its default): the protections
 * of production (promotion, replay) read it. It never takes the flag off a row.
 */

export interface EnvironmentRow {
  readonly key: string;
  readonly name: string;
  readonly isProduction: boolean;
}

/** The environments every instance has, as the api knows them. */
export const DEFAULT_ENVIRONMENTS: readonly EnvironmentRow[] = [
  { key: "test", name: "Test", isProduction: false },
  { key: "production", name: "Production", isProduction: true },
];

/** What ensureEnvironments did: the keys of the rows it created, and of those it marked. */
export interface EnsuredEnvironments {
  readonly created: string[];
  readonly markedProduction: string[];
}

/** Creates the environments that are missing, and marks as production those that must be. */
export async function ensureEnvironments(
  connection: string | pg.ClientConfig,
  environments: readonly EnvironmentRow[] = DEFAULT_ENVIRONMENTS,
): Promise<EnsuredEnvironments> {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    const result: EnsuredEnvironments = { created: [], markedProduction: [] };
    for (const environment of environments) {
      // Only when the row is missing: an INSERT takes a value of the identity (a smallint) even
      // when its conflict clause then does nothing, and the runner runs at every start. The
      // conflict clause stays for two runners at the same moment.
      const inserted = await client.query(
        `INSERT INTO api.environments (key, name, is_production)
          SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT FROM api.environments WHERE key = $1)
          ON CONFLICT (key) DO NOTHING`,
        [environment.key, environment.name, environment.isProduction],
      );
      if (inserted.rowCount === 1) {
        result.created.push(environment.key);
        continue;
      }
      if (!environment.isProduction) continue;
      const marked = await client.query(
        "UPDATE api.environments SET is_production = true WHERE key = $1 AND NOT is_production",
        [environment.key],
      );
      if (marked.rowCount === 1) result.markedProduction.push(environment.key);
    }
    return result;
  } finally {
    await client.end();
  }
}
