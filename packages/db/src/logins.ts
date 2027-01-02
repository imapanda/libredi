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
export const PASSWORD = /^[A-Za-z0-9._~-]{16,128}$/;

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
const ATTRIBUTES = "LOGIN NOCREATEROLE INHERIT";

/**
 * The rights that only a superuser may name, even to take them back. An owner with CREATEROLE only
 * (a managed server) cannot give them either: it refuses a role that has one.
 */
const SUPERUSER_ATTRIBUTES = {
  rolsuper: "SUPERUSER",
  rolcreatedb: "CREATEDB",
  rolreplication: "REPLICATION",
  rolbypassrls: "BYPASSRLS",
} as const;

/**
 * The share of the server's connections that the login of one service may open, in percent: several
 * replicas have room, and no service, by a fault or by its settings, leaves none to the others
 * (docs/operations.md#connections).
 */
export const LOGIN_SHARE = 75;

/**
 * The role of the SFTP gateway, which owns the database of the same name (infra/postgres/20-sftpgo.sh),
 * and its share: a replica takes 5.
 */
export const GATEWAY_ROLE = "sftpgo";
export const GATEWAY_SHARE = 10;

/**
 * How long PostgreSQL leaves a transaction of a login open with no statement, unless the session
 * asked for a time of its own, as those of the services do, shorter.
 */
const IDLE_IN_TRANSACTION = "10min";

/** The fewest a role is given: two replicas of the gateway, or one that replaces another. */
const FEWEST = 10;

/** The connections that `share` percent of the server's are, never fewer than {@link FEWEST}. */
export const connectionsOf = (usable: number, share: number): number =>
  Math.max(FEWEST, Math.floor((usable * share) / 100));

/** What {@link ensureLogins} did, for the one who runs it to read. */
export interface LoginLimits {
  /** The connections each role may open. */
  readonly connections: Readonly<Record<string, number>>;
  /**
   * The gateway's role, when there is one and this role may not change it (a managed server): its
   * limits are then to be set by hand.
   */
  readonly unlimited?: string;
}

/** What keeps one role from taking the whole server; again on every run, as its share may change. */
async function limitRole(client: pg.Client, name: string, connections: number): Promise<void> {
  const role = pg.escapeIdentifier(name);
  await client.query(`ALTER ROLE ${role} CONNECTION LIMIT ${connections}`);
  await client.query(
    `ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '${IDLE_IN_TRANSACTION}'`,
  );
}

/**
 * The gateway's role, when there is one: a role that owns the database of its name. Roles belong to
 * the whole server, so another application's role of that name is left alone. Returns its
 * connections, undefined when there is no gateway, and "refused" when this role may not change it.
 */
async function limitGateway(
  client: pg.Client,
  gateway: string,
  usable: number,
): Promise<number | "refused" | undefined> {
  const { rowCount } = await client.query(
    `SELECT FROM pg_roles r JOIN pg_database d ON d.datdba = r.oid
      WHERE r.rolname = $1 AND d.datname = $1`,
    [gateway],
  );
  if (rowCount === 0) return undefined;
  const connections = connectionsOf(usable, GATEWAY_SHARE);
  await client.query("SAVEPOINT limit_gateway");
  try {
    await limitRole(client, gateway, connections);
    await client.query("RELEASE SAVEPOINT limit_gateway");
    return connections;
  } catch (error) {
    if ((error as { code?: string }).code !== INSUFFICIENT_PRIVILEGE) throw error;
    await client.query("ROLLBACK TO SAVEPOINT limit_gateway");
    return "refused";
  }
}

const INSUFFICIENT_PRIVILEGE = "42501";

/** SQLSTATEs of a role created by another session at the same time. */
const ROLE_EXISTS = new Set(["42710", "23505"]);

/**
 * Creates a login role, or updates it when it exists, with the SCRAM verifier of its password, in the
 * transaction of `client`.
 */
export async function createOrAlter(
  client: pg.Client,
  name: string,
  plainPassword: string,
): Promise<void> {
  const role = pg.escapeIdentifier(name);
  const password = pg.escapeLiteral(scramVerifier(plainPassword));
  const runner = await client.query<{ superuser: boolean }>(
    "SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user",
  );
  const superuser = runner.rows[0]?.superuser === true;
  const attributes = superuser
    ? `${ATTRIBUTES} ${Object.values(SUPERUSER_ATTRIBUTES)
        .map((right) => `NO${right}`)
        .join(" ")}`
    : ATTRIBUTES;
  const alter = `ALTER ROLE ${role} WITH ${attributes} PASSWORD ${password}`;
  const update = async (): Promise<void> => {
    if (!superuser) await refuseMoreRights(client, name);
    await client.query(alter);
  };
  const exists = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [name]);
  if (exists.rowCount !== 0) return update();
  await client.query("SAVEPOINT create_login");
  try {
    await client.query(`CREATE ROLE ${role} WITH ${attributes} PASSWORD ${password}`);
    await client.query("RELEASE SAVEPOINT create_login");
  } catch (error) {
    if (!ROLE_EXISTS.has((error as { code?: string }).code ?? "")) throw error;
    await client.query("ROLLBACK TO SAVEPOINT create_login");
    await update();
  }
}

/** Refuses an existing login role with a right that the runner, no superuser, cannot take back. */
async function refuseMoreRights(client: pg.Client, name: string): Promise<void> {
  const columns = Object.keys(SUPERUSER_ATTRIBUTES) as (keyof typeof SUPERUSER_ATTRIBUTES)[];
  const { rows } = await client.query<Record<(typeof columns)[number], boolean>>(
    `SELECT ${columns.join(", ")} FROM pg_roles WHERE rolname = $1`,
    [name],
  );
  const rights = columns.filter((column) => rows[0]?.[column] === true);
  if (rights.length === 0) return;
  const named = rights.map((column) => SUPERUSER_ATTRIBUTES[column]);
  throw new LoginError(
    `the login role ${name} has ${named.join(", ")}, which a service must not have and only a superuser can take back: ALTER ROLE ${name} ${named.map((right) => `NO${right}`).join(" ")}`,
  );
}

/**
 * Creates each login role that does not exist, as a member of its group, and sets its password,
 * attributes and share of the connections (again, for one that exists). Run as a role that may
 * create roles: the owner of the database. One transaction: either every login is ready, or none
 * changed.
 */
export async function ensureLogins(
  connection: string | pg.ClientConfig,
  logins: readonly Login[],
  /** For the tests: the gateway's role is one of the whole server. */
  gateway: string = GATEWAY_ROLE,
): Promise<LoginLimits> {
  if (logins.length === 0) return { connections: {} };
  // Two installations on one server may run this at the same time, each under the lock of its own
  // database: PostgreSQL then refuses the second change of a role, which is made again.
  for (let attempt = 1; ; attempt++) {
    try {
      return await ensureOnce(connection, logins, gateway);
    } catch (error) {
      if (attempt === 3 || !changedMeanwhile(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/** PostgreSQL has no SQLSTATE of its own for a row of its catalog that another session changed. */
export const changedMeanwhile = (error: unknown): boolean =>
  (error as { code?: string }).code === "XX000" &&
  /tuple concurrently (updated|deleted)/.test((error as Error).message);

async function ensureOnce(
  connection: string | pg.ClientConfig,
  logins: readonly Login[],
  gateway: string,
): Promise<LoginLimits> {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    const connections: Record<string, number> = {};
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOGINS_LOCK.toString()]);
    const { rows } = await client.query<{ usable: number }>(
      `SELECT current_setting('max_connections')::int
          - current_setting('superuser_reserved_connections')::int
          - coalesce(current_setting('reserved_connections', true), '0')::int AS usable`,
    );
    const usable = rows[0]?.usable;
    if (usable === undefined)
      throw new Error("PostgreSQL does not say how many connections it has");
    for (const login of logins) {
      const groupExists = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [
        login.group,
      ]);
      if (groupExists.rowCount === 0) {
        throw new LoginError(
          `the group role ${login.group} does not exist: apply the migrations first`,
        );
      }
      await createOrAlter(client, login.role, login.password);
      connections[login.role] = connectionsOf(usable, LOGIN_SHARE);
      await limitRole(client, login.role, connectionsOf(usable, LOGIN_SHARE));
      await client.query(
        `GRANT ${pg.escapeIdentifier(login.group)} TO ${pg.escapeIdentifier(login.role)}`,
      );
    }
    const limited = await limitGateway(client, gateway, usable);
    await client.query("COMMIT");
    if (typeof limited === "number") connections[gateway] = limited;
    return { connections, ...(limited === "refused" ? { unlimited: gateway } : {}) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}
