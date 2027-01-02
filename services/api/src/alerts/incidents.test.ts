import { incidentId, type MessageSnapshot } from "@libredi/alerts";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import type { Role } from "../auth/roles.ts";
import { TokenService } from "../auth/service.ts";
import { AlertIncidentService, MemoryAlertMessageSource } from "./incidents.ts";
import { AlertSettingsService, MemoryAlertSettingsRepository } from "./service.ts";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

let counter = 0;
const message = (
  state: MessageSnapshot["state"],
  agoMinutes: number,
  extra: Partial<MessageSnapshot> & { fileName?: string | null } = {},
) => {
  counter += 1;
  const { fileName, ...snapshot } = extra;
  return {
    fileName: fileName === undefined ? `ORDERS-${counter}.edi` : fileName,
    snapshot: {
      id: `0195f000-0000-7000-8000-${String(counter).padStart(12, "0")}`,
      environment: "test" as const,
      state,
      since: minutesAgo(agoMinutes),
      ...snapshot,
    },
  };
};

async function setup(
  messages: ReturnType<typeof message>[] = [],
  settings: { failed: boolean; stuck: number | null; ack: number | null } = {
    failed: true,
    stuck: 30,
    ack: 120,
  },
) {
  const tokens = new TokenService(new InMemoryTokenRepository());
  const secrets: Record<string, string> = {};
  for (const role of ["viewer", "operator", "admin"] as Role[]) {
    secrets[role] = (
      await tokens.create({ name: role, role, environments: ["test", "production"] })
    ).secret;
  }
  secrets["test-only"] = (
    await tokens.create({ name: "test-only", role: "admin", environments: ["test"] })
  ).secret;
  const alerts = new AlertSettingsService(new MemoryAlertSettingsRepository());
  for (const environment of ["test", "production"] as const) {
    await alerts.save(environment, {
      failed: settings.failed,
      stuckAfterMinutes: settings.stuck,
      acknowledgementWithinMinutes: settings.ack,
      consoleUrl: "https://libredi.example.com",
      channels: [],
    });
  }
  const source = new MemoryAlertMessageSource();
  for (const item of messages) source.add(item);
  const audit = new MemoryAuditLog();
  const app = buildApp({
    tokens,
    alerts,
    audit,
    incidents: new AlertIncidentService(alerts, source, undefined, () => NOW),
  });
  const call = (method: "GET" | "POST", url: string, token = "operator", payload?: object) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${secrets[token]}` },
      ...(payload === undefined ? {} : { payload }),
    });
  return { app, call, source, audit };
}

describe("the incidents of an environment", () => {
  it("lists failed, stuck and unacknowledged messages, oldest first, with the worker's ids", async () => {
    const failed = message("failed", 10, {
      partner: "Sample Retail",
      error: { code: "EDI-STRUCTURE-001", message: "The interchange is not closed." },
    });
    const stuck = message("mapped", 90);
    const unacknowledged = message("delivered", 300, { fileName: null });
    const { call } = await setup([failed, stuck, unacknowledged]);

    const response = await call("GET", "/environments/test/alerts", "viewer");

    expect(response.statusCode).toBe(200);
    expect(response.json().items).toEqual([
      {
        incident: incidentId("missing-acknowledgement", unacknowledged.snapshot),
        kind: "missing-acknowledgement",
        messageId: unacknowledged.snapshot.id,
        fileName: null,
        partner: null,
        state: "delivered",
        since: unacknowledged.snapshot.since.toISOString(),
        error: null,
        acknowledged: null,
      },
      {
        incident: incidentId("stuck", stuck.snapshot),
        kind: "stuck",
        messageId: stuck.snapshot.id,
        fileName: stuck.fileName,
        partner: null,
        state: "mapped",
        since: stuck.snapshot.since.toISOString(),
        error: null,
        acknowledged: null,
      },
      {
        incident: incidentId("failed", failed.snapshot),
        kind: "failed",
        messageId: failed.snapshot.id,
        fileName: failed.fileName,
        partner: "Sample Retail",
        state: "failed",
        since: failed.snapshot.since.toISOString(),
        error: { code: "EDI-STRUCTURE-001", message: "The interchange is not closed." },
        acknowledged: null,
      },
    ]);
  });

  it("lists a message whose acknowledgement did not reach the partner, beside its own incident", async () => {
    const order = message("failed", 10, { error: { code: "MAPPING_FAILED", message: "No date." } });
    const { call, source } = await setup([order]);
    const unanswered = {
      ...order,
      snapshot: {
        ...order.snapshot,
        since: minutesAgo(60),
        error: { code: "REFUSED", message: "The server refused the password." },
      },
    };
    source.unanswered.push(unanswered);
    const { items } = (await call("GET", "/environments/test/alerts", "viewer")).json();
    expect(items).toMatchObject([
      {
        incident: incidentId("acknowledgement-not-delivered", unanswered.snapshot),
        kind: "acknowledgement-not-delivered",
        messageId: order.snapshot.id,
        fileName: order.fileName,
        since: minutesAgo(60).toISOString(),
        error: { code: "REFUSED" },
      },
      { kind: "failed", messageId: order.snapshot.id },
    ]);
    // Someone says they are on it, as for any other.
    const url = `/environments/test/alerts/${items[0].incident}/acknowledge`;
    const taken = await call("POST", url, "operator", {});
    expect(taken.statusCode).toBe(201);
  });

  it("applies the thresholds of the alert settings of the environment", async () => {
    const messages = [message("parsed", 40), message("delivered", 40), message("failed", 5)];
    const strict = await setup(messages, { failed: true, stuck: 30, ack: 30 });
    expect((await strict.call("GET", "/environments/test/alerts")).json().items).toHaveLength(3);

    const lax = await setup(messages, { failed: false, stuck: 60, ack: null });
    expect((await lax.call("GET", "/environments/test/alerts")).json().items).toEqual([]);

    const onlyStuck = await setup(messages, { failed: false, stuck: 30, ack: null });
    const items = (await onlyStuck.call("GET", "/environments/test/alerts")).json().items;
    expect(items.map((item: { kind: string }) => item.kind)).toEqual(["stuck"]);
  });

  it("does not show another environment's incidents, nor to a token without it", async () => {
    const other = message("failed", 10);
    const { call, source } = await setup([message("failed", 20)]);
    source.add({
      ...other,
      snapshot: { ...other.snapshot, environment: "production" },
    });
    const test = (await call("GET", "/environments/test/alerts")).json().items;
    expect(test).toHaveLength(1);
    expect(test[0].messageId).not.toBe(other.snapshot.id);
    const production = (await call("GET", "/environments/production/alerts")).json().items;
    expect(production.map((item: { messageId: string }) => item.messageId)).toEqual([
      other.snapshot.id,
    ]);
    expect((await call("GET", "/environments/production/alerts", "test-only")).statusCode).toBe(
      403,
    );
  });

  it("lists at most the limit, 100 by default, and refuses a limit beyond 500", async () => {
    const many = Array.from({ length: 120 }, (_, index) => message("failed", index + 1));
    const { call } = await setup(many);
    const page = (await call("GET", "/environments/test/alerts")).json();
    expect(page.items).toHaveLength(100);
    // More than listed: the page says so.
    expect(page.truncated).toBe(true);
    expect((await call("GET", "/environments/test/alerts?limit=500")).json().truncated).toBe(false);
    const three = (await call("GET", "/environments/test/alerts?limit=3")).json().items;
    expect(three.map((item: { messageId: string }) => item.messageId)).toEqual(
      many
        .slice()
        .reverse()
        .slice(0, 3)
        .map((item) => item.snapshot.id),
    );
    expect((await call("GET", "/environments/test/alerts?limit=501")).statusCode).toBe(400);
    expect((await call("GET", "/environments/test/alerts?limit=0")).statusCode).toBe(400);
  });

  it("gives each kind its share, so that many of one do not hide the others (#698)", async () => {
    // Of each kind, the newest first.
    const waiting = Array.from({ length: 5_001 }, (_, index) => message("delivered", 300 + index));
    const stuck = Array.from({ length: 60 }, (_, index) => message("mapped", 40 + index));
    const failures = [message("failed", 1), message("failed", 2)];
    const refused = message("validated", 5);
    const { call, source } = await setup([...waiting, ...stuck, ...failures]);
    source.unanswered.push(refused);
    const oldest = (messages: ReturnType<typeof message>[], count: number) =>
      messages.toReversed().slice(0, count);
    const listed = async (limit: number) => {
      const page = (await call("GET", `/environments/test/alerts?limit=${limit}`)).json();
      expect(page.truncated).toBe(true);
      return page.items.map((item: { messageId: string }) => item.messageId);
    };
    const ids = (...messages: ReturnType<typeof message>[]) =>
      messages
        .toSorted((a, b) => a.snapshot.since.getTime() - b.snapshot.since.getTime())
        .map((item) => item.snapshot.id);
    const few = [...failures, refused];
    expect(await listed(100)).toEqual(ids(...few, ...oldest(stuck, 49), ...oldest(waiting, 48)));
    // What a kind leaves goes to the others.
    expect(await listed(500)).toEqual(ids(...few, ...stuck, ...oldest(waiting, 437)));
    // The failures have the first place.
    expect(await listed(1)).toEqual(ids(failures[1] as (typeof failures)[0]));
  }, 30_000);

  it("says that it does not read all of a kind, whose newest cannot be acknowledged", async () => {
    const waiting = Array.from({ length: 5_001 }, (_, index) => message("delivered", 300 + index));
    const service = new AlertIncidentService(
      await (async () => {
        const settings = new AlertSettingsService(new MemoryAlertSettingsRepository());
        await settings.save("test", {
          failed: true,
          stuckAfterMinutes: null,
          acknowledgementWithinMinutes: 120,
          consoleUrl: "https://libredi.example.com",
          channels: [],
        });
        return settings;
      })(),
      {
        // As the database gives them: oldest first.
        candidates: async () => waiting.toReversed(),
        undelivered: async () => [],
      },
      undefined,
      () => NOW,
    );
    const acknowledge = ({ snapshot }: ReturnType<typeof message>) =>
      service.acknowledge("test", incidentId("missing-acknowledgement", snapshot), {
        tokenId: "token",
        note: null,
      });
    expect((await service.list("test", 5_000)).truncated).toBe(true);
    expect(await acknowledge(waiting[0] as (typeof waiting)[0])).toBeUndefined();
    expect((await acknowledge(waiting[1] as (typeof waiting)[0]))?.created).toBe(true);
  }, 30_000);
});

describe("acknowledging an incident", () => {
  const failed = message("failed", 10, {
    error: { code: "EDI-STRUCTURE-001", message: "The interchange is not closed." },
  });
  const incident = incidentId("failed", failed.snapshot);

  it("records it once, and gives the first one back when it is acknowledged again", async () => {
    const { call } = await setup([failed]);
    const url = `/environments/test/alerts/${incident}/acknowledge`;

    const first = await call("POST", url, "operator", { note: "Calling the partner" });
    expect(first.statusCode).toBe(201);
    expect(first.json().acknowledged).toMatchObject({
      at: NOW.toISOString(),
      note: "Calling the partner",
    });

    const again = await call("POST", url, "admin", { note: "Me too" });
    expect(again.statusCode).toBe(200);
    expect(again.json().acknowledged).toEqual(first.json().acknowledged);

    const listed = (await call("GET", "/environments/test/alerts", "viewer")).json().items;
    expect(listed[0].acknowledged).toEqual(first.json().acknowledged);
  });

  it("is audited as alert.acknowledge, once, on the message", async () => {
    const { call, audit } = await setup([failed]);
    const url = `/environments/test/alerts/${incident}/acknowledge`;
    await call("POST", url, "operator", { note: "On it" });
    await call("POST", url, "operator", {});

    const { items } = await audit.list({ action: "alert.acknowledge", limit: 10 });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      environment: "test",
      targetType: "message",
      targetId: failed.snapshot.id,
      outcome: "success",
      details: { incident, kind: "failed", note: "On it" },
    });
  });

  it("answers 404 for an incident that is not current in the environment", async () => {
    const { call } = await setup([failed]);
    const unknown = "0".repeat(64);
    expect(
      (await call("POST", `/environments/test/alerts/${unknown}/acknowledge`, "operator", {}))
        .statusCode,
    ).toBe(404);
    // The incident of test is not one of production.
    expect(
      (await call("POST", `/environments/production/alerts/${incident}/acknowledge`, "admin", {}))
        .statusCode,
    ).toBe(404);
    expect(
      (await call("POST", "/environments/test/alerts/not-hex/acknowledge", "operator", {}))
        .statusCode,
    ).toBe(400);
  });

  it("is for operators in test and admins in production, never for viewers", async () => {
    const test = await setup([failed]);
    const url = `/environments/test/alerts/${incident}/acknowledge`;
    expect((await test.call("POST", url, "viewer", {})).statusCode).toBe(403);
    expect((await test.call("POST", url, "operator", {})).statusCode).toBe(201);

    const production = message("failed", 10);
    production.snapshot = { ...production.snapshot, environment: "production" };
    const prod = await setup([production]);
    const productionUrl = `/environments/production/alerts/${incidentId("failed", production.snapshot)}/acknowledge`;
    expect((await prod.call("POST", productionUrl, "operator", {})).statusCode).toBe(403);
    // The refusal is in the audit log, as a refused replay is.
    const [refused] = (await prod.audit.list({ limit: 5 })).items;
    expect(refused).toMatchObject({
      action: "alert.acknowledge",
      outcome: "refused",
      details: { refusal: "role" },
    });
    expect((await prod.call("POST", productionUrl, "admin", {})).statusCode).toBe(201);
  });

  it("refuses a note of more than 500 characters", async () => {
    const { call } = await setup([failed]);
    const response = await call(
      "POST",
      `/environments/test/alerts/${incident}/acknowledge`,
      "operator",
      { note: "x".repeat(501) },
    );
    expect(response.statusCode).toBe(400);
  });
});
