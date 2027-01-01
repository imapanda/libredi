import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  changedMeanwhile,
  connectionsOf,
  ensureLogins,
  GATEWAY_SHARE,
  LOGIN_SHARE,
  type Login,
  LoginError,
  loginsFromEnv,
  SERVICE_LOGINS,
  scramVerifier,
} from "./logins.ts";
import { migrate } from "./migrate.ts";
import {
  freshDatabase,
  sqlState,
  TEST_DATABASE_URL,
  type TestDatabase,
  withClient,
} from "./testing.ts";

const PASSWORD = "0123456789abcdef0123456789abcdef";

describe("loginsFromEnv", () => {
  it("gives a login for each service whose password is set, and none for the others", () => {
    expect(
      loginsFromEnv({ LIBREDI_API_DB_PASSWORD: PASSWORD, LIBREDI_WORKER_DB_PASSWORD: "" }),
    ).toEqual([{ role: "libredi_api_login", group: "libredi_api", password: PASSWORD }]);
    expect(loginsFromEnv({})).toEqual([]);
  });

  it("names the login role of each service after its group, as the deployments do", () => {
    for (const { role, group } of Object.values(SERVICE_LOGINS)) {
      expect(role).toBe(`${group}_login`);
    }
  });

  it.each([
    ["too short", "abc123"],
    ["a character a URL must escape", `${PASSWORD}@host`],
    ["a quote", `${PASSWORD}'`],
    ["a space", `${PASSWORD} x`],
    ["not ASCII", `${PASSWORD}é`],
  ])("refuses a password with %s, without quoting it", (_case, password) => {
    const run = () => loginsFromEnv({ LIBREDI_CONNECTORS_DB_PASSWORD: password });
    expect(run).toThrow(LoginError);
    expect(run).toThrow(/^LIBREDI_CONNECTORS_DB_PASSWORD must be/);
    try {
      run();
    } catch (error) {
      expect((error as Error).message).not.toContain(password);
    }
  });
});

describe("connectionsOf", () => {
  it("leaves room for the others whatever the size of the server, and a few to each", () => {
    // max_connections 200 and 100, less the 3 of a superuser.
    expect(connectionsOf(197, LOGIN_SHARE)).toBe(147);
    expect(connectionsOf(97, LOGIN_SHARE)).toBe(72);
    expect(connectionsOf(197, GATEWAY_SHARE)).toBe(19);
    // Never so few that a replica cannot start while another stops.
    expect(connectionsOf(20, GATEWAY_SHARE)).toBe(10);
  });
});

describe("changedMeanwhile", () => {
  it("knows a role that another installation of the server changed at the same moment", () => {
    const error = (code: string, message: string) => Object.assign(new Error(message), { code });
    expect(changedMeanwhile(error("XX000", "tuple concurrently updated"))).toBe(true);
    expect(changedMeanwhile(error("XX000", "cache lookup failed for role 7"))).toBe(false);
    expect(changedMeanwhile(error("42501", "permission denied to alter role"))).toBe(false);
  });
});

describe("scramVerifier", () => {
  it("writes the verifier of RFC 5802 in the format PostgreSQL stores", () => {
    const salt = Buffer.from("0123456789abcdef");
    const verifier = scramVerifier("pencil", salt, 4096);
    const salted = pbkdf2Sync("pencil", salt, 4096, 32, "sha256");
    const storedKey = createHash("sha256")
      .update(createHmac("sha256", salted).update("Client Key").digest())
      .digest("base64");
    const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64");
    expect(verifier).toBe(
      `SCRAM-SHA-256$4096:${salt.toString("base64")}$${storedKey}:${serverKey}`,
    );
  });

  it("takes a new salt each time, and never contains the password", () => {
    const first = scramVerifier(PASSWORD);
    expect(scramVerifier(PASSWORD)).not.toBe(first);
    expect(first).not.toContain(PASSWORD);
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("ensureLogins, on PostgreSQL", () => {
  let database: TestDatabase | undefined;
  const roles: string[] = [];
  const databases: string[] = [];
  afterEach(async () => {
    if (database !== undefined) {
      await withClient(database.url, async (client) => {
        for (const name of databases.splice(0)) {
          await client.query(`DROP DATABASE IF EXISTS ${name}`);
        }
        // The last made first: one may have been granted by the one before it.
        for (const role of roles.splice(0).reverse()) {
          await client.query(`DROP OWNED BY ${role} CASCADE`).catch(() => undefined);
          await client.query(`DROP ROLE IF EXISTS ${role}`);
        }
      });
      await database.drop();
    }
    database = undefined;
  });

  /** A login of the api with a role name of this test only: roles belong to the whole server. */
  const testLogin = (password: string): Login => {
    const role = `libredi_test_login_${randomBytes(4).toString("hex")}`;
    roles.push(role);
    return { role, group: "libredi_api", password };
  };
  const loginUrl = (login: Login, password = login.password): string => {
    const url = new URL(database?.url ?? "");
    url.username = login.role;
    url.password = password;
    return url.toString();
  };

  it("creates a login role in its group, which connects with its password", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const login = testLogin(PASSWORD);
    await ensureLogins(database.url, [login]);
    const row = await withClient(loginUrl(login), async (client) => {
      const { rows } = await client.query<{ user: string; member: boolean }>(
        "SELECT current_user AS user, pg_has_role(current_user, 'libredi_api', 'MEMBER') AS member",
      );
      return rows[0];
    });
    expect(row).toEqual({ user: login.role, member: true });
    // It is a member of its group and nothing more: no superuser, no creation of roles.
    const flags = await withClient(database.url, async (client) => {
      const { rows } = await client.query(
        "SELECT rolsuper, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = $1",
        [login.role],
      );
      return rows[0];
    });
    expect(flags).toEqual({
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolcanlogin: true,
    });
  });

  it("sets the password again when the role exists: the old one no longer connects", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const login = testLogin(PASSWORD);
    await ensureLogins(database.url, [login]);
    const changed = { ...login, password: "fedcba9876543210fedcba9876543210" };
    await ensureLogins(database.url, [changed]);
    await ensureLogins(database.url, [changed]);
    expect(await withClient(loginUrl(changed), async () => "connected")).toBe("connected");
    expect(await sqlState(() => withClient(loginUrl(login), async () => undefined))).toBe("28P01");
  });

  it("takes back a right given to an existing role by hand", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const login = testLogin(PASSWORD);
    await withClient(database.url, async (client) => {
      await client.query(`CREATE ROLE ${login.role} NOLOGIN CREATEROLE CREATEDB`);
    });
    await ensureLogins(database.url, [login]);
    const flags = await withClient(database.url, async (client) => {
      const { rows } = await client.query(
        "SELECT rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = $1",
        [login.role],
      );
      return rows[0];
    });
    expect(flags).toEqual({ rolcreaterole: false, rolcreatedb: false, rolcanlogin: true });
    expect(await withClient(loginUrl(login), async () => "connected")).toBe("connected");
  });

  /** A gateway of this test only: a role, and the database of its name that it owns. */
  const testGateway = async (owns: boolean): Promise<string> => {
    const name = `libredi_test_gateway_${randomBytes(4).toString("hex")}`;
    await withClient(database?.url ?? "", async (client) => {
      await client.query(`CREATE ROLE ${name}`);
      if (owns) await client.query(`CREATE DATABASE ${name} OWNER ${name}`);
    });
    databases.push(name);
    roles.push(name);
    return name;
  };
  const limitsOf = (role: string) =>
    withClient(database?.url ?? "", async (client) => {
      const { rows } = await client.query<{ most: number; settings: string[] | null }>(
        "SELECT rolconnlimit AS most, rolconfig AS settings FROM pg_roles WHERE rolname = $1",
        [role],
      );
      return rows[0];
    });

  it("gives each login and the gateway a share of the connections, and an end to a transaction left open", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const login = testLogin(PASSWORD);
    const gateway = await testGateway(true);
    const usable = await withClient(database.url, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        `SELECT current_setting('max_connections')::int
            - current_setting('superuser_reserved_connections')::int
            - current_setting('reserved_connections')::int AS n`,
      );
      return rows[0]?.n as number;
    });
    const shares = {
      [login.role]: connectionsOf(usable, LOGIN_SHARE),
      [gateway]: connectionsOf(usable, GATEWAY_SHARE),
    };
    expect(await ensureLogins(database.url, [login], gateway)).toEqual({ connections: shares });
    for (const [role, most] of Object.entries(shares)) {
      expect(await limitsOf(role)).toEqual({
        most,
        settings: ["idle_in_transaction_session_timeout=10min"],
      });
    }
    // The services ask for a time of their own, which wins.
    const own = new URL(loginUrl(login));
    own.searchParams.set("options", "-c idle_in_transaction_session_timeout=240000");
    const shown = await withClient(own.toString(), async (client) => {
      const { rows } = await client.query("SHOW idle_in_transaction_session_timeout");
      return rows[0];
    });
    expect(shown).toEqual({ idle_in_transaction_session_timeout: "4min" });
  });

  it("leaves alone a role of the gateway's name that owns no database of that name", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const login = testLogin(PASSWORD);
    const stranger = await testGateway(false);
    const done = await ensureLogins(database.url, [login], stranger);
    expect(Object.keys(done.connections)).toEqual([login.role]);
    expect(await limitsOf(stranger)).toEqual({ most: -1, settings: null });
  });

  it("says so when it may not change the gateway's role, and sets the logins all the same", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const login = testLogin(PASSWORD);
    const gateway = await testGateway(true);
    // The owner of a managed server: it creates roles, and has no power over another's.
    const owner = testLogin(PASSWORD);
    await withClient(database.url, async (client) => {
      await client.query(`CREATE ROLE ${owner.role} LOGIN CREATEROLE PASSWORD '${PASSWORD}'`);
      await client.query(`GRANT libredi_api TO ${owner.role} WITH ADMIN OPTION`);
    });
    const done = await ensureLogins(loginUrl(owner), [login], gateway);
    expect(done.unlimited).toBe(gateway);
    expect(Object.keys(done.connections)).toEqual([login.role]);
    expect(await limitsOf(gateway)).toEqual({ most: -1, settings: null });
    expect((await limitsOf(login.role))?.most).toBe(done.connections[login.role]);
  });

  it("refuses the connection past the share of a login, and leaves the others theirs", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const login = testLogin(PASSWORD);
    const other = testLogin(PASSWORD);
    await ensureLogins(database.url, [login, other]);
    await withClient(database.url, (client) =>
      client.query(`ALTER ROLE ${login.role} CONNECTION LIMIT 1`),
    );
    await withClient(loginUrl(login), async () => {
      expect(await sqlState(() => withClient(loginUrl(login), async () => undefined))).toBe(
        "53300",
      );
      expect(await withClient(loginUrl(other), async () => "connected")).toBe("connected");
    });
  });

  it("changes nothing when a group is missing: the migrations come first", async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const first = testLogin(PASSWORD);
    const orphan = { ...testLogin(PASSWORD), group: "libredi_no_such_group" };
    await expect(ensureLogins(database.url, [first, orphan])).rejects.toThrow(
      "the group role libredi_no_such_group does not exist: apply the migrations first",
    );
    const created = await withClient(database.url, async (client) => {
      const { rowCount } = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [
        first.role,
      ]);
      return rowCount;
    });
    expect(created).toBe(0);
  });
});
