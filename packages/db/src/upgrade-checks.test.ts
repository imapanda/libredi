import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * The checks that scripts/check-upgrade.sh runs on the database of the version upgraded from. Each
 * is tried on the schema of that version, then on the latest. file-names.sql is tested with the
 * worker, which has the rules it repeats.
 */

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const check = (name: string) =>
  readFile(new URL(`../../../scripts/upgrade-checks/${name}.sql`, import.meta.url), "utf8");

/** The rows of a check, run as scripts/check-upgrade.sh runs it: where nothing can be written. */
async function rowsOf(pool: pg.Pool, name: string): Promise<unknown[][]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const { rows } = await client.query({ text: await check(name), rowMode: "array" });
    await client.query("ROLLBACK");
    return rows;
  } finally {
    client.release();
  }
}

/** A database with the migrations before `first`, as an older version left it. */
async function databaseBefore(first: string): Promise<TestDatabase> {
  const database = await freshDatabase();
  const directory = await mkdtemp(join(tmpdir(), `libredi-before-${first}-`));
  try {
    for (const name of await readdir(MIGRATIONS)) {
      if (name.endsWith(".sql") && name < first)
        await cp(join(MIGRATIONS, name), join(directory, name));
    }
    await migrate({ connection: database.url, directory });
  } catch (error) {
    await database.drop();
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return database;
}

describe.skipIf(TEST_DATABASE_URL === "")("the check of the files a partner gets", () => {
  let database: TestDatabase;
  let pool: pg.Pool;

  const EXPECTED = [
    [
      "Partner A",
      "on trial",
      "its interchanges are marked as tests, and would be real ones",
      "envelope.test",
    ],
    [
      "Partner A",
      "on trial, in words",
      "its interchanges are marked as tests, and would be real ones",
      "envelope.test",
    ],
    [
      "Partner A",
      "renamed",
      "the names of its files would take the id of the message",
      "fileNames",
    ],
    [
      "Partner B",
      "orders",
      "the names of its CONTRLs would take the id of the message",
      "acknowledgements.fileNames",
    ],
  ].map((row) => ["production", ...row]);

  beforeAll(async () => {
    // 1.0.0-rc.1, the version whose flows change, had the migrations before 0022.
    database = await databaseBefore("0022");
    pool = new pg.Pool({ connectionString: database.url, max: 2 });
    await pool.query(
      `INSERT INTO api.environments (key, name)
        SELECT key, key FROM unnest(ARRAY['test', 'production']) AS key ON CONFLICT DO NOTHING`,
    );
    for (const environment of ["test", "production"]) {
      for (const partner of ["Partner A", "Partner B"]) {
        await pool.query(
          "INSERT INTO api.partners (environment_id, name) SELECT id, $2 FROM api.environments WHERE key = $1",
          [environment, partner],
        );
      }
    }
    let type = 0;
    const flow = (
      environment: string,
      partner: string,
      name: string,
      direction: "inbound" | "outbound",
      settings: unknown,
      columns: { enabled?: boolean; acknowledgement?: string } = {},
    ) =>
      pool.query(
        `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version, settings, enabled, acknowledgement)
          SELECT p.environment_id, p.id, $3, $4, $5, 'D.96A', $6::jsonb, $7, $8
          FROM api.partners p JOIN api.environments e ON e.id = p.environment_id
          WHERE e.key = $1 AND p.name = $2`,
        [
          environment,
          partner,
          name,
          direction,
          `TYPE${type++}`,
          JSON.stringify(settings),
          columns.enabled ?? true,
          columns.acknowledgement ?? "none",
        ],
      );
    const trial = { envelope: { test: true } };
    const contrl = { acknowledgements: { endpoint: "partner", fileNames: "per-message" } };
    await flow("production", "Partner A", "on trial", "outbound", trial);
    await flow("production", "Partner A", "on trial, in words", "outbound", {
      envelope: { test: "yes" },
    });
    await flow("production", "Partner A", "renamed", "outbound", { fileNames: "per-message" });
    await flow("production", "Partner B", "orders", "inbound", contrl, {
      acknowledgement: "contrl",
    });
    // Nothing of these changes: in test, turned off, or said otherwise.
    await flow("test", "Partner A", "trial of test", "outbound", trial);
    await flow("production", "Partner A", "stopped", "outbound", trial, { enabled: false });
    await flow("production", "Partner A", "live", "outbound", {
      envelope: { test: false },
      fileNames: "as-configured",
    });
    await flow("production", "Partner A", "no mark", "outbound", { envelope: { test: null } });
    await flow("production", "Partner B", "answers nothing", "inbound", contrl);
    // Inbound, the setting is of the ERP's files, and did the same in that version.
    await flow("production", "Partner B", "to the ERP", "inbound", { fileNames: "per-message" });
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("lists the production flows of 1.0.0-rc.1 that would send something else", async () => {
    expect(await rowsOf(pool, "partner-files")).toEqual(EXPECTED);
  });

  it("reads the same once the database is migrated to the latest version", async () => {
    await migrate({ connection: database.url });
    expect(await rowsOf(pool, "partner-files")).toEqual(EXPECTED);
  });
});

/*
 * The upgrade that brings migration 0019 (the worker refuses an inbound file whose sender is not
 * one of its partner's identifiers) or 0034 (nor one another partner could own too).
 */
describe.skipIf(TEST_DATABASE_URL === "")("the pre-upgrade check of senders", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let made = 0;

  const one = async <T extends Record<string, unknown>>(sql: string, values: unknown[] = []) =>
    (await pool.query<T>(sql, values)).rows[0] as T;

  const environment = async (key: string) =>
    Number(
      (
        await one<{ id: number }>(
          "INSERT INTO api.environments (key, name) VALUES ($1, $1) RETURNING id",
          [key],
        )
      ).id,
    );

  const partner = async (env: number, name: string, identifiers: [string, string][] = []) => {
    const id = (
      await one<{ id: string }>(
        "INSERT INTO api.partners (environment_id, name) VALUES ($1, $2) RETURNING id",
        [env, name],
      )
    ).id;
    for (const [value, qualifier] of identifiers) {
      await pool.query(
        "INSERT INTO api.partner_identifiers (environment_id, partner_id, scheme, qualifier, value) VALUES ($1, $2, 'edifact', $3, $4)",
        [env, id, qualifier, value],
      );
    }
    return id;
  };

  const flow = (env: number, partnerId: string, direction: "inbound" | "outbound") =>
    pool.query(
      "INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version) VALUES ($1, $2, $3, $4, 'ORDERS', 'D96A')",
      [env, partnerId, `flow ${made++}`, direction],
    );

  /** An inbound file of `daysAgo` days, with an interchange from each of `senders`. */
  const file = async (
    env: number,
    partnerId: string | null,
    senders: [string, string][],
    daysAgo = 1,
    endpointId: string | null = null,
  ) => {
    const sha = createHash("sha256").update(`upgrade check ${made++}`).digest();
    await pool.query("INSERT INTO api.archive_objects (sha256, size) VALUES ($1, 1)", [sha]);
    const id = (
      await one<{ id: string }>(
        `INSERT INTO api.messages (environment_id, direction, partner_id, endpoint_id, file_sha256, received_at)
          VALUES ($1, 'inbound', $2, $3, $4, now() - make_interval(days => $5)) RETURNING id`,
        [env, partnerId, endpointId, sha, daysAgo],
      )
    ).id;
    for (const [position, [value, qualifier]] of senders.entries()) {
      await pool.query(
        "INSERT INTO api.interchanges (message_id, position, environment_id, direction, sender_id, sender_qualifier, recipient_id, control_reference) VALUES ($1, $2, $3, 'inbound', $4, $5, 'US', $6)",
        [id, position + 1, env, value, qualifier, String(made++)],
      );
    }
  };

  const endpoint = async (env: number, name: string, partnerId: string | null) =>
    (
      await one<{ id: string }>(
        "INSERT INTO api.endpoints (environment_id, partner_id, name, kind) VALUES ($1, $2, $3, 'sftp-folder') RETURNING id",
        [env, partnerId, name],
      )
    ).id;

  beforeAll(async () => {
    database = await databaseBefore("0019");
    pool = new pg.Pool({ connectionString: database.url, max: 2 });

    const test = await environment("test");
    const production = await environment("production");
    // A: an inbound flow and no identifier.
    await flow(test, await partner(test, "Partner A"), "inbound");
    // B: one identifier, qualified 14. Its files say it, or another sender (twice lately, once
    // long ago), or its value under another qualifier or none, or it in one interchange of two.
    const b = await partner(test, "Partner B", [["5412345000013", "14"]]);
    await file(test, b, [["5412345000013", "14"]]);
    await file(test, b, [["OTHER", "ZZ"]]);
    await file(test, b, [["OTHER", "ZZ"]], 10);
    await file(test, b, [["OLD", "ZZ"]], 120);
    await file(test, b, [["5412345000013", "ZZ"]]);
    await file(test, b, [["5412345000013", ""]]);
    await file(test, b, [
      ["5412345000013", "14"],
      ["TWO", "ZZ"],
    ]);
    // C: an identifier without qualifier matches the value under any qualifier, in its case only.
    const c = await partner(production, "Partner C", [["C-ID", ""]]);
    await file(production, c, [["C-ID", "ZZ"]]);
    await file(production, c, [["c-id", "ZZ"]]);
    // D: no identifier and an outbound flow: its acknowledgements come back.
    await flow(test, await partner(test, "Partner D"), "outbound");
    // E: no identifier and no flow, but files lately.
    await file(test, await partner(test, "Partner E"), [["E-ID", ""]]);
    // F: no identifier and an inbound flow, but no longer active: nothing comes from it.
    const f = await partner(test, "Partner F");
    await flow(test, f, "inbound");
    await pool.query("UPDATE api.partners SET active = false WHERE id = $1", [f]);
    // G: no identifier and only an endpoint.
    await endpoint(test, "g-in", await partner(test, "Partner G"));
    // H: no identifier and a flow that is disabled.
    const h = await partner(test, "Partner H");
    await flow(test, h, "inbound");
    await pool.query("UPDATE api.flows SET enabled = false WHERE partner_id = $1", [h]);
    // I and J: one sender could be either's, since I's identifier has no qualifier; K, the same
    // value in production, and L, the same value under another qualifier than J's, are apart.
    await partner(test, "Partner I", [["SHARED", ""]]);
    await partner(test, "Partner J", [["SHARED", "14"]]);
    await partner(production, "Partner K", [["SHARED", ""]]);
    await partner(test, "Partner L", [["OWN", "14"]]);
    await partner(test, "Partner M", [["OWN", "ZZ"]]);
    // Files from no partner: posted to the api, or through an endpoint of the ERP.
    await file(test, null, [["X", ""]]);
    await file(test, null, []);
    await file(production, null, [["Y", ""]], 1, await endpoint(production, "gateway", null));
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  const NO_IDENTIFIERS = "add the identifier its interchanges give as sender (UNB)";
  const EXPECTED = [
    [
      "production",
      "",
      "inbound files without a partner",
      "1 files of the last 90 days, through endpoint gateway",
    ],
    [
      "production",
      "Partner C",
      "a sender that is none of its identifiers",
      "sender c-id (qualifier ZZ), in 1 files of the last 90 days",
    ],
    [
      "test",
      "",
      "inbound files without a partner",
      "2 files of the last 90 days, posted to the api without partnerId",
    ],
    ["test", "Partner A", "no identifiers", NO_IDENTIFIERS],
    [
      "test",
      "Partner B",
      "a sender that is none of its identifiers",
      "sender 5412345000013 (qualifier ZZ), in 1 files of the last 90 days",
    ],
    [
      "test",
      "Partner B",
      "a sender that is none of its identifiers",
      "sender 5412345000013, in 1 files of the last 90 days",
    ],
    [
      "test",
      "Partner B",
      "a sender that is none of its identifiers",
      "sender OTHER (qualifier ZZ), in 2 files of the last 90 days",
    ],
    [
      "test",
      "Partner B",
      "a sender that is none of its identifiers",
      "sender TWO (qualifier ZZ), in 1 files of the last 90 days",
    ],
    ["test", "Partner D", "no identifiers", NO_IDENTIFIERS],
    [
      "test",
      "Partner I",
      "an identifier that names another partner too",
      "identifier SHARED also names partner Partner J",
    ],
    [
      "test",
      "Partner J",
      "an identifier that names another partner too",
      "identifier SHARED (qualifier 14) also names partner Partner I",
    ],
    ["test", "Partner E", "no identifiers", NO_IDENTIFIERS],
    ["test", "Partner G", "no identifiers", NO_IDENTIFIERS],
  ];
  // The order of the rows is the collation's: compared as a set.
  const sorted = (rows: unknown[][]) => rows.map((row) => JSON.stringify(row)).sort();

  it("lists, on the schema before 0019, what the worker will refuse after it", async () => {
    expect(sorted(await rowsOf(pool, "senders"))).toEqual(sorted(EXPECTED));
  });

  // 0019 changes none of the tables the check reads: this keeps a later migration from doing so
  // without the check being looked at again.
  it("reads the same once the database is migrated to the latest version", async () => {
    await migrate({ connection: database.url });
    expect(sorted(await rowsOf(pool, "senders"))).toEqual(sorted(EXPECTED));
  });
});

/*
 * scripts/upgrade-checks/erp-formats.sql: the formats that @libredi/erp-formats took in 1.0.0-rc.1
 * and refuses now. Tried on the schema before 0019, as the check above, and after every migration.
 */
describe.skipIf(TEST_DATABASE_URL === "")("the pre-upgrade check of ERP formats", () => {
  const ERP_FORMATS = fileURLToPath(
    new URL("../../../scripts/upgrade-checks/erp-formats.sql", import.meta.url),
  );
  let database: TestDatabase;
  let pool: pg.Pool;
  let before: string;

  beforeAll(async () => {
    database = await freshDatabase();
    before = await mkdtemp(join(tmpdir(), "libredi-before-0019-"));
    for (const name of await readdir(MIGRATIONS)) {
      if (name.endsWith(".sql") && name < "0019")
        await cp(join(MIGRATIONS, name), join(before, name));
    }
    await migrate({ connection: database.url, directory: before });
    pool = new pg.Pool({ connectionString: database.url, max: 2 });
    await pool.query("INSERT INTO api.environments (key, name) VALUES ('test', 'test')");
    await pool.query(
      "INSERT INTO api.partners (environment_id, name) SELECT id, 'Partner A' FROM api.environments",
    );
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
    await rm(before, { recursive: true, force: true });
  });

  let made = 0;
  const flow = (name: string, settings: object) =>
    pool.query(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version, settings)
        SELECT environment_id, id, $1, 'inbound', 'ORDERS', $2, $3 FROM api.partners`,
      [name, `D${made++}`, settings],
    );
  const fixedWidth = (...columns: object[]) => ({
    format: { format: "fixed-width", files: [{ name: "f", records: [{ name: "line", columns }] }] },
  });
  const check = async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const { rows } = await client.query<Record<string, string>>(
        await readFile(ERP_FORMATS, "utf8"),
      );
      await client.query("ROLLBACK");
      return rows.map((row) => [row["environment"], row["partner"], row["problem"], row["detail"]]);
    } finally {
      client.release();
    }
  };

  it("lists the columns and the quotes to correct, and no other flow", async () => {
    await flow("no format", {});
    await flow("not a format", { format: { format: "fixed-width", files: "none" } });
    await flow("sound", {
      ...fixedWidth(
        { name: "A", type: "integer", pad: "0" },
        { name: "B", type: "decimal" },
        { name: "C", type: "decimal", pad: " " },
        { name: "D", pad: "*", align: "right" },
      ),
    });
    await flow("padded", {
      ...fixedWidth(
        { name: "QTY", type: "integer", pad: "1" },
        { name: "AMOUNT", type: "decimal", pad: "-" },
      ),
    });
    await flow("quoted", { format: { format: "csv", quote: "-", files: [] } });
    await flow("quoted without the guard", {
      format: { format: "csv", quote: "-", formulaGuard: "none", files: [] },
    });
    await flow("ordinary", { format: { format: "csv", quote: "'", files: [] } });
    const expected = [
      [
        "test",
        "Partner A",
        "a column of numbers padded with a character that may be part of a number",
        'flow padded, record line, column AMOUNT: pad "-" must be a space or 0',
      ],
      [
        "test",
        "Partner A",
        "a column of numbers padded with a character that may be part of a number",
        'flow padded, record line, column QTY: pad "1" must be a space or 0',
      ],
      [
        "test",
        "Partner A",
        "a quote that starts a formula",
        'flow quoted: quote "-" must be another character, or formulaGuard none',
      ],
    ];
    expect(await check()).toEqual(expected);
    // On the database of a version in between too.
    await migrate({ connection: database.url });
    expect(await check()).toEqual(expected);
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the pre-upgrade check of the sources", () => {
  it("lists the flows that share an endpoint, and those that use another partner's (#679, #781)", async () => {
    const database = await freshDatabase();
    const pool = new pg.Pool({ connectionString: database.url, max: 1 });
    try {
      await migrate({ connection: database.url });
      await pool.query(`
        INSERT INTO api.environments (key, name) VALUES ('test', 'Test');
        INSERT INTO api.partners (environment_id, name)
          SELECT e.id, x.name FROM api.environments e, unnest(ARRAY['A', 'B', 'C']) AS x (name);
        INSERT INTO api.endpoints (environment_id, name, kind)
          SELECT e.id, x.name, 'local-folder'
            FROM api.environments e, unnest(ARRAY['shared', 'alone']) AS x (name);
        INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type,
            message_version, source_endpoint_id, enabled)
          SELECT p.environment_id, p.id, 'To ' || p.name, f.direction, f.type, 'D96A', n.id, f.enabled
            FROM (VALUES ('A', 'outbound', 'DESADV', 'shared', true),
              ('B', 'outbound', 'DESADV', 'shared', true), ('C', 'outbound', 'DESADV', 'shared', false),
              ('C', 'outbound', 'INVOIC', 'alone', true), ('A', 'inbound', 'ORDERS', 'alone', true),
              ('B', 'inbound', 'ORDERS', 'alone', true)) AS f (partner, direction, type, source, enabled)
            JOIN api.partners p ON p.name = f.partner JOIN api.endpoints n ON n.name = f.source
            ORDER BY p.name`);
      const check = async (name: string) => {
        const file = new URL(`../../../scripts/upgrade-checks/${name}.sql`, import.meta.url);
        const query = await readFile(fileURLToPath(file), "utf8");
        return (await pool.query({ text: query, rowMode: "array" })).rows;
      };
      expect(await check("shared-sources")).toEqual([["test", "shared", "To A (A)", "To B (B)"]]);

      // Of the flows that use the endpoint of another partner (#781), those that run.
      expect(await check("partner-endpoints")).toEqual([]);
      await pool.query(`
        INSERT INTO api.endpoints (environment_id, name, kind, partner_id)
          SELECT environment_id, 'out-' || name, 'local-folder', id FROM api.partners;
        UPDATE api.flows SET destination_endpoint_id = (SELECT id FROM api.endpoints WHERE name = 'out-B')
          WHERE name IN ('To A', 'To B') AND direction = 'outbound';
        UPDATE api.flows SET destination_endpoint_id = (SELECT id FROM api.endpoints WHERE name = 'out-A')
          WHERE name = 'To C' AND NOT enabled;
        UPDATE api.flows SET acknowledgement = 'contrl',
            settings = '{"acknowledgements":{"endpoint":"out-C"}}'
          WHERE name = 'To B' AND direction = 'inbound'`);
      expect(await check("partner-endpoints")).toEqual([
        ["test", "To A", "A", "out-B", "B"],
        ["test", "To B", "B", "out-C", "C"],
      ]);
    } finally {
      await pool.end();
      await database.drop();
    }
  });
});
