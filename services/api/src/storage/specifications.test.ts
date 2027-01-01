import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigurationService } from "../configuration/service.ts";
import { SpecificationError, SpecificationService } from "../specifications/service.ts";
import { PgConfigurationRepository } from "./configuration.ts";
import { PgSpecificationRepository } from "./specifications.ts";

/*
 * A partner's specifications and samples (#143) on PostgreSQL, as libredi_api: the content is
 * kept as given, checked against its size and SHA-256, by environment, gone with its partner and
 * on request. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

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
    });
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  it("keeps the content as given, reads it back, and deletes it for good", async () => {
    const text = "Fictitious guide\fBGM 220";
    const { info, created } = await service.ingest("test", {
      name: "guide",
      kind: "specification",
      content: Buffer.from(text),
    });
    expect(created).toBe(true);
    const row = (
      await owner.query<{ content: Buffer; sha256: Buffer; size: number }>(
        "SELECT content, sha256, size FROM api.specifications WHERE id = $1",
        [info.id],
      )
    ).rows[0];
    expect(row?.content.toString("utf8")).toBe(text);
    expect(row?.size).toBe(Buffer.byteLength(text));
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
        "INSERT INTO api.specifications (id, environment_id, kind, name, size, sha256, content) SELECT gen_random_uuid(), id, 'sample', 'p', 1, sha256('x'::bytea), 'x'::bytea FROM api.environments WHERE key = 'production'",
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
    expect(await state("SELECT id, content FROM api.specifications")).toBeNull();
    expect(await state("UPDATE api.specifications SET name = 'x'")).toBe("42501");
    // A content that is not what its size and SHA-256 say.
    expect(
      await state(
        "INSERT INTO api.specifications (id, environment_id, kind, name, size, sha256, content) VALUES (gen_random_uuid(), 1, 'sample', 'x', 1, decode(repeat('00', 32), 'hex'), 'x'::bytea)",
      ),
    ).toBe("23514");
  });

  it("keeps to the limits of an environment when ingests arrive together (review)", async () => {
    // One short of the 500 an environment keeps, then five at once: one more, not five.
    await owner.query(
      `INSERT INTO api.specifications (id, environment_id, kind, name, size, sha256, content)
        SELECT gen_random_uuid(), e.id, 'sample', 'filler-' || n, 1, sha256('x'::bytea), 'x'::bytea
        FROM api.environments e, generate_series(1, 499) AS n WHERE e.key = 'test'`,
    );
    const kept = (await service.list("test")).length;
    const room = 500 - kept;
    const results = await Promise.allSettled(
      Array.from({ length: room + 4 }, (_, i) =>
        service.ingest("test", {
          name: `together-${i}`,
          kind: "sample",
          content: Buffer.from(`${i}`),
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(room);
    for (const refused of results.filter((r) => r.status === "rejected")) {
      expect((refused as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 });
    }
    expect((await service.list("test")).length).toBe(500);
    await owner.query("DELETE FROM api.specifications");
  });

  it("refuses to keep in an environment the database does not have (review)", async () => {
    const repository = new PgSpecificationRepository(api);
    await expect(
      repository.insert(
        {
          id: "0190f0a0-0000-7000-8000-000000000002",
          environment: "nowhere",
          name: "x",
          kind: "sample",
          partnerId: null,
          size: 1,
          sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
          createdAt: new Date(),
        },
        Buffer.from("x"),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("reports a content that is not what its info says as a fault, not as production refused", async () => {
    const repository = new PgSpecificationRepository(api);
    const info = {
      id: "0190f0a0-0000-7000-8000-000000000001",
      environment: "test",
      name: "wrong",
      kind: "sample" as const,
      partnerId: null,
      size: 2,
      sha256: "00".repeat(32),
      createdAt: new Date(),
    };
    const error = await repository.insert(info, Buffer.from("x")).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(SpecificationError);
    expect((error as { code?: string }).code).toBe("23514");
  });
});
