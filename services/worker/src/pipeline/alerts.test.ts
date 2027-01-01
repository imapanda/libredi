import type { PGlite } from "@electric-sql/pglite";
import {
  type AlertSettings,
  alertEmail,
  alertEvent,
  checkSettings,
  endpointIncident,
  findIncidents,
  type Incident,
  MemoryAlertStore,
  sendAlerts,
} from "@libredi/alerts";
import { createQueue, type Job, PermanentError, type SqlClient } from "@libredi/queue";
import { databaseWithPgmq } from "@libredi/queue/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileName } from "./alerts.ts";
import {
  alertDeliveryId,
  alertSenders,
  createEventHandler,
  DELIVER_QUEUE,
  deliverJobs,
  isAlertDelivery,
  MemoryArchive,
  MemoryMessageStore,
} from "./index.ts";

/*
 * Alerts delivered by the connectors (#315): the worker sends a transport.deliver job to the
 * endpoint the channel names, with the event (webhook) or the email text archived. Fictitious data.
 */

const NOW = new Date("2026-01-15T12:00:00Z");
const settings: AlertSettings = {
  environment: "production",
  failed: true,
  stuckAfterMinutes: 30,
  acknowledgementWithinMinutes: 240,
  consoleUrl: "https://libredi.example.com",
  channels: [
    { type: "email", to: ["edi-team@example.com"], endpoint: "alerts-mail" },
    {
      type: "webhook",
      url: "https://hooks.example.com/libredi",
      secret: "a-webhook-secret-of-at-least-32-characters",
      endpoint: "alerts-hook",
    },
  ],
};
const failed = {
  id: "0193a5f0-7c2e-7a41-9d52-4a3f0d9d7a11",
  environment: "production" as const,
  state: "failed" as const,
  since: new Date(NOW.getTime() - 60_000),
  partner: "Example Retail",
  reference: "ORD000042",
  error: { code: "MAPPING_FAILED", message: "The order has no delivery date." },
};

let db: PGlite;
let archive: MemoryArchive;

const deliveries = async () =>
  (
    await db.query<{ message: Job }>(`SELECT message FROM pgmq.q_${DELIVER_QUEUE} ORDER BY msg_id`)
  ).rows.map((row) => row.message);
const send = (
  store = new MemoryAlertStore(),
  incidents: Incident[] = findIncidents([failed], settings, NOW),
) =>
  sendAlerts(incidents, settings, {
    store,
    senders: alertSenders({
      client: db as unknown as SqlClient,
      archive,
      environment: "production",
      now: () => NOW,
    }),
    now: NOW,
  });

beforeEach(async () => {
  db = await databaseWithPgmq();
  await createQueue(db, DELIVER_QUEUE);
  archive = new MemoryArchive();
}, 20_000);
afterEach(() => db.close());

describe("alerts delivered by the connectors", () => {
  it("sends one transport.deliver per channel, to the endpoint it names, with the event or the email archived", async () => {
    expect(await send()).toEqual({ sent: 2, skipped: 0, failed: [] });
    const [mail, hook, ...more] = await deliveries();
    expect(more).toEqual([]);
    for (const job of [mail, hook]) expect(deliverJobs.check(job)).toEqual(job);

    const [incident] = findIncidents([failed], settings, NOW);
    const event = alertEvent(incident as NonNullable<typeof incident>, settings);
    expect(hook).toMatchObject({
      type: "transport.deliver",
      environment: "production",
      messageId: alertDeliveryId(event.id, settings.channels[1] as never),
      payload: { endpoint: "alerts-hook", contentType: "application/json" },
    });
    const body = JSON.parse(
      new TextDecoder().decode(await archive.get(hook?.payload["archiveSha256"] as string)),
    );
    expect(body).toEqual(event);

    const email = alertEmail(event, ["edi-team@example.com"]);
    expect(mail).toMatchObject({
      messageId: alertDeliveryId(event.id, settings.channels[0] as never),
      payload: {
        endpoint: "alerts-mail",
        // The subject, as a file name partners' systems keep (#472): "Production - ...".
        fileName: fileName(email.subject, ".txt"),
        // The mail keeps the real subject, colon included: the job carries it.
        subject: email.subject,
        contentType: "text/plain; charset=utf-8",
      },
    });
    expect(
      new TextDecoder().decode(await archive.get(mail?.payload["archiveSha256"] as string)),
    ).toBe(email.text);
  });

  it("sends an incident once per channel, with the same delivery id, however often it is found", async () => {
    const store = new MemoryAlertStore();
    await send(store);
    expect(await send(store)).toEqual({ sent: 0, skipped: 2, failed: [] });
    expect(await deliveries()).toHaveLength(2);
    const [incident] = findIncidents([failed], settings, NOW);
    const id = (incident as NonNullable<typeof incident>).id;
    const [email, hook] = settings.channels;
    expect(alertDeliveryId(id, email as never)).toBe(alertDeliveryId(id, email as never));
    expect(alertDeliveryId(id, email as never)).not.toBe(alertDeliveryId(id, hook as never));
    expect(isAlertDelivery(alertDeliveryId(id, hook as never))).toBe(true);
    expect(isAlertDelivery(failed.id)).toBe(false); // a message: UUID v7
  });

  it("sends an endpoint incident too, and the job goes with the transaction that claims the alert", async () => {
    const incident = endpointIncident("certificate-expiring", {
      id: "retail-ftps",
      environment: "production",
      since: NOW,
      notAfter: new Date("2026-01-22T00:00:00Z"),
      daysLeft: 7,
    });
    await db.query("BEGIN");
    await send(new MemoryAlertStore(), [incident]);
    await db.query("ROLLBACK");
    expect(await deliveries()).toEqual([]);
    await send(new MemoryAlertStore(), [incident]);
    expect((await deliveries()).map((job) => job.payload["endpoint"])).toEqual([
      "alerts-mail",
      "alerts-hook",
    ]);
  });

  it("reports a channel that names no endpoint as failed, and sends nothing for it", async () => {
    const report = await sendAlerts(
      findIncidents([failed], settings, NOW),
      { ...settings, channels: [{ type: "email", to: ["edi-team@example.com"] }] },
      {
        store: new MemoryAlertStore(),
        senders: alertSenders({
          client: db as unknown as SqlClient,
          archive,
          environment: "production",
        }),
        now: NOW,
      },
    );
    expect(report.sent).toBe(0);
    expect(report.failed[0]?.reason).toContain("names no endpoint");
    expect(await deliveries()).toEqual([]);
  });

  it("checks the name of the endpoint a channel names", () => {
    expect(checkSettings(settings)).toEqual([]);
    expect(
      checkSettings({
        ...settings,
        channels: [{ type: "email", to: ["edi-team@example.com"], endpoint: "../mail" }],
      }),
    ).toEqual([
      "channels[0]: the endpoint is the name of an outbound endpoint of the connectors, such as alerts-mail",
    ]);
  });
});

describe("the result of an alert's delivery", () => {
  const result = (messageId: string, outcome: "delivered" | "failed") => ({
    type: "transport.result",
    version: 1,
    messageId,
    environment: "production" as const,
    enqueuedAt: NOW.toISOString(),
    payload: {
      deliveryId: "7",
      archiveSha256: "a".repeat(64),
      outcome,
      at: NOW.toISOString(),
      attempt: 1,
      ...(outcome === "failed"
        ? { error: { code: "WEBHOOK_REFUSED", message: "The receiver answered 500." } }
        : {}),
    },
  });

  it("goes to the alerts, and changes no message", async () => {
    const seen: unknown[] = [];
    const store = new MemoryMessageStore();
    const handler = createEventHandler({
      store,
      alertResult: (id, outcome, error) => void seen.push({ id, outcome, error }),
    });
    const id = alertDeliveryId("e".repeat(64), settings.channels[1] as never);
    await handler(result(id, "failed") as Job, db as unknown as SqlClient, {} as never);
    await handler(result(id, "delivered") as Job, db as unknown as SqlClient, {} as never);
    expect(seen).toEqual([
      {
        id,
        outcome: "failed",
        error: { code: "WEBHOOK_REFUSED", message: "The receiver answered 500." },
      },
      { id, outcome: "delivered", error: undefined },
    ]);
    expect(store.messages.size).toBe(0);
  });

  it("still refuses the result of a message it does not know", async () => {
    const handler = createEventHandler({ store: new MemoryMessageStore() });
    await expect(
      handler(result(failed.id, "delivered") as Job, db as unknown as SqlClient, {} as never),
    ).rejects.toThrow(PermanentError);
  });
});

describe("the file name of an alert's delivery (#472)", () => {
  it("keeps the summary readable, without what partners' systems store or show wrongly", () => {
    expect(fileName("Production: certificate of endpoint erp expires in 5 days.", ".txt")).toBe(
      "Production - certificate of endpoint erp expires in 5 days.txt",
    );
    expect(fileName('a/b\\c*d?e"f<g>h|i\u202ej\u0085k\u200bl', ".txt")).toBe(
      "a b c d e f g h i j k l.txt",
    );
    expect(fileName("  ..  ", ".txt")).toBe("alert.txt");
    expect(fileName("CON", ".txt")).toBe("alert - CON.txt");
    expect(fileName("nul ", ".log")).toBe("alert - nul.log");
  });

  it("stays within 200 bytes with its extension, cut on a character", () => {
    const name = fileName("é".repeat(300), ".txt");
    expect(Buffer.byteLength(name, "utf8")).toBe(200);
    expect(name.endsWith("é.txt")).toBe(true);
    // Four bytes a character, two UTF-16 units: never cut in the middle.
    const faces = fileName("\u{1f600}".repeat(100), ".txt");
    expect(Buffer.byteLength(faces, "utf8")).toBe(200);
    expect(faces).toBe(`${"\u{1f600}".repeat(49)}.txt`);
  });

  it("reads colons in a row as one dash", () => {
    expect(fileName("a::b", ".txt")).toBe("a - b.txt");
    expect(fileName("a: :b", ".txt")).toBe("a - b.txt");
    expect(fileName("Test: a - b", ".txt")).toBe("Test - a - b.txt");
  });
});
