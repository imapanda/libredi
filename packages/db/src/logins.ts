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

/**
 * Serialises the runs of `ensureLogins` on one database. Roles belong to the whole server while an
 * advisory lock belongs to a database, so runs on two databases of one server can still meet: a
 * role created by the other run in between is then updated instead (see `createOrAlter`).
 */
export const LOGINS_LOCK = 7230002n;

/**
 * What a login role may do besides logging in: nothing. Stated on every run, so that a right given
 * to the role by hand since is taken back.
 */
const ATTRIBUTES = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT";

/**
 * The share of the server's connections that the login of one service may open, in percent: several
 * replicas have room, and no service, by a fault or by its settings, leaves none to the others
 * (docs/operations.md#connections).
 */
export const LOGIN_SHARE = 75;

/** The role of the SFTP gateway (infra/postgres/20-sftpgo.sh), and its share: a replica takes 5. */
export const GATEWAY_ROLE = "sftpgo";
export const GATEWAY_SHARE = 10;

/**
 * How long PostgreSQL leaves a transaction of a login open with no statement, unless the session
 * asked for a time of its own, as those of the services do, shorter.
 */
const IDLE_IN_TRANSACTION = "10min";

/** The connections that `share` percent of the server's are, never fewer than 5. */
export const connectionsOf = (usable: number, share: number): number =>
  Math.max(5, Math.floor((usable * share) / 100));

/** What keeps one role from taking the whole server; again on every run, as its share may change. */
async function limitRole(client: pg.Client, name: string, connections: number): Promise<void> {
  const role = pg.escapeIdentifier(name);
  await client.query(`ALTER ROLE ${role} CONNECTION LIMIT ${connections}`);
  await client.query(
    `ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '${IDLE_IN_TRANSACTION}'`,
  );
}

/** The gateway's role, when there is one and this role may change it (on a managed server, not). */
async function limitGateway(client: pg.Client, usable: number): Promise<void> {
  const { rowCount } = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [
    GATEWAY_ROLE,
  ]);
  if (rowCount === 0) return;
  await client.query("SAVEPOINT limit_gateway");
  try {
    await limitRole(client, GATEWAY_ROLE, connectionsOf(usable, GATEWAY_SHARE));
    await client.query("RELEASE SAVEPOINT limit_gateway");
  } catch (error) {
    if ((error as { code?: string }).code !== INSUFFICIENT_PRIVILEGE) throw error;
    await client.query("ROLLBACK TO SAVEPOINT limit_gateway");
  }
}

const INSUFFICIENT_PRIVILEGE = "42501";

/** SQLSTATEs of a role created by another session at the same time. */
const ROLE_EXISTS = new Set(["42710", "23505"]);

/** Creates the role, or updates it when it exists, with the SCRAM verifier of its password. */
async function createOrAlter(client: pg.Client, name: string, verifier: string): Promise<void> {
  const role = pg.escapeIdentifier(name);
  const password = pg.escapeLiteral(verifier);
  const alter = `ALTER ROLE ${role} WITH ${ATTRIBUTES} PASSWORD ${password}`;
  const exists = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [name]);
  if (exists.rowCount !== 0) {
    await client.query(alter);
    return;
  }
  await client.query("SAVEPOINT create_login");
  try {
    await client.query(`CREATE ROLE ${role} WITH ${ATTRIBUTES} PASSWORD ${password}`);
    await client.query("RELEASE SAVEPOINT create_login");
  } catch (error) {
    if (!ROLE_EXISTS.has((error as { code?: string }).code ?? "")) throw error;
    await client.query("ROLLBACK TO SAVEPOINT create_login");
    await client.query(alter);
  }
}

/**
 * Creates each login role that does not exist, as a member of its group, and sets its password,
 * attributes and share of the connections (again, for one that exists). Run as a role that may create roles: the owner of
 * the database. One transaction: either every login is ready, or none changed.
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
    const { rows } = await client.query<{ usable: number }>(
      `SELECT current_setting('max_connections')::int
          - current_setting('superuser_reserved_connections')::int
          - current_setting('reserved_connections')::int AS usable`,
    );
    const usable = rows[0]?.usable ?? 0;
    for (const login of logins) {
      const groupExists = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [
        login.group,
      ]);
      if (groupExists.rowCount === 0) {
        throw new LoginError(
          `the group role ${login.group} does not exist: apply the migrations first`,
        );
      }
      await createOrAlter(client, login.role, scramVerifier(login.password));
      await limitRole(client, login.role, connectionsOf(usable, LOGIN_SHARE));
      await client.query(
        `GRANT ${pg.escapeIdentifier(login.group)} TO ${pg.escapeIdentifier(login.role)}`,
      );
    }
    await limitGateway(client, usable);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}
