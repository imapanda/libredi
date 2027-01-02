import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { IntakeService } from "../messages/intake.ts";
import { dayOf, MemoryUsageMeter } from "./meter.ts";

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const admin = (
    await tokens.create({ name: "root", role: "admin", environments: ["test", "production"] })
  ).secret;
  const operator = (
    await tokens.create({ name: "erp", role: "operator", environments: ["test", "production"] })
  ).secret;
  const testAdmin = (await tokens.create({ name: "test root", role: "admin" })).secret;
  const usage = new MemoryUsageMeter();
  const app = buildApp({ tokens, usage, intake: new IntakeService({ usage }) });
  // As partner p1; an administrator, who may in production too (#480).
  const receive = (bytes: string, environment = "test", key?: string) =>
    app.inject({
      method: "POST",
      url: `/messages?environment=${environment}&partnerId=p1&fileName=orders-${bytes.length}.edi`,
      headers: {
        authorization: `Bearer ${admin}`,
        "content-type": "application/octet-stream",
        ...(key === undefined ? {} : { "idempotency-key": key }),
      },
      payload: Buffer.from(bytes),
    });
  const report = (query = "", token = admin) =>
    app.inject({ url: `/usage${query}`, headers: { authorization: `Bearer ${token}` } });
  return { app, receive, report, operator, testAdmin, usage };
}

describe("usage counters (#177)", () => {
  it("give an admin the rows of the environments of its token only (#149)", async () => {
    const { receive, report, testAdmin } = await setup();
    await receive("UNB+ONE'", "test");
    await receive("UNB+TWO+LONGER'", "production");
    const both = (await report()).json();
    expect(both.rows.map((row: { environment: string }) => row.environment).sort()).toEqual([
      "production",
      "test",
    ]);
    const testOnly = (await report("", testAdmin)).json();
    expect(testOnly.rows.map((row: { environment: string }) => row.environment)).toEqual(["test"]);
    expect(testOnly.totals.received).toBe(1);
    expect(testOnly.totals.archivedBytes).toBe("UNB+ONE'".length);
  });

  it("count what is received and archived, per day, environment and direction", async () => {
    const { receive, report } = await setup();
    expect((await receive("UNB+ONE'", "test", "k1")).statusCode).toBe(201);
    // A retry of the same key is not counted again; the same bytes again are a duplicate.
    expect((await receive("UNB+ONE'", "test", "k1")).statusCode).toBe(200);
    await receive("UNB+ONE'", "test");
    await receive("UNB+TWO+LONGER'", "production");

    const today = dayOf(new Date());
    const body = (await report()).json();
    expect(body.to).toBe(today);
    expect(body.rows).toEqual([
      {
        day: today,
        environment: "production",
        direction: "inbound",
        received: 1,
        duplicates: 0,
        delivered: 0,
        failed: 0,
        archivedBytes: 15,
        translationMs: 0,
        translations: 0,
      },
      {
        day: today,
        environment: "test",
        direction: "inbound",
        received: 1,
        duplicates: 1,
        delivered: 0,
        failed: 0,
        archivedBytes: 8,
        translationMs: 0,
        translations: 0,
      },
    ]);
    expect(body.totals).toMatchObject({ received: 2, duplicates: 1, archivedBytes: 23 });
    // Counters only: nothing about the file or a partner.
    expect(JSON.stringify(body)).not.toContain("orders-");
  });

  it("report a period of days, for administrators only", async () => {
    const { report, operator, usage } = await setup();
    await usage.add({
      environment: "test",
      direction: "outbound",
      at: new Date("2026-11-03T23:59:59Z"),
      delivered: 2,
      failed: 1,
      translationMs: 120,
      translations: 3,
    });
    const november = (await report("?from=2026-11-01&to=2026-11-30")).json();
    expect(november.rows).toHaveLength(1);
    expect(november.rows[0]).toMatchObject({ day: "2026-11-03", direction: "outbound", failed: 1 });
    expect((await report("?from=2026-11-04&to=2026-11-30")).json().rows).toEqual([]);
    expect((await report("?from=2026-12-01&to=2026-11-01")).statusCode).toBe(400);
    expect((await report("?from=2024-01-01&to=2026-11-01")).statusCode).toBe(400);
    expect((await report("?from=yesterday")).statusCode).toBe(400);
    // A day the calendar has not, which Date reads as another (#582).
    expect((await report("?from=2026-02-01&to=2026-02-31")).statusCode).toBe(400);
    expect((await report("", operator)).statusCode).toBe(403);
  });
});
