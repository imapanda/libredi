import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import { openapi } from "@libredi/contracts/openapi";
import { migrate } from "@libredi/db";
import {
  freshDatabase,
  TEST_DATABASE_URL,
  type TestDatabase,
  withClient,
} from "@libredi/db/testing";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiServer, createApiServer } from "../server.ts";

/*
 * What the last release stored, read by this version (docs/compatibility.md, "What is stored"): the
 * rows of its database and the files of its archive, captured from its own services
 * (packages/compatibility/src/capture-data.ts), go through the migrations it did not have; then every
 * message opens, with its history, its documents and its files, and everything else the api reads.
 * Skipped without LIBREDI_TEST_DATABASE_URL (scripts/test-database.sh sets it).
 */

const compatibility = new URL("../../../../packages/compatibility/", import.meta.url);
const migrations = fileURLToPath(new URL("../../../../packages/db/migrations/", import.meta.url));
const TOKEN = `libredi_0123456789abcdef_${"s".repeat(43)}`;

interface Contract {
  readonly paths: Record<string, { get?: { responses: Record<string, Response200> } }>;
  readonly components: object;
}
interface Response200 {
  readonly content?: { "application/json"?: { schema: object } };
}
const contract = openapi as unknown as Contract;

// biome-ignore lint/suspicious/noExplicitAny: checked against the contract before it is given
type Body = any;

describe.skipIf(TEST_DATABASE_URL === "")("what the last release stored", () => {
  let work: string;
  let database: TestDatabase;
  let api: ApiServer;
  let base: string;
  /** The rows of each table once loaded, before the migrations. */
  const before: Record<string, number> = {};
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  ajv.addSchema({ $id: "contract", components: contract.components });

  const count = (table: string) =>
    withClient(database.url, async (client) => {
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
      return rows[0].n as number;
    });

  /** An answer of the api: 200, and what the contract says of it. */
  async function read(template: string, parameters: Record<string, string> = {}): Promise<Body> {
    const query = new URLSearchParams(parameters);
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => {
      query.delete(name);
      return encodeURIComponent(parameters[name] as string);
    });
    const response = await fetch(`${base}${path}?${query}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const text = await response.text();
    expect(response.status, `GET ${path}: ${text.slice(0, 500)}`).toBe(200);
    const schema = contract.paths[template]?.get?.responses["200"]?.content?.["application/json"];
    if (schema === undefined) {
      // A file, as it is. Any other answer has its schema.
      expect(template).toBe("/messages/{id}/files/{sha256}");
      return text;
    }
    const body = JSON.parse(text) as Body;
    const pointed = JSON.parse(
      JSON.stringify(schema.schema).replaceAll('"#/components/', '"contract#/components/'),
    );
    const validate = ajv.compile(pointed);
    expect(validate(body) ? [] : validate.errors, `GET ${path}`).toEqual([]);
    return body;
  }

  beforeAll(async () => {
    const { lastMigration } = JSON.parse(
      await readFile(new URL("baseline.json", compatibility), "utf8"),
    );
    work = await mkdtemp(join(tmpdir(), "libredi-stored-"));
    database = await freshDatabase();

    // The schema of the release, its rows instead of those its migrations wrote, then the upgrade.
    await mkdir(join(work, "migrations"));
    for (const file of await readdir(migrations)) {
      if (Number.parseInt(file, 10) > lastMigration) continue;
      await copyFile(join(migrations, file), join(work, "migrations", file));
    }
    await migrate({ connection: database.url, directory: join(work, "migrations") });
    const rows = await readFile(new URL("src/generated/data.sql", compatibility), "utf8");
    await withClient(database.url, async (client) => {
      const { rows: tables } = await client.query<{ name: string }>(
        "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('api', 'worker', 'connectors')",
      );
      await client.query("BEGIN");
      // The rows come in any order, and as they were: no foreign key nor trigger looks at them.
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`TRUNCATE ${tables.map(({ name }) => name).join(", ")}`);
      await client.query(rows);
      await client.query("COMMIT");
      await client.query("RESET search_path");
    });
    for (const table of [
      "api.messages",
      "api.transitions",
      "api.audit_log",
      // Those that the api lists: the database writes some of its own, beside them.
      "api.audit_log WHERE details->>'recordedBy' = 'api'",
      "api.flows",
    ]) {
      before[table] = await count(table);
    }
    await migrate({ connection: database.url });

    const files = JSON.parse(
      await readFile(new URL("src/generated/archive.json", compatibility), "utf8"),
    ) as Record<string, string>;
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(work, "archive", path)), { recursive: true });
      await writeFile(join(work, "archive", path), Buffer.from(text, "latin1"));
    }

    api = await createApiServer(
      {
        LIBREDI_DATABASE_URL: database.url,
        LIBREDI_ARCHIVE_DIR: join(work, "archive"),
        LIBREDI_ADMIN_TOKEN: TOKEN,
      },
      false,
    );
    await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    await api?.close();
    await database?.drop();
    if (work !== undefined) await rm(work, { recursive: true, force: true });
  });

  // A migration that removes rows on purpose changes this test, where its reviewer sees it: what is
  // stored is never lost (docs/compatibility.md).
  it("is all there after the migrations", async () => {
    for (const [table, rows] of Object.entries(before)) {
      expect(rows, table).toBeGreaterThan(0);
      expect(await count(table), table).toBe(rows);
    }
  });

  /** Every message, a page at a time. */
  async function messages(): Promise<Body[]> {
    const all: Body[] = [];
    for (const environment of ["test", "production"]) {
      let cursor: string | null = null;
      do {
        const page: Body = await read("/messages", {
          environment,
          limit: "3",
          ...(cursor === null ? {} : { cursor }),
        });
        all.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== null);
    }
    return all;
  }

  it("opens, message by message: its file, its history, its documents and its outputs", async () => {
    const all = await messages();
    expect(all).toHaveLength(before["api.messages"] as number);
    // The states that the capture reaches.
    expect([...new Set(all.map(({ state }) => state))].sort()).toEqual([
      "acknowledged",
      "delivered",
      "duplicate",
      "failed",
    ]);
    const documents: { sha256: string; id: string }[] = [];
    for (const { id, state, size } of all) {
      const message = await read("/messages/{id}", { id });
      expect(message.state).toBe(state);
      const content = await fetch(`${base}/messages/${id}/content`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(content.status).toBe(200);
      expect((await content.arrayBuffer()).byteLength).toBe(size);

      const history = await read("/messages/{id}/history", { id });
      if (state === "failed") expect(history.error).toMatchObject({ code: expect.any(String) });
      // A CONTRL ends acknowledged too, and gives no file.
      if (state === "delivered") expect(history.outputs.length, id).toBeGreaterThan(0);
      if (state !== "duplicate") expect(history.transitions.length, id).toBeGreaterThan(0);
      for (const { edifact, canonical } of history.documents) {
        for (const file of [edifact, canonical]) {
          if (file !== null)
            await read("/messages/{id}/files/{sha256}", { id, sha256: file.sha256 });
        }
        if (canonical === null) continue;
        if (message.direction === "inbound") documents.push({ id, sha256: canonical.sha256 });
        // Outbound, it is what was read from the ERP file, before the mapping that makes it
        // canonical (#840): the rows of the CSV format.
        else {
          const rows = await read("/messages/{id}/files/{sha256}", {
            id,
            sha256: canonical.sha256,
          });
          expect(JSON.parse(rows), id).toEqual({ rows: expect.any(Array) });
        }
      }
      for (const { sha256 } of history.outputs.flatMap(({ files }: Body) => files)) {
        await read("/messages/{id}/files/{sha256}", { id, sha256 });
      }
    }

    // The canonical documents it kept are still valid ones.
    expect(documents.length).toBeGreaterThan(0);
    ajv.addSchema(canonicalSchemas.common);
    for (const { sha256, id } of documents) {
      const document = JSON.parse(await read("/messages/{id}/files/{sha256}", { id, sha256 }));
      expect(document.documentType, `${id} ${sha256}`).toBe("order");
      const validate = ajv.compile(canonicalSchemas.documents["order"] as object);
      expect(validate(document) ? [] : validate.errors, `${id} ${sha256}`).toEqual([]);
    }
  }, 60_000);

  it("is read by every other operation of the api: configuration, tokens, audit log, alerts", async () => {
    await read("/auth/me");
    expect((await read("/tokens")).items.length).toBeGreaterThan(1);
    const { items: mappings } = await read("/mappings");
    expect(mappings.length).toBeGreaterThan(0);
    for (const { id } of mappings) {
      const { items: versions } = await read("/mappings/{id}/versions", { id });
      for (const { version } of versions) {
        await read("/mappings/{id}/versions/{version}", { id, version: String(version) });
      }
    }
    for (const environment of ["test", "production"]) {
      const own = (path: string) => read(`/environments/{environment}/${path}`, { environment });
      expect((await own("partners")).items.length, environment).toBeGreaterThan(0);
      expect((await own("flows")).items.length, environment).toBeGreaterThan(0);
      for (const { id } of (await own("endpoints")).items) {
        await read("/environments/{environment}/endpoints/{id}/secrets", { environment, id });
      }
      await own("alert-settings");
      await own("alerts");
      await read("/messages/counts", { environment });
    }
    await read("/environments/{environment}/specifications", { environment: "test" });
    let entries = 0;
    let cursor: string | null = null;
    do {
      const page: Body = await read("/audit", {
        limit: "50",
        ...(cursor === null ? {} : { cursor }),
      });
      entries += page.items.length;
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(entries).toBe(before["api.audit_log WHERE details->>'recordedBy' = 'api'"]);
  }, 60_000);

  // Last: it adds a message to those that the tests above count.
  it("can be replayed", async () => {
    const all = await messages();
    const { id } = all.find(
      ({ state, environment }) => state === "delivered" && environment === "test",
    );
    const response = await fetch(`${base}/environments/test/messages/${id}/replay`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": "stored-data-replay",
      },
      body: "{}",
    });
    expect(response.status, await response.clone().text()).toBe(201);
    expect(await response.json()).toMatchObject({ state: "received", replayOf: id });
  });
});
