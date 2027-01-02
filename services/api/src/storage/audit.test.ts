import { migrate } from "@libredi/db";
import { freshDatabase, TEST_DATABASE_URL, type TestDatabase } from "@libredi/db/testing";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { type NewAuditEntry, UnknownAuditCursor } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { PgAuditLog } from "./audit.ts";

/*
 * The audit log on PostgreSQL (#468), as libredi_api: kept across restarts, shared by replicas,
 * each reader shown what its environments allow. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

const entry = (overrides: Partial<NewAuditEntry> = {}): NewAuditEntry => ({
  tokenId: "0000000000000001",
  tokenName: "root",
  role: "admin",
  via: "api",
  action: "partner.create",
  environment: "test",
  targetType: "partner",
  targetId: "7",
  outcome: "success",
  details: { name: "Retailer", fields: ["identifiers", "name"] },
  ...overrides,
});

describe.skipIf(TEST_DATABASE_URL === "")("the audit log on PostgreSQL", () => {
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
  beforeEach(async () => {
    await owner.query("TRUNCATE api.audit_log");
  });
  afterAll(async () => {
    await api?.end();
    await owner?.end();
    await database?.drop();
  });

  it("keeps every field of an entry, newest first, across restarts and for every replica", async () => {
    const first = new PgAuditLog(api);
    const saved = await first.record(entry());
    await first.record(entry({ action: "flow.promote", targetType: "flow", targetId: "3" }));
    expect(saved).toMatchObject({ ...entry(), id: expect.stringMatching(/^[1-9][0-9]*$/) });
    expect(saved.at).toBeInstanceOf(Date);

    // Another replica, or the api after a restart: a log of its own over the same table.
    const other = new PgAuditLog(api);
    const page = await other.list({ limit: 10 });
    expect(page.items.map((item) => item.action)).toEqual(["flow.promote", "partner.create"]);
    expect(page.items[1]).toEqual(saved);
    expect(page.nextCursor).toBeNull();
  });

  it("pages with a cursor, and refuses one that is not an entry", async () => {
    const log = new PgAuditLog(api);
    for (let i = 1; i <= 5; i += 1) await log.record(entry({ targetId: String(i) }));
    const one = await log.list({ limit: 2 });
    expect(one.items.map((item) => item.targetId)).toEqual(["5", "4"]);
    const two = await log.list({ limit: 2, cursor: one.nextCursor as string });
    expect(two.items.map((item) => item.targetId)).toEqual(["3", "2"]);
    const three = await log.list({ limit: 2, cursor: two.nextCursor as string });
    expect(three.items.map((item) => item.targetId)).toEqual(["1"]);
    expect(three.nextCursor).toBeNull();
    for (const cursor of ["999999", "x", "-1", "1; DROP TABLE api.audit_log"]) {
      await expect(log.list({ limit: 2, cursor })).rejects.toThrow(UnknownAuditCursor);
    }
  });

  it("does not tell a reader that an entry it cannot see is there, by its cursor", async () => {
    const log = new PgAuditLog(api);
    const seen = await log.record(entry());
    const hidden = await log.record(entry({ environment: "production" }));
    const visibleEnvironments = ["test"] as const;
    await log.list({ limit: 2, cursor: seen.id, visibleEnvironments });
    await log.list({ limit: 2, cursor: hidden.id });
    await expect(log.list({ limit: 2, cursor: hidden.id, visibleEnvironments })).rejects.toThrow(
      UnknownAuditCursor,
    );
  });

  it("filters by action, token, environment and channel", async () => {
    const log = new PgAuditLog(api);
    await log.record(entry());
    await log.record(entry({ action: "mcp.call", via: "mcp", targetType: "tool", targetId: "x" }));
    await log.record(entry({ tokenId: "0000000000000002", environment: "production" }));
    const ids = async (query: Parameters<PgAuditLog["list"]>[0]) =>
      (await log.list(query)).items.map((item) => `${item.action}/${item.environment}`);
    expect(await ids({ limit: 10, action: "mcp.call" })).toEqual(["mcp.call/test"]);
    expect(await ids({ limit: 10, tokenId: "0000000000000002" })).toEqual([
      "partner.create/production",
    ]);
    expect(await ids({ limit: 10, environment: "production" })).toEqual([
      "partner.create/production",
    ]);
    expect(await ids({ limit: 10, via: "mcp" })).toEqual(["mcp.call/test"]);
  });

  it("shows a reader the entries its environments allow (#274, #149)", async () => {
    const log = new PgAuditLog(api);
    await log.record(entry({ environment: "test", targetId: "test" }));
    await log.record(entry({ environment: "production", targetId: "production" }));
    await log.record(
      entry({
        action: "token.create",
        environment: null,
        targetType: "token",
        targetId: "production-token",
        details: { name: "erp", role: "operator", environments: ["production"] },
      }),
    );
    await log.record(
      entry({
        action: "token.create",
        environment: null,
        targetType: "token",
        targetId: "test-token",
        details: { name: "ci", role: "viewer", environments: ["test"] },
      }),
    );
    await log.record(
      entry({ action: "mcp.call", environment: null, targetType: "tool", targetId: "by-id" }),
    );
    await log.record(
      entry({ action: "mapping.create", environment: null, targetType: "mapping", targetId: "m" }),
    );
    // An environment that is not one is no environment, and the name it gave is kept.
    await log.record(entry({ environment: "staging", targetId: "staging" }));
    // An MCP call that named a made-up environment cannot hide from admins of every environment.
    await log.record(
      entry({ action: "mcp.call", environment: "zzz", targetType: "tool", targetId: "made-up" }),
    );
    // Only the entries of a token say who may read them by the environments in their details.
    await log.record(
      entry({
        environment: null,
        targetId: "not-a-token",
        details: { environments: ["production"] },
      }),
    );

    const seen = async (visibleEnvironments: string[]) =>
      (await log.list({ limit: 20, visibleEnvironments })).items.map((item) => item.targetId);
    expect(await seen(["test"])).toEqual(["not-a-token", "staging", "m", "test-token", "test"]);
    expect(await seen(["production"])).toEqual([
      "not-a-token",
      "staging",
      "m",
      "production-token",
      "production",
    ]);
    expect(await seen(["test", "production"])).toEqual([
      "not-a-token",
      "made-up",
      "staging",
      "m",
      "by-id",
      "test-token",
      "production-token",
      "production",
      "test",
    ]);
    const staging = (await log.list({ limit: 20 })).items.find((i) => i.targetId === "staging");
    expect(staging).toMatchObject({ environment: null, details: { environmentAsked: "staging" } });
  });

  it("serves the api's own entries, not the rows the database functions write", async () => {
    const log = new PgAuditLog(api);
    await log.record(entry());
    await owner.query(
      `INSERT INTO api.audit_log (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
        VALUES (NULL, 'service', 'worker', 'message.late-delivery', 'message', 'm1', '{}'),
        (NULL, 'token', 'abc', 'message.replay', 'message', 'm2', '{"replayId": "r"}')`,
    );
    expect((await log.list({ limit: 10 })).items.map((item) => item.action)).toEqual([
      "partner.create",
    ]);
  });

  it("is only ever added to: the api's role cannot change or remove an entry", async () => {
    await new PgAuditLog(api).record(entry());
    for (const sql of ["UPDATE api.audit_log SET actor = 'x'", "DELETE FROM api.audit_log"]) {
      await expect(api.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("records what PostgreSQL would refuse, rather than lose the entry", async () => {
    const log = new PgAuditLog(api);
    // A NUL and a lone surrogate, as a caller can put them in the arguments of an MCP call.
    const odd = await log.record(
      entry({
        action: "mcp.call",
        targetId: "a\u0000b",
        details: { arguments: { q: "x\u0000y", s: "\ud800" } },
      }),
    );
    expect(odd).toMatchObject({
      targetId: "a\ufffdb",
      details: { arguments: { q: "x\ufffdy", s: "\ufffd" } },
    });
    const huge = await log.record(entry({ details: { text: "x".repeat(20_000) } }));
    expect(huge.details).toEqual({ truncated: true });
    const [last, first] = (await log.list({ limit: 2 })).items;
    expect(first?.targetId).toBe("a\ufffdb");
    expect(last?.details).toEqual({ truncated: true });
  });

  it("clips what an entry is about to what the table keeps", async () => {
    const saved = await new PgAuditLog(api).record(
      entry({ targetType: "", targetId: "x".repeat(100) }),
    );
    expect(saved.targetType).toBe("-");
    expect(saved.targetId).toBe("x".repeat(64));
  });

  it("is the log of the api: what a route records, GET /audit reads, from any replica", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const root = (
      await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
    ).secret;
    const one = buildApp({ tokens, audit: new PgAuditLog(api) });
    const two = buildApp({ tokens, audit: new PgAuditLog(api) });
    const created = await one.inject({
      method: "POST",
      url: "/tokens",
      headers: { authorization: `Bearer ${root}` },
      payload: { name: "erp", role: "operator" },
    });
    expect(created.statusCode).toBe(201);
    const read = await two.inject({ url: "/audit", headers: { authorization: `Bearer ${root}` } });
    expect(read.statusCode).toBe(200);
    expect(read.json().items).toMatchObject([
      {
        action: "token.create",
        tokenName: "root",
        role: "admin",
        targetId: created.json().token.id,
      },
    ]);
  });
});
