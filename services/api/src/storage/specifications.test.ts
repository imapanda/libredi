import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import { keyringFrom, open } from "@libredi/secrets";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigurationService } from "../configuration/service.ts";
import { SpecificationService, specificationContext } from "../specifications/service.ts";
import { PgConfigurationRepository } from "./configuration.ts";
import { PgSpecificationRepository } from "./specifications.ts";

/*
 * A partner's specifications and samples (#143) on PostgreSQL, as libredi_api: the content is
 * sealed in the row, by environment, gone with its partner and on request. Skipped without
 * LIBREDI_TEST_DATABASE_URL.
 */

// A fictitious master key, for tests only.
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i)).toString("base64");
const KEYRING = keyringFrom(`test-1:${KEY}`);

describe.skipIf(TEST_DATABASE_URL === "")("specifications on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let api: pg.Pool;
  let service: SpecificationService;
  let configuration: ConfigurationService;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    api = new pg.Pool({ connectionString: database.url, max: 4, options: "-c role=libredi_api" });
    await owner.query(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false), ('production', 'Production', true)",
    );
    configuration = new ConfigurationService({ repository: new PgConfigurationRepository(api) });
    service = new SpecificationService({
      configuration,
      repository: new PgSpecificationRepository(api),
      keyring: KEYRING,
    });
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  it("keeps the content sealed, reads it back, and deletes it for good", async () => {
    const text = "Fictitious guide\fBGM 220";
    const { info, created } = await service.ingest("test", {
      name: "guide",
      kind: "specification",
      content: Buffer.from(text),
    });
    expect(created).toBe(true);
    const row = (
      await owner.query<{ sealed: string; sha256: Buffer; size: number }>(
        "SELECT sealed, sha256, size FROM api.specifications WHERE id = $1",
        [info.id],
      )
    ).rows[0];
    expect(row?.sealed).not.toContain("BGM");
    expect(open(KEYRING, specificationContext(info.id), row?.sealed ?? "").reveal()).toBe(text);
    expect(row?.sha256.toString("hex")).toBe(info.sha256);

    expect(await service.list("test")).toEqual([info]);
    expect(await service.list("production")).toEqual([]);
    expect((await service.read("test", info.id)).content).toBe(text);
    // Another environment, or an id that is no uuid, finds nothing.
    await expect(service.read("production", info.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.read("test", "not-an-id")).rejects.toMatchObject({ statusCode: 404 });
    expect(
      (
        await service.ingest("test", {
          name: "guide",
          kind: "specification",
          content: Buffer.from(text),
        })
      ).created,
    ).toBe(false);

    await service.remove("test", info.id);
    expect(
      (await owner.query("SELECT 1 FROM api.specifications WHERE id = $1", [info.id])).rowCount,
    ).toBe(0);
  });

  it("goes with its partner", async () => {
    const partner = await configuration.createPartner("test", { name: "Mail Retail" });
    const { info } = await service.ingest("test", {
      name: "orders.edi",
      kind: "sample",
      partnerId: partner.id,
      content: Buffer.from("UNA:+.? '"),
    });
    expect(info.partnerId).toBe(partner.id);
    expect(await service.list("test", partner.id)).toEqual([info]);
    await owner.query("DELETE FROM api.partners WHERE id = $1", [partner.id]);
    expect(await service.list("test")).not.toContainEqual(info);
  });

  it("refuses a production environment in the database too, behind the routes", async () => {
    await expect(
      service.ingest("production", { name: "guide", kind: "sample", content: Buffer.from("UNA") }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const state = await api
      .query(
        "INSERT INTO api.specifications (id, environment_id, kind, name, size, sha256, sealed) SELECT gen_random_uuid(), id, 'sample', 'p', 1, decode(repeat('00', 32), 'hex'), 'lsec1.k1.x' FROM api.environments WHERE key = 'production'",
      )
      .then(
        () => null,
        (error: { code?: string }) => error.code,
      );
    expect(state).toBe("23514");
  });

  it("lets the api read, insert and delete, never change a row", async () => {
    const state = async (sql: string) => {
      try {
        await api.query(sql);
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? "no code";
      }
    };
    expect(await state("SELECT id, sealed FROM api.specifications")).toBeNull();
    expect(await state("UPDATE api.specifications SET name = 'x'")).toBe("42501");
    expect(
      await state(
        "INSERT INTO api.specifications (id, environment_id, kind, name, size, sha256, sealed) VALUES (gen_random_uuid(), 1, 'sample', 'x', 1, decode(repeat('00', 32), 'hex'), 'not sealed')",
      ),
    ).toBe("23514");
  });
});
