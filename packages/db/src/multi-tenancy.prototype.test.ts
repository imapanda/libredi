import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import {
  freshDatabase,
  sqlState,
  TEST_DATABASE_URL,
  type TestDatabase,
  withClient,
} from "./testing.ts";

/*
 * The ways two customers in one database could reach each other, each with the test that would catch
 * it, on the prototype of docs/adr/draft-multi-tenancy.md (packages/db/prototypes/multi-tenancy.sql).
 * Both tenants hold the same data on purpose: the same partner, the same file, the same references.
 */
const PROTOTYPE = fileURLToPath(new URL("../prototypes/multi-tenancy.sql", import.meta.url));

/** The tables that the prototype leaves open, and what each is waiting for. */
const NOT_ISOLATED: Readonly<Record<string, string>> = {
  "api.message_states": "the same for all: the lifecycle",
  "api.state_moves": "the same for all: the lifecycle",
  "api.enqueuing_moves": "the same for all: the lifecycle",
  "api.archive_objects": "one row per content: to become one per environment and content",
  "worker.schedules": "one row per environment key: to get the environment",
  "worker.alert_sends": "the worker's own: to get the environment",
  "worker.archive_removals": "named by environment key: to get the environment",
  "connectors.file_failures": "named by endpoint: to get the environment",
};

/** The functions that run as the owner of the tables, whom no policy stops, and why each does. */
const OWNER_FUNCTIONS: Readonly<Record<string, string>> = {
  "api.tenant_environments": "reads the environments for their own policy",
  "api.enter_tenant_of_message": "finds the tenant of a message before one is entered",
};

interface Tenant {
  id: number;
  test: number;
  production: number;
  partner: string;
  endpoint: string;
  flow: string;
  message: string;
  token: string;
}

/** One customer's data, written by the owner of the server, whom no policy stops. */
async function fill(client: pg.Client, key: string): Promise<Tenant> {
  const one = async <T extends object>(sql: string, values: unknown[] = []): Promise<T> =>
    (await client.query(sql, values)).rows[0] as T;
  const id = async (sql: string, values: unknown[] = []) =>
    (await one<{ id: string }>(`${sql} RETURNING id::text AS id`, values)).id;
  const tenant = Number(
    await id(
      `INSERT INTO api.tenants (key, name) VALUES ($1, $1)
        ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name`,
      [key],
    ),
  );
  // No policy stops the owner of the server, but the functions of the services it calls have theirs.
  await client.query("SELECT set_config('libredi.tenant', $1, false)", [String(tenant)]);
  const environment = async (name: string) =>
    Number(
      await id(
        `INSERT INTO api.environments (key, name, is_production, tenant_id)
          VALUES ($1, $1, $1 = 'production', $2)
          ON CONFLICT (tenant_id, key) DO UPDATE SET name = EXCLUDED.name`,
        [name, tenant],
      ),
    );
  const test = await environment("test");
  const production = await environment("production");
  const partner = await id(
    "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'A supplier')",
    [test],
  );
  await client.query(
    `INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value)
      VALUES ($1, $2, 'gln', '14', '0000000000017')`,
    [test, partner],
  );
  const endpoint = await id(
    `INSERT INTO api.endpoints (environment_id, partner_id, name, kind)
      VALUES ($1, $2, 'the same name', 'sftp-remote')`,
    [test, partner],
  );
  await client.query(
    `INSERT INTO api.endpoint_secrets (endpoint_id, field, sealed)
      VALUES ($1, 'password', 'lsec2.k1.' || repeat('A', 43) || '.' || repeat('B', 40))`,
    [endpoint],
  );
  const mapping = await id("INSERT INTO api.mappings (name, tenant_id) VALUES ('orders', $1)", [
    tenant,
  ]);
  const version = await id(
    `INSERT INTO api.mapping_versions (mapping_id, version, document, sha256)
      VALUES ($1, 1, '{}', sha256('x'))`,
    [mapping],
  );
  const flow = await id(
    `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
        message_version, source_endpoint_id)
      VALUES ($1, $2, 'orders in', 'inbound', 'ORDERS', 'D.96A', $3)`,
    [test, partner, endpoint],
  );
  await client.query("INSERT INTO api.flow_mappings VALUES ($1, 1, $2)", [flow, version]);
  await client.query(
    "INSERT INTO api.archive_objects (sha256, size) VALUES (sha256('file'), 4) ON CONFLICT DO NOTHING",
  );
  const message = await id(
    `INSERT INTO api.messages (environment_id, direction, partner_id, flow_id, endpoint_id,
        file_sha256, file_name, idempotency_key)
      VALUES ($1, 'inbound', $2, $3, $4, sha256('file'), 'orders.edi', 'the-same-key')`,
    [test, partner, flow, endpoint],
  );
  await client.query("SELECT api.try_transition($1, 'received', 'parsed', 'worker')", [message]);
  await client.query(
    `INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id,
        recipient_id, control_reference)
      VALUES ($1, 1, $2, 'inbound', 'S', 'R', '1')`,
    [message, test],
  );
  await client.query("INSERT INTO api.documents (message_id, position) VALUES ($1, 1)", [message]);
  await client.query(
    "INSERT INTO api.message_files (message_id, role, sha256) VALUES ($1, 'rendered', sha256('file'))",
    [message],
  );
  const output = await id(
    "INSERT INTO api.outputs (message_id, version, mapping_version_ids) VALUES ($1, 1, '{}')",
    [message],
  );
  await client.query(
    "INSERT INTO api.output_files (output_id, sha256, file_name) VALUES ($1, sha256('file'), 'o.csv')",
    [output],
  );
  await client.query("INSERT INTO api.deliveries (output_id, endpoint_id) VALUES ($1, $2)", [
    output,
    endpoint,
  ]);
  await client.query("SELECT api.allocate_reference($1::smallint, $2, 'interchange')", [
    test,
    partner,
  ]);
  await client.query(
    `INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id)
      VALUES ($1, 'token', 't', 'flow.update', 'flow', $2)`,
    [test, flow],
  );
  await client.query(
    `INSERT INTO api.alert_acknowledgements (environment_id, incident, token_id)
      VALUES ($1, repeat('a', 64), 't')`,
    [test],
  );
  await client.query(
    `INSERT INTO api.specifications (id, environment_id, kind, name, size, sha256, content)
      VALUES (uuidv7(), $1, 'sample', 'orders.edi', 4, sha256('file'), 'file')`,
    [test],
  );
  await client.query(
    "INSERT INTO api.alert_settings (environment_id, settings) VALUES ($1, '{\"failed\": true}')",
    [test],
  );
  await client.query(
    "INSERT INTO api.alert_tests (id, environment_id) VALUES (encode(sha256($1::text::bytea), 'hex'), $2)",
    [String(tenant), test],
  );
  const token = `token-${tenant}`;
  await client.query(
    `INSERT INTO api.tokens (id, name, role, secret_hash, created_at, tenant_id)
      VALUES ($1, 'console', 'admin', repeat('0', 64), now(), $2)`,
    [token, tenant],
  );
  return { id: tenant, test, production, partner, endpoint, flow, message, token };
}

describe.skipIf(TEST_DATABASE_URL === "")("two tenants in one database (prototype)", () => {
  let database: TestDatabase;
  let ours: Tenant;
  let theirs: Tenant;

  /** Runs `work` as a service, in the turn of a tenant (none when it is undefined), then undoes it. */
  const as = <T>(
    role: string,
    tenant: number | undefined,
    work: (client: pg.Client) => Promise<T>,
  ): Promise<T> =>
    withClient(database.url, async (client) => {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${role}`);
      if (tenant !== undefined) {
        await client.query("SELECT set_config('libredi.tenant', $1, true)", [String(tenant)]);
      }
      try {
        return await work(client);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  const rows = async (client: pg.Client, sql: string, values: unknown[] = []) =>
    (await client.query(sql, values)).rows;

  const tables = (client: pg.Client) =>
    rows(
      client,
      `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS secured,
          (SELECT json_agg(json_build_object('command', p.polcmd, 'permissive', p.polpermissive,
              'roles', (SELECT array_agg(r.rolname ORDER BY r.rolname) FROM pg_roles r
                WHERE r.oid = ANY (p.polroles))))
            FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('api', 'worker', 'connectors') ORDER BY 1`,
    ) as Promise<{ name: string; secured: boolean; policies: unknown }[]>;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    const prototype = await readFile(PROTOTYPE, "utf8");
    await withClient(database.url, async (client) => {
      await client.query(`BEGIN; ${prototype}; COMMIT`);
      ours = await fill(client, "default");
      theirs = await fill(client, "other");
    });
  });
  afterAll(() => database.drop());

  // Leak: a table added without a policy, or a second policy that opens what the first one closes.
  it("has one policy on every table, or a reason not to", async () => {
    const found = await withClient(database.url, tables);
    expect(found.length).toBeGreaterThan(25);
    for (const table of found) {
      if (table.name in NOT_ISOLATED) {
        expect(table.secured, table.name).toBe(false);
        continue;
      }
      expect(table, table.name).toEqual({
        name: table.name,
        secured: true,
        policies: [
          {
            command: "*",
            permissive: true,
            roles: ["libredi_api", "libredi_connectors", "libredi_functions", "libredi_worker"],
          },
        ],
      });
    }
    expect(Object.keys(NOT_ISOLATED).filter((name) => !found.some((t) => t.name === name))).toEqual(
      [],
    );
  });

  // Leak: a query without its WHERE. Each table holds rows of both, and a turn shows one's.
  it("shows each tenant its own rows of every table, and nobody any without a turn", async () => {
    const isolated = (await withClient(database.url, tables)).filter((t) => t.secured);
    const count = async (client: pg.Client, table: string) =>
      Number((await rows(client, `SELECT count(*) AS n FROM ${table}`))[0].n);
    for (const { name } of isolated) {
      if (name === "api.retention_floors") continue; // the owner's, and empty here
      const all = await withClient(database.url, (client) => count(client, name));
      const mine = await as("libredi_functions", ours.id, (client) => count(client, name));
      const other = await as("libredi_functions", theirs.id, (client) => count(client, name));
      expect(mine, name).toBeGreaterThan(0);
      expect(mine, name).toBe(other);
      expect(mine + other, name).toBe(all);
      expect(await as("libredi_functions", undefined, (client) => count(client, name))).toBe(0);
      expect(await as("libredi_functions", 999_999, (client) => count(client, name))).toBe(0);
    }
  });

  // Leak: a function of the services that runs as the owner of the tables.
  it("runs no function of the services as the owner of a table", async () => {
    const owners = (await withClient(database.url, (client) =>
      rows(
        client,
        `SELECT n.nspname || '.' || p.proname AS name
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef AND n.nspname IN ('api', 'worker', 'connectors')
            AND p.proowner IN (SELECT c.relowner FROM pg_class c JOIN pg_namespace m
              ON m.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND m.nspname = 'api')
          ORDER BY 1`,
      ),
    )) as { name: string }[];
    expect(owners.map((f) => f.name)).toEqual(Object.keys(OWNER_FUNCTIONS).sort());
  });

  // The same leak, by behaviour: each function is given what belongs to the other tenant.
  it("finds nothing of the other tenant through the functions of the services", async () => {
    const empty: [string, string, unknown[]][] = [
      ["libredi_worker", "SELECT * FROM api.worker_message($1)", [theirs.message]],
      ["libredi_worker", "SELECT * FROM api.worker_output_files($1)", [theirs.message]],
      ["libredi_worker", "SELECT * FROM api.worker_flow($1)", [theirs.flow]],
      ["libredi_worker", "SELECT * FROM api.worker_partner_identifiers($1)", [theirs.partner]],
      [
        "libredi_connectors",
        "SELECT * FROM connectors.endpoint_secret($1, 'password')",
        [theirs.endpoint],
      ],
    ];
    for (const [role, sql, values] of empty) {
      expect(await as(role, ours.id, (client) => rows(client, sql, values)), sql).toEqual([]);
      // And the same call finds it in its own turn: the emptiness above is the policy's.
      const own = await as(role, theirs.id, (client) => rows(client, sql, values));
      expect(own.length, sql).toBeGreaterThan(0);
    }
    const moved = await as("libredi_worker", ours.id, (client) =>
      rows(client, "SELECT api.try_transition($1, 'parsed', 'failed', 'worker') AS moved", [
        theirs.message,
      ]),
    );
    expect(moved).toEqual([{ moved: false }]);
    const refused: [string, string, unknown[]][] = [
      ["libredi_api", "SELECT api.replay_message($1, 'token', 't', NULL, 'why')", [theirs.message]],
      [
        "libredi_api",
        "SELECT * FROM api.put_endpoint_secret($1, 'secret', 'lsec2.k1.' || repeat('A', 43) || '.' || repeat('B', 40))",
        [theirs.endpoint],
      ],
      ["libredi_worker", "SELECT api.allocate_flow_reference($1)", [theirs.flow]],
    ];
    for (const [role, sql, values] of refused) {
      const state = await sqlState(() => as(role, ours.id, (client) => client.query(sql, values)));
      expect(state, sql).toMatch(/^(42501|23503|P0002)$/);
    }
  });

  // Leak: a write into the environment of another tenant.
  it("refuses a row written into an environment of the other tenant", async () => {
    const insert = (environment: number) =>
      as("libredi_api", ours.id, (client) =>
        client.query("INSERT INTO api.partners (environment_id, name) VALUES ($1, 'x')", [
          environment,
        ]),
      );
    expect((await insert(ours.test)).rowCount).toBe(1);
    expect(await sqlState(() => insert(theirs.test))).toBe("42501");
    const moved = await as("libredi_api", ours.id, (client) =>
      client.query("UPDATE api.partners SET name = 'x' WHERE id = $1", [theirs.partner]),
    );
    expect(moved.rowCount).toBe(0);
  });

  // Leak: a foreign key is checked as the owner of the table it names, whom no policy stops. A row of
  // one tenant could name a row of the other, unless the key carries the environment.
  it("lists the foreign keys that could name a row of another tenant", async () => {
    const keys = (await withClient(database.url, (client) =>
      rows(
        client,
        `SELECT k.conrelid::regclass || ' (' || (SELECT string_agg(a.attname, ', ' ORDER BY u.n)
            FROM unnest(k.conkey) WITH ORDINALITY u(attnum, n)
            JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum) || ') -> '
            || k.confrelid::regclass AS key
          FROM pg_constraint k
          JOIN pg_class t ON t.oid = k.conrelid AND t.relrowsecurity
          JOIN pg_class r ON r.oid = k.confrelid AND r.relrowsecurity
          WHERE k.contype = 'f' ORDER BY 1`,
      ),
    )) as { key: string }[];
    // A key to the row it hangs from is the one that gives it its tenant, and the policy of the
    // child refuses a parent that is not visible.
    const parent = /\((message_id|output_id|flow_id|mapping_id|interchange_id, message_id)\)/;
    const open = keys
      .map((k) => k.key)
      .filter((key) => !key.includes("environment_id") && !/-> api\.tenants$/.test(key))
      .filter((key) => !parent.test(key) && !key.startsWith("api.endpoint_secrets "));
    expect(open).toEqual([
      "api.deliveries (endpoint_id) -> api.endpoints",
      "api.flow_mappings (mapping_version_id) -> api.mapping_versions",
      "api.interchanges (duplicate_of) -> api.interchanges",
      "api.messages (duplicate_of) -> api.messages",
      "api.outputs (replay_of) -> api.outputs",
    ]);
  });

  // Leak: a turn that outlives its transaction on a connection of the pool.
  it("forgets the turn with the transaction", async () => {
    await withClient(database.url, async (client) => {
      await client.query("SET ROLE libredi_api");
      await client.query("BEGIN");
      await client.query("SELECT set_config('libredi.tenant', $1, true)", [String(ours.id)]);
      expect(await rows(client, "SELECT id FROM api.messages")).toHaveLength(1);
      await client.query("COMMIT");
      expect(await rows(client, "SELECT id FROM api.messages")).toHaveLength(0);
    });
  });

  // Leak: a job that says whose it is. The worker asks the database, by the message.
  it("enters the tenant of a message, whatever the job says", async () => {
    const seen = await as("libredi_worker", ours.id, async (client) => {
      await client.query("SELECT api.enter_tenant_of_message($1)", [theirs.message]);
      return rows(client, "SELECT id FROM api.worker_message($1)", [theirs.message]);
    });
    expect(seen).toEqual([{ id: theirs.message }]);
    const nobody = await as("libredi_worker", undefined, (client) =>
      rows(client, "SELECT api.enter_tenant_of_message(uuidv7()) AS tenant"),
    );
    expect(nobody).toEqual([{ tenant: null }]);
  });

  // What the policies do NOT stop, kept as a test so that nobody believes otherwise: the services set
  // their own turn. A compromised api reaches every tenant.
  it("does not stop a service that lies about whose turn it is", async () => {
    const found = await as("libredi_api", ours.id, async (client) => {
      await client.query("SELECT set_config('libredi.tenant', $1, true)", [String(theirs.id)]);
      return rows(client, "SELECT id FROM api.messages");
    });
    expect(found).toEqual([{ id: theirs.message }]);
  });
});
