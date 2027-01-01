import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.ts";
import { freshDatabase, sqlState, TEST_DATABASE_URL, type TestDatabase } from "./testing.ts";

/*
 * A mapping document as written (#533, migration 0033): the order of the fields of a mapping is
 * the order of its output, and jsonb orders the keys of an object its own way. The document the
 * api was given is kept as json, and api.worker_flow gives it to the worker as written.
 */

/** Fields in an order jsonb does not keep: it puts the shortest keys first. */
const WRITTEN = {
  name: "Orders",
  fields: {
    orderNumber: { expression: "number" },
    date: { expression: "date" },
    lines: {
      forEach: "lines",
      fields: { quantity: { expression: "qty" }, sku: { expression: "sku" } },
    },
  },
};

describe.skipIf(TEST_DATABASE_URL === "")("mapping documents as written", () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  const ids: Record<string, string> = {};

  const one = async (sql: string, values: unknown[] = []) =>
    (await pool.query(sql, values)).rows[0] as Record<string, unknown>;
  const id = async (sql: string, values: unknown[] = []) =>
    String((await one(`${sql} RETURNING id`, values))["id"]);

  /** The keys of the fields of a document, and of the fields of its lines. */
  const order = (document: Record<string, unknown>) => {
    const fields = document["fields"] as Record<string, { fields?: Record<string, unknown> }>;
    return [Object.keys(fields), Object.keys(fields["lines"]?.fields ?? {})];
  };

  /**
   * A version as the api writes it: the document, and its text as given, typed text: a parameter
   * takes the type of its first use, and a jsonb one cast to json would come in jsonb's order.
   */
  const written = (mapping: string, number: number, status = "draft") =>
    id(
      `INSERT INTO api.mapping_versions
          (mapping_id, version, document, written_document, sha256, status, promoted_at)
        VALUES ($1, $2, $3::text::jsonb, $3::text::json, sha256(convert_to($3::text, 'UTF8')), $4,
          CASE WHEN $4 = 'draft' THEN NULL ELSE now() END)`,
      [mapping, number, JSON.stringify(WRITTEN), status],
    );

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    pool = new pg.Pool({ connectionString: database.url, max: 4 });
    ids["test"] = await id(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false)",
    );
    ids["partner"] = await id(
      "INSERT INTO api.partners (environment_id, name) VALUES ($1, 'Sample Retail')",
      [ids["test"]],
    );
    ids["mapping"] = await id("INSERT INTO api.mappings (name) VALUES ('Orders')");
    ids["v1"] = await written(ids["mapping"] as string, 1, "promoted");
    ids["flow"] = await id(
      `INSERT INTO api.flows (environment_id, partner_id, name, direction, message_type, message_version)
        VALUES ($1, $2, 'Orders', 'inbound', 'ORDERS', 'D.96A')`,
      [ids["test"], ids["partner"]],
    );
    await pool.query(
      "INSERT INTO api.flow_mappings (flow_id, position, mapping_version_id) VALUES ($1, 1, $2)",
      [ids["flow"], ids["v1"]],
    );
  }, 30_000);
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("gives the worker the document in the order it was written, at every depth", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE libredi_worker");
      const { rows } = await client.query("SELECT mappings FROM api.worker_flow($1)", [
        ids["flow"],
      ]);
      expect(order(rows[0].mappings[0].document)).toEqual([
        ["orderNumber", "date", "lines"],
        ["quantity", "sku"],
      ]);
      expect(rows[0].mappings[0].document).toEqual(WRITTEN);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    // What jsonb alone gave, and what the worker ran before 0033.
    const { document } = await one("SELECT document FROM api.mapping_versions WHERE id = $1", [
      ids["v1"],
    ]);
    expect(order(document as Record<string, unknown>)).toEqual([
      ["date", "lines", "orderNumber"],
      ["sku", "quantity"],
    ]);
  });

  it("keeps the text of a version that an api of the previous version writes, as jsonb gives it", async () => {
    // Without written_document, as the api did before 0033 (a rolling upgrade).
    const old = await id(
      `INSERT INTO api.mapping_versions (mapping_id, version, document, sha256)
        VALUES ($1, 2, $2::jsonb, sha256(convert_to($2::text, 'UTF8')))`,
      [ids["mapping"], JSON.stringify(WRITTEN)],
    );
    const row = await one(
      "SELECT written_document, document FROM api.mapping_versions WHERE id = $1",
      [old],
    );
    expect(row["written_document"]).toEqual(row["document"]);
    expect(order(row["written_document"] as Record<string, unknown>)[0]).toEqual([
      "date",
      "lines",
      "orderNumber",
    ]);

    // A draft changed by such an api: the text follows the new document, never the old one.
    const changed = { ...WRITTEN, name: "Orders, changed" };
    await pool.query("UPDATE api.mapping_versions SET document = $2::jsonb WHERE id = $1", [
      old,
      JSON.stringify(changed),
    ]);
    const after = await one("SELECT written_document FROM api.mapping_versions WHERE id = $1", [
      old,
    ]);
    expect(after["written_document"]).toEqual(changed);
  });

  it("keeps the document when the text given is another document", async () => {
    const other = await id(
      `INSERT INTO api.mapping_versions
          (mapping_id, version, document, written_document, sha256)
        VALUES ($1, 3, $2::jsonb, $3::json, sha256(convert_to($2::text, 'UTF8')))`,
      [ids["mapping"], JSON.stringify(WRITTEN), JSON.stringify({ name: "Something else" })],
    );
    const row = await one(
      "SELECT written_document::text AS text FROM api.mapping_versions WHERE id = $1",
      [other],
    );
    // The document wins: the text given said something else.
    expect(JSON.parse(row["text"] as string)).toEqual(WRITTEN);
  });

  it("freezes the order of a promoted version with the rest of it", async () => {
    const reordered = JSON.stringify({ fields: WRITTEN.fields, name: WRITTEN.name });
    for (const role of ["libredi_api", "libredi_owner"]) {
      expect(
        await sqlState(async () => {
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            await client.query(`SET LOCAL ROLE ${role}`);
            await client.query(
              "UPDATE api.mapping_versions SET written_document = $2::json WHERE id = $1",
              [ids["v1"], reordered],
            );
          } finally {
            await client.query("ROLLBACK");
            client.release();
          }
        }),
      ).toBe("23000");
    }
  });
});
