import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeConfigurationService } from "../configuration/configuration.test.ts";
import { nextReference } from "../configuration/model.ts";
import { ConfigurationService } from "../configuration/service.ts";
import { EnvironmentMissing, PgConfigurationRepository } from "./configuration.ts";

/*
 * The same behaviour of the configuration (#288) on PostgreSQL, as libredi_api, with each test on
 * empty configuration tables. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

describe.skipIf(TEST_DATABASE_URL === "")("the configuration on PostgreSQL", () => {
  let database: TestDatabase;
  let owner: pg.Pool;
  let api: pg.Pool;

  beforeAll(async () => {
    database = await freshDatabase();
    await migrate({ connection: database.url });
    owner = new pg.Pool({ connectionString: database.url, max: 2 });
    api = new pg.Pool({ connectionString: database.url, max: 4, options: "-c role=libredi_api" });
    await owner.query(
      "INSERT INTO api.environments (key, name, is_production) VALUES ('test', 'Test', false), ('production', 'Production', true)",
    );
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  describeConfigurationService("on PostgreSQL", async (options) => {
    await owner.query(
      "TRUNCATE api.flow_mappings, api.flows, api.mapping_versions, api.mappings, api.partner_identifiers, api.endpoints, api.partners CASCADE",
    );
    return new ConfigurationService({
      ...options,
      repository: new PgConfigurationRepository(api),
    });
  });

  it("registers one of two partners whose identifiers could name the same sender, at the same moment", async () => {
    await owner.query("TRUNCATE api.partner_identifiers, api.partners CASCADE");
    const service = new ConfigurationService({ repository: new PgConfigurationRepository(api) });
    // One with a qualifier, one without (which takes any): two transactions, at once, each of
    // which sees no clash before it writes unless they are taken one after the other.
    for (let round = 0; round < 5; round++) {
      const value = `RACE-${round}`;
      const results = await Promise.allSettled([
        service.createPartner("test", {
          name: `First ${round}`,
          identifiers: [{ scheme: "other", qualifier: "14", value }],
        }),
        service.createPartner("test", {
          name: `Second ${round}`,
          identifiers: [{ scheme: "other", qualifier: "", value }],
        }),
      ]);
      expect(results.map((result) => result.status).sort(), value).toEqual([
        "fulfilled",
        "rejected",
      ]);
      const refused = results.find((result) => result.status === "rejected");
      expect(refused?.status === "rejected" ? refused.reason : undefined).toMatchObject({
        statusCode: 409,
      });
    }
  });

  it("changes one of two partners given identifiers that could name the same sender, at the same moment", async () => {
    await owner.query("TRUNCATE api.partner_identifiers, api.partners CASCADE");
    const service = new ConfigurationService({ repository: new PgConfigurationRepository(api) });
    const first = await service.createPartner("test", { name: "First" });
    const second = await service.createPartner("test", { name: "Second" });
    for (let round = 0; round < 5; round++) {
      const value = `UPDATE-${round}`;
      const results = await Promise.allSettled([
        service.updatePartner("test", first.id, {
          identifiers: [{ scheme: "other", qualifier: "14", value }],
        }),
        service.updatePartner("test", second.id, {
          identifiers: [{ scheme: "other", qualifier: "", value }],
        }),
      ]);
      expect(results.map((result) => result.status).sort(), value).toEqual([
        "fulfilled",
        "rejected",
      ]);
      // Each round starts again from partners without identifiers.
      await owner.query("DELETE FROM api.partner_identifiers");
    }
  });

  it("lets the numbers of a partner only go forward once the worker gave one (#784)", async () => {
    await owner.query("TRUNCATE api.partner_identifiers, api.partners CASCADE");
    const service = new ConfigurationService({ repository: new PgConfigurationRepository(api) });
    const partner = await service.createPartner("test", { name: "Numbered" });
    const give = () =>
      owner.query(
        "SELECT api.allocate_reference(environment_id, id, 'interchange') FROM api.partners WHERE id = $1",
        [partner.id],
      );
    const form = { prefix: "", width: 4 };
    await service.setNumbering("test", partner.id, { ...form, next: 9998 });
    await give();
    expect(await service.numbering("test", partner.id)).toEqual({
      ...form,
      next: 9999,
      state: "used",
    });
    await expect(
      service.setNumbering("test", partner.id, { ...form, next: 9998 }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("is number 9999"),
    });
    // The counter is full after this one: what the page says, and what widening it solves.
    await give();
    const full = await service.numbering("test", partner.id);
    expect([full.next, nextReference(full)]).toEqual([10_000, null]);
    const { numbering } = await service.setNumbering("test", partner.id, { ...form, width: 5 });
    expect([numbering.state, nextReference(numbering)]).toEqual(["used", "10000"]);
  });

  it("locks the partners of an environment inside a transaction only, and of one that exists", async () => {
    const repository = new PgConfigurationRepository(api);
    await expect(repository.lockPartners("test")).rejects.toThrow("inside a transaction only");
    await expect(
      repository.transaction(() => repository.lockPartners("nowhere")),
    ).rejects.toBeInstanceOf(EnvironmentMissing);
    await repository.transaction(() => repository.lockPartners("test"));
  });

  it("gives up a change of the partners after a while, with a 503 that says to try again (#655)", async () => {
    await owner.query("TRUNCATE api.partner_identifiers, api.partners CASCADE");
    const repository = new PgConfigurationRepository(api, { lockTimeoutMs: 100 });
    const service = new ConfigurationService({ repository });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let taken = () => {};
    const holding = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const holder = repository.transaction(async () => {
      await repository.lockPartners("production");
      taken();
      await held;
    });
    await holding;
    await expect(service.createPartner("production", { name: "Waits" })).rejects.toMatchObject({
      name: "ConfigurationBusy",
      statusCode: 503,
      expose: true,
      retryAfterSeconds: 5,
    });
    // Another environment has partners of its own.
    await service.createPartner("test", { name: "Does not wait" });
    release();
    await holder;
    await service.createPartner("production", { name: "Waits" });
    // So does an endpoint, a mapping or a flow, each by its row.
    const endpoint = await service.createEndpoint("test", { name: "held", kind: "local-folder" });
    let done = () => {};
    const row = new Promise<void>((resolve) => {
      done = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const first = repository.transaction(async () => {
      await repository.lockEndpoint(endpoint.id);
      locked();
      await row;
    });
    await isLocked;
    await expect(
      service.updateEndpoint("test", endpoint.id, { enabled: false }),
    ).rejects.toMatchObject({
      name: "ConfigurationBusy",
      message: "The endpoint is being changed by others: try again in a moment.",
    });
    done();
    await first;
    await service.updateEndpoint("test", endpoint.id, { enabled: false });
  });
});

describe.skipIf(TEST_DATABASE_URL === "")(
  "the configuration on a database without its environments (#419)",
  () => {
    let database: TestDatabase;
    let api: pg.Pool;

    beforeAll(async () => {
      database = await freshDatabase();
      await migrate({ connection: database.url });
      api = new pg.Pool({ connectionString: database.url, max: 2, options: "-c role=libredi_api" });
    });
    afterAll(async () => {
      await api?.end();
      await database?.drop();
    });

    it("refuses partners, endpoints and flows with 503 rather than answer for nothing stored", async () => {
      const service = new ConfigurationService({ repository: new PgConfigurationRepository(api) });
      const partner = service.createPartner("production", { name: "Sample Retail" });
      await expect(partner).rejects.toBeInstanceOf(EnvironmentMissing);
      await expect(partner).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringMatching(/no environment "production": nothing was stored/),
      });
      await expect(
        service.createEndpoint("test", { name: "erp-despatch", kind: "local-folder" }),
      ).rejects.toBeInstanceOf(EnvironmentMissing);
      expect(await service.listPartners("production")).toEqual([]);
      expect(await service.listEndpoints("test")).toEqual([]);
    });
  },
);
