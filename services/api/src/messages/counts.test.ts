import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import { IntakeService } from "./intake.ts";
import { MemoryMessageRepository, type StoredMessage } from "./repository.ts";

// What the dashboard shows (#120): messages per partner and state; and what a list shows of why a
// message failed.

let made = 0;
const message = (fields: Partial<StoredMessage>): StoredMessage => ({
  id: `01900000-0000-7000-8000-${String(++made).padStart(12, "0")}`,
  environment: "test",
  direction: "inbound",
  partnerId: "1",
  endpointId: null,
  fileSha256: "a".repeat(64),
  fileName: "orders.edi",
  size: 120,
  state: "delivered",
  duplicateOf: null,
  replayOf: null,
  receivedAt: new Date(),
  ...fields,
});

async function setup() {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const viewer = (await tokens.create({ name: "reader", role: "viewer" })).secret;
  const messages = new MemoryMessageRepository();
  const day = 24 * 3600 * 1000;
  for (const fields of [
    { partnerId: "1", state: "delivered" },
    { partnerId: "1", state: "delivered" },
    {
      partnerId: "1",
      state: "failed",
      error: { code: "PROCESSING_STOPPED", message: "Processing stopped while mapping." },
    },
    { partnerId: "2", state: "failed" },
    { partnerId: null, state: "received" },
    // Older than the period, or of another environment: not counted.
    { partnerId: "1", state: "failed", receivedAt: new Date(Date.now() - 10 * day) },
    { partnerId: "1", state: "failed", environment: "production" },
  ] as Partial<StoredMessage>[]) {
    await messages.insert(message(fields));
  }
  const app = buildApp({ tokens, intake: new IntakeService({ messages }) });
  const get = (url: string) =>
    app.inject({ method: "GET", url, headers: { authorization: `Bearer ${viewer}` } });
  return { get };
}

describe("the counts of the dashboard", () => {
  it("counts the messages of the last 7 days per partner and state, in one environment", async () => {
    const { get } = await setup();
    const response = await get("/messages/counts?environment=test");
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.environment).toBe("test");
    expect(Date.now() - Date.parse(body.since)).toBeGreaterThan(7 * 24 * 3600 * 1000 - 60_000);
    const sorted = [...body.rows].sort((a, b) =>
      `${a.partnerId}${a.state}`.localeCompare(`${b.partnerId}${b.state}`),
    );
    expect(sorted).toEqual([
      { partnerId: "1", state: "delivered", count: 2 },
      { partnerId: "1", state: "failed", count: 1 },
      { partnerId: "2", state: "failed", count: 1 },
      { partnerId: null, state: "received", count: 1 },
    ]);
  });

  it("takes a period of 1 to 90 days, and the environments of the token only", async () => {
    const { get } = await setup();
    const longer = (await get("/messages/counts?environment=test&days=30")).json();
    expect(
      longer.rows.find(
        (row: { partnerId: string; state: string }) =>
          row.partnerId === "1" && row.state === "failed",
      ).count,
    ).toBe(2);
    expect((await get("/messages/counts?environment=test&days=91")).statusCode).toBe(400);
    expect((await get("/messages/counts?environment=test&days=0")).statusCode).toBe(400);
    expect((await get("/messages/counts?environment=production")).statusCode).toBe(403);
  });
});

describe("why a message failed, in a list", () => {
  it("gives the error of a failed message, and none of another", async () => {
    const { get } = await setup();
    const page = (await get("/messages?environment=test")).json();
    const failed = page.items.filter((item: { state: string }) => item.state === "failed");
    expect(failed.map((item: { error: unknown }) => item.error)).toEqual(
      expect.arrayContaining([
        { code: "PROCESSING_STOPPED", message: "Processing stopped while mapping." },
        null,
      ]),
    );
    for (const item of page.items.filter((i: { state: string }) => i.state !== "failed")) {
      expect(item.error).toBeNull();
    }
  });
});
