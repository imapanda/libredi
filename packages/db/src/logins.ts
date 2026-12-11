import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import pg from "pg";

/*
 * The login roles the services connect with. The migrations create group roles without a login
 * (0001); a deployment gives each service a login role, member of its group, so that no password
 * is in a migration and a password changes without one. `ensureLogins` does it from the passwords
 * of the deployment (compose.yaml: the `migrate` service), and again at each start, so that a
 * password changed in `.env` is the one PostgreSQL checks.
 */

/** The services that connect to PostgreSQL, the login role of each, and its group. */
export const SERVICE_LOGINS = {
  api: { role: "libredi_api_login", group: "libredi_api", env: "LIBREDI_API_DB_PASSWORD" },
  worker: {
    role: "libredi_worker_login",
    group: "libredi_worker",
    env: "LIBREDI_WORKER_DB_PASSWORD",
  },
  connectors: {
    role: "libredi_connectors_login",
    group: "libredi_connectors",
    env: "LIBREDI_CONNECTORS_DB_PASSWORD",
  },
} as const;

export interface Login {
  /** The login role, created when it does not exist. */
  readonly role: string;
  /** The group role of the migrations it is a member of. */
  readonly group: string;
  readonly password: string;
}

/** A password that cannot be used as is: what to fix is in the message, never the password. */
export class LoginError extends Error {
  override readonly name = "LoginError";
}

/*
 * Passwords go into the URL each service reads (postgres://role:password@host/db), so they keep
 * to the characters a URL needs no escape for, and are long enough to be random.
 * scripts/init-env.sh generates 48 hexadecimal digits.
 */
const PASSWORD = /^[A-Za-z0-9._~-]{16,128}$/;

/**
 * The logins whose password variable is set (`LIBREDI_API_DB_PASSWORD`...). A service whose
 * variable is unset or empty gets none.
 */
export function loginsFromEnv(env: Readonly<Record<string, string | undefined>>): Login[] {
  const logins: Login[] = [];
  for (const { role, group, env: name } of Object.values(SERVICE_LOGINS)) {
    const password = env[name];
    if (password === undefined || password === "") continue;
    if (!PASSWORD.test(password)) {
      throw new LoginError(
        `${name} must be 16 to 128 letters, digits, '.', '_', '~' or '-' (scripts/init-env.sh generates one)`,
      );
    }
    logins.push({ role, group, password });
  }
  return logins;
}

/**
 * The SCRAM-SHA-256 verifier of a password, as PostgreSQL stores it (RFC 5802, RFC 7677). Sent
 * instead of the password, so that the password itself never reaches the server, its logs or
 * its statistics. The password is ASCII (see `PASSWORD`), which SASLprep leaves as it is.
 */
export function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** Serialises the runs of `ensureLogins`: roles belong to the whole server, not to a database. */
export const LOGINS_LOCK = 7230002n;

/**
 * Creates each login role that does not exist, as a member of its group, and sets its password
 * (again, for one that exists). Run as a role that may create roles: the owner of the database.
 * One transaction: either every login is ready, or none changed.
 */
export async function ensureLogins(
  connection: string | pg.ClientConfig,
  logins: readonly Login[],
): Promise<void> {
  if (logins.length === 0) return;
  const client = new pg.Client(connection);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOGINS_LOCK.toString()]);
    for (const login of logins) {
      const role = pg.escapeIdentifier(login.role);
      const group = pg.escapeIdentifier(login.group);
      const groupExists = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [
        login.group,
      ]);
      if (groupExists.rowCount === 0) {
        throw new LoginError(
          `the group role ${login.group} does not exist: apply the migrations first`,
        );
      }
      const password = pg.escapeLiteral(scramVerifier(login.password));
      const exists = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [login.role]);
      await client.query(
        exists.rowCount === 0
          ? `CREATE ROLE ${role} LOGIN PASSWORD ${password}`
          : `ALTER ROLE ${role} WITH LOGIN PASSWORD ${password}`,
      );
      await client.query(`GRANT ${group} TO ${role}`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}
