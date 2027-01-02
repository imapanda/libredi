import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate, readMigrations } from "../migrate.ts";
import { measuredCosts } from "../migration-cost.ts";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase, withClient } from "../testing.ts";
import { lintMigrations } from "./lint.ts";
import { type Observation, observe } from "./observe.ts";
import type { Finding } from "./rules.ts";
import { SIZE_SAMPLES } from "./samples.ts";
import { BOUNDED_TABLES, FIRST_RELEASE } from "./tables.ts";

const MERGED = await readMigrations();

/** The large tables that a migration read or wrote whole. */
const costly = ({ rewritten, readWhole }: Observation) =>
  [...new Set([...rewritten, ...readWhole])].filter((table) => !BOUNDED_TABLES.has(table)).sort();

describe.skipIf(TEST_DATABASE_URL === "")("the linter, against what PostgreSQL does", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
  }, 60_000);
  afterAll(async () => {
    await database?.drop();
  });

  /** What `sql` does on the migrated database, which it leaves as it was. */
  const run = (sql: string) =>
    withClient(database.url, async (client) => {
      await client.query("BEGIN; SET LOCAL ROLE libredi_owner");
      try {
        return await observe(client, sql);
      } finally {
        await client.query("ROLLBACK");
      }
    });

  it.each(SIZE_SAMPLES)("$rule: $name reads or rewrites a large table", async (sample) => {
    const seen = await run(sample.refused);
    const large = sample.table ?? "api.messages";
    if (sample.rule === "table-rewrite") expect(seen.rewritten).toContain(large);
    else expect(seen.readWhole).toContain(large);
    // A change of rows locks the rows; the others stop every write of the table.
    if (sample.rule !== "large-data-change") expect(seen.blocked).toContain(large);
  });

  it.each(SIZE_SAMPLES.filter((sample) => sample.accepted !== undefined))(
    "$rule: the other form of $name does not",
    async (sample) => {
      expect(costly(await run(sample.accepted ?? ""))).toEqual([]);
    },
  );

  it("lets a constraint be validated on its own, and not after a stronger lock", async () => {
    const validate = "ALTER TABLE api.messages VALIDATE CONSTRAINT short";
    await withClient(database.url, async (client) => {
      await client.query(
        "ALTER TABLE api.messages ADD CONSTRAINT short CHECK (length(file_name) < 500) NOT VALID",
      );
    });
    try {
      expect(costly(await run(validate))).toEqual([]);
      const locked = `CREATE TRIGGER t AFTER INSERT ON api.messages
        FOR EACH ROW EXECUTE FUNCTION api.check_new_message(); ${validate}`;
      expect(await run(locked)).toMatchObject({ blocked: ["api.messages"] });
    } finally {
      await withClient(database.url, (client) =>
        client.query("ALTER TABLE api.messages DROP CONSTRAINT short"),
      );
    }
  });

  it("lets a foreign key be validated, on both its tables", async () => {
    await withClient(database.url, (client) =>
      client.query(
        `ALTER TABLE api.documents ADD CONSTRAINT again FOREIGN KEY (message_id)
          REFERENCES api.messages NOT VALID`,
      ),
    );
    try {
      expect(costly(await run("ALTER TABLE api.documents VALIDATE CONSTRAINT again"))).toEqual([]);
    } finally {
      await withClient(database.url, (client) =>
        client.query("ALTER TABLE api.documents DROP CONSTRAINT again"),
      );
    }
  });

  it("sees what the linter cannot read, until its reason times it", async () => {
    const sql = `DO $$ BEGIN EXECUTE format('UPDATE %s SET file_name = NULL', 'api.messages'); END $$`;
    const tables = costly(await run(sql));
    expect(tables).toEqual(["api.messages"]);
    const version = Math.max(...MERGED.map((m) => m.version)) + 1;
    const explained = async (reason: string) => {
      const next = { version, name: "next", sql: `${reason}\n${sql}`, checksum: "" };
      const findings = await lintMigrations([...MERGED, next]);
      return unexplained(
        findings.filter((f) => f.version === version),
        tables,
      );
    };
    expect(await explained("-- lint: allow unchecked-sql: a small update")).toEqual(tables);
    expect(
      await explained("-- lint: allow unchecked-sql: 90 s on 2,000,000 rows of api.messages"),
    ).toEqual([]);
  });

  it("finds nothing that the linter had not seen in the migrations since the first release", {
    timeout: 60_000,
  }, async () => {
    const findings = await lintMigrations(MERGED);
    const folder = await mkdtemp(join(tmpdir(), "libredi-first-release-"));
    const upgraded = await freshDatabase();
    try {
      await cp(MIGRATIONS, folder, { recursive: true });
      for (const file of await readdir(folder)) {
        if (Number(file.slice(0, 4)) > FIRST_RELEASE) await rm(join(folder, file));
      }
      await migrate({ connection: upgraded.url, directory: folder });
      const unseen = await withClient(upgraded.url, async (client) => {
        const missed: string[] = [];
        for (const migration of MERGED.filter((m) => m.version > FIRST_RELEASE)) {
          await client.query("BEGIN");
          const tables = costly(await observe(client, migration.sql));
          await client.query("COMMIT");
          await client.query("RESET ALL");
          const mine = findings.filter((f) => f.version === migration.version);
          missed.push(...unexplained(mine, tables).map((t) => `${migration.name}: ${t}`));
        }
        return missed;
      });
      expect(unseen).toEqual([]);
    } finally {
      await upgraded.drop();
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe.skipIf(TEST_DATABASE_URL === "")("the database that the migrations leave", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
  }, 60_000);
  afterAll(async () => {
    await database?.drop();
  });

  it("has every table that the linter takes for a small one", async () => {
    const { rows } = await withClient(database.url, (client) =>
      client.query<{ missing: string }>(
        "SELECT t AS missing FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NULL",
        [[...BOUNDED_TABLES.keys()]],
      ),
    );
    expect(rows).toEqual([]);
  });

  it("has no function of its owner with names its caller can choose, or open to everyone", async () => {
    const { rows } = await withClient(database.url, (client) =>
      client.query<{ name: string }>(
        `SELECT p.oid::regprocedure::text AS name
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef AND n.nspname = ANY ('{api,worker,connectors}')
            AND (has_function_privilege('public', p.oid, 'EXECUTE')
              OR NOT coalesce(p.proconfig, '{}') @> '{"search_path=pg_catalog, pg_temp"}')`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("gives each queue one service that reads its jobs", async () => {
    const { rows } = await withClient(database.url, (client) =>
      client.query<{ queue: string; readers: string[] }>(
        `SELECT m.queue_name AS queue, array(
            SELECT r FROM unnest('{libredi_api,libredi_worker,libredi_connectors}'::text[]) AS r
            WHERE has_any_column_privilege(r, format('pgmq.%I', 'q_' || m.queue_name), 'UPDATE')
              OR has_column_privilege(r, format('pgmq.%I', 'q_' || m.queue_name), 'message', 'SELECT')
          ) AS readers
          FROM pgmq.meta m ORDER BY 1`,
      ),
    );
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.filter((row) => row.readers.length !== 1)).toEqual([]);
  });
});

/**
 * The tables that no finding of the migration is about. SQL that the linter could not read names
 * none: its author gives in the reason the time it takes on each large table.
 */
function unexplained(findings: readonly Finding[], tables: readonly string[]): string[] {
  const timed = findings
    .filter((finding) => finding.rule === "unchecked-sql")
    .flatMap((finding) => measuredCosts(finding.allowed ?? "").map((cost) => cost.table));
  return tables.filter(
    (table) => !timed.includes(table) && !findings.some((f) => f.table === table),
  );
}
