import pg from "pg";
import { createOrAlter, LOGINS_LOCK, LoginError, PASSWORD } from "./logins.ts";

/*
 * The login that an autoscaler counts the waiting jobs with: KEDA, on Kubernetes (docs/kubernetes.md,
 * "Autoscaling"). It reads when the jobs of the queues below are due, and nothing of what they hold.
 * It is no service: it has no group, and exists only where its password is set.
 */
export const AUTOSCALER_ROLE = "libredi_autoscaler";
export const AUTOSCALER_VARIABLE = "LIBREDI_AUTOSCALER_DB_PASSWORD";

/** The queues whose consumers are scaled: two of the worker's, and that of the connectors. */
export const AUTOSCALER_QUEUES = ["messages", "worker_events", "connectors_deliver"] as const;

/** The password of the autoscaler's login, or undefined when its variable is unset or empty. */
export function autoscalerPasswordFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const password = env[AUTOSCALER_VARIABLE];
  if (password === undefined || password === "") return undefined;
  if (!PASSWORD.test(password)) {
    throw new LoginError(
      `${AUTOSCALER_VARIABLE} must be 16 to 128 letters, digits, '.', '_', '~' or '-'`,
    );
  }
  return password;
}

/**
 * Creates the login of the autoscaler or sets its password again, and gives it what it reads. Run
 * after the migrations, by the same role, at each start: a queue made again is readable again. One
 * transaction.
 */
export async function ensureAutoscaler(
  connection: string | pg.ClientConfig,
  password: string,
  role: string = AUTOSCALER_ROLE,
): Promise<void> {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOGINS_LOCK.toString()]);
    await createOrAlter(client, role, password);
    const name = pg.escapeIdentifier(role);
    // Two counts every 30 seconds: what goes past this is not the autoscaler. And a count that
    // waits gives up. The role could change both settings for itself: what it may not do is below.
    await client.query(`ALTER ROLE ${name} CONNECTION LIMIT 8`);
    await client.query(`ALTER ROLE ${name} SET statement_timeout = '5s'`);
    // By the indexes of the queues, whatever the statistics say: those of a queue are soon old.
    await client.query(`ALTER ROLE ${name} SET enable_seqscan = off`);
    await client.query(`ALTER ROLE ${name} SET enable_bitmapscan = off`);
    const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name");
    // The migrations took the right to connect from everyone but the services (0001).
    await client.query(
      `GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(rows[0]?.name ?? "")} TO ${name}`,
    );
    await client.query(`GRANT USAGE ON SCHEMA pgmq TO ${name}`);
    // The queues belong to the owner of the schemas.
    await client.query("SET LOCAL ROLE libredi_owner");
    for (const queue of AUTOSCALER_QUEUES) {
      await client.query(
        `GRANT SELECT (vt, last_read_at) ON pgmq.${pg.escapeIdentifier(`q_${queue}`)} TO ${name}`,
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}
