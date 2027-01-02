import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureLogins, type Login } from "./logins.ts";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "./testing.ts";

/*
 * The owner of the database on a managed PostgreSQL (docs/kubernetes.md): a role that may create
 * roles, and is no superuser. The tests of the other files run as a superuser, the POSTGRES_USER of
 * infra/postgres. The migrations of the package themselves are not run here: the roles they create
 * belong to the whole server, and another test has made them already.
 */
const PASSWORD = "0123456789abcdef0123456789abcdef";

describe.skipIf(TEST_DATABASE_URL === "")("an owner that is no superuser", () => {
  let database: TestDatabase;
  let owner: string;
  const roles: string[] = [];
  const role = (kind: string): string => {
    const name = `libredi_test_${kind}_${randomBytes(4).toString("hex")}`;
    roles.push(name);
    return name;
  };
  const urlOf = (user: string, password: string): string => {
    const url = new URL(database.url);
    url.username = user;
    url.password = password;
    return url.toString();
  };
  /** A group that the owner created, as the migrations create those of the services. */
  const newLogin = async (): Promise<Login> => {
    const group = role("group");
    await withClient(owner, (client) => client.query(`CREATE ROLE ${group} NOLOGIN`));
    return { role: role("login"), group, password: PASSWORD };
  };

  beforeEach(async () => {
    database = await freshDatabase();
    const name = role("owner");
    await withClient(database.url, async (client) => {
      await client.query(`CREATE ROLE ${name} LOGIN CREATEROLE PASSWORD '${PASSWORD}'`);
      await client.query(`ALTER DATABASE ${database.name} OWNER TO ${name}`);
    });
    owner = urlOf(name, PASSWORD);
  });
  afterEach(async () => {
    // The roles go once the database that refers to them has.
    await database.drop();
    const server = new URL(TEST_DATABASE_URL);
    server.pathname = "/postgres";
    await withClient(server.toString(), async (client) => {
      for (const name of roles.splice(0).reverse())
        await client.query(`DROP ROLE IF EXISTS ${name}`);
    });
  });

  it.each([
    ["a plain URL", ""],
    // node-postgres then takes the options of the URL in place of the runner's own.
    ["a URL with options of its own", "?options=-c%20application_name%3Downer"],
  ])("acts, in a migration, as the role that a migration creates: %s", async (_label, options) => {
    const acting = role("acting");
    const second = role("second");
    const directory = await mkdtemp(join(tmpdir(), "libredi-migrations-"));
    try {
      await writeFile(
        join(directory, "0001_role.sql"),
        `CREATE ROLE ${acting} NOLOGIN;\nCREATE SCHEMA own AUTHORIZATION ${acting};\n`,
      );
      await writeFile(
        join(directory, "0002_table.sql"),
        `SET LOCAL ROLE ${acting};\nCREATE TABLE own.made (id integer);\n`,
      );
      // Each migration starts from the settings of the runner, whatever the one before set.
      await writeFile(
        join(directory, "0003_second.sql"),
        `SET createrole_self_grant = '';\nSELECT 1;\n`,
      );
      await writeFile(
        join(directory, "0004_second_role.sql"),
        `CREATE ROLE ${second} NOLOGIN;\nSET LOCAL ROLE ${second};\nSELECT 1;\n`,
      );
      const connection = `${owner}${options}`;
      expect((await migrate({ connection, directory })).applied).toEqual([1, 2, 3, 4]);
    } finally {
      await rm(directory, { recursive: true });
    }
    const { rows } = await withClient(database.url, (client) =>
      client.query("SELECT tableowner FROM pg_tables WHERE schemaname = 'own'"),
    );
    expect(rows).toEqual([{ tableowner: acting }]);
  });

  it("gives the services their logins, and their new passwords at the next start", async () => {
    const login = await newLogin();
    await ensureLogins(owner, [login]);
    const changed = { ...login, password: "fedcba9876543210fedcba9876543210" };
    await ensureLogins(owner, [changed]);
    const { rows } = await withClient(urlOf(changed.role, changed.password), (client) =>
      client.query("SELECT pg_has_role(current_user, $1, 'MEMBER') AS member", [login.group]),
    );
    expect(rows).toEqual([{ member: true }]);
  });

  it("takes back the right to create roles, and refuses a login with one it cannot", async () => {
    const login = await newLogin();
    await ensureLogins(owner, [login]);
    const alter = (rights: string) =>
      withClient(database.url, (client) => client.query(`ALTER ROLE ${login.role} ${rights}`));
    await alter("CREATEROLE");
    await ensureLogins(owner, [login]);
    const { rows } = await withClient(database.url, (client) =>
      client.query("SELECT rolcreaterole FROM pg_roles WHERE rolname = $1", [login.role]),
    );
    expect(rows).toEqual([{ rolcreaterole: false }]);

    await alter("BYPASSRLS CREATEDB");
    await expect(ensureLogins(owner, [login])).rejects.toThrow(
      `the login role ${login.role} has CREATEDB, BYPASSRLS, which a service must not have and only a superuser can take back: ALTER ROLE ${login.role} NOCREATEDB NOBYPASSRLS`,
    );
  });
});
