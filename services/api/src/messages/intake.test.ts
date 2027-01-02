import { readFileSync } from "node:fs";
import { type AddressInfo, connect } from "node:net";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it, vi } from "vitest";
import { type AppOptions, buildApp } from "../app.ts";
import { MemoryAuditLog } from "../audit/log.ts";
import { InMemoryTokenRepository } from "../auth/repository.ts";
import { TokenService } from "../auth/service.ts";
import type { ApiLimits } from "../limits.ts";
import { ArchiveObjectGone, IdempotencyConflict, IntakeService } from "./intake.ts";
import { DEFAULT_PARTNER_LIMITS } from "./partner-limits.ts";
import {
  type EndpointDirectory,
  type IntakeArchive,
  MemoryIntakeArchive,
  MemoryProcessingQueue,
  processingGroup,
  sha256Of,
} from "./ports.ts";
import {
  ContentTaken,
  MemoryMessageRepository,
  type MessageRepository,
  type StoredMessage,
} from "./repository.ts";
import {
  attachment,
  CONCURRENT_DOWNLOADS,
  CONCURRENT_DOWNLOADS_PER_TOKEN,
  CONCURRENT_UPLOADS,
  CONCURRENT_UPLOADS_PER_TOKEN,
  UPLOADS_PER_MINUTE,
} from "./routes.ts";
import { uuidv7 } from "./uuid.ts";

const FILE = new TextEncoder().encode(
  "UNB+UNOC:3+SENDER:14+RECEIVER:14+261201:0100+IC0001'UNZ+0+IC0001'",
);
const OTHER = new TextEncoder().encode(
  "UNB+UNOC:3+SENDER:14+RECEIVER:14+261201:0101+IC0002'UNZ+0+IC0002'",
);
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A directory of the partners p1 and p2, in every environment, and of no endpoint. */
const PARTNERS: EndpointDirectory = {
  endpoint: async () => undefined,
  partner: async (_environment, id) => (id === "p1" || id === "p2" ? { active: true } : undefined),
};

function service() {
  const archive = new MemoryIntakeArchive();
  const messages = new MemoryMessageRepository();
  return { archive, messages, intake: new IntakeService({ archive, messages }) };
}

describe("uuidv7", () => {
  it("is a version 7 UUID whose order follows time", () => {
    const first = uuidv7(1_000);
    const second = uuidv7(2_000);
    expect(first).toMatch(UUID7);
    expect(first < second).toBe(true);
  });
});

describe("IntakeService", () => {
  it("archives the bytes and records the message as received", async () => {
    const { intake, archive } = service();
    const { message, replayed } = await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      fileName: "orders.edi",
    });
    expect(replayed).toBe(false);
    expect(message).toMatchObject({
      environment: "test",
      direction: "inbound",
      partnerId: "p1",
      fileSha256: sha256Of(FILE),
      fileName: "orders.edi",
      size: FILE.byteLength,
      state: "received",
      duplicateOf: null,
    });
    expect(message.id).toMatch(UUID7);
    expect(archive.objects.get(sha256Of(FILE))).toEqual(FILE);
    expect(await intake.get(message.id)).toEqual(message);
  });

  it("returns the same message for a retry with the same idempotency key, and records nothing", async () => {
    const { intake } = service();
    const first = await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      idempotencyKey: "k1",
    });
    const retry = await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      idempotencyKey: "k1",
    });
    expect(retry).toEqual({ message: first.message, replayed: true });
  });

  it("refuses the same idempotency key with other bytes", async () => {
    const { intake } = service();
    await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      idempotencyKey: "k1",
    });
    await expect(
      intake.receive({ environment: "test", partnerId: "p1", bytes: OTHER, idempotencyKey: "k1" }),
    ).rejects.toBeInstanceOf(IdempotencyConflict);
  });

  it("keeps idempotency keys apart per environment", async () => {
    const { intake } = service();
    const test = await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      idempotencyKey: "k1",
    });
    const production = await intake.receive({
      environment: "production",
      partnerId: "p1",
      bytes: OTHER,
      idempotencyKey: "k1",
    });
    expect(production.message.id).not.toBe(test.message.id);
  });

  it("records a file received again as a duplicate of the original", async () => {
    const { intake } = service();
    const original = await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    const again = await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    expect(again.message).toMatchObject({ state: "duplicate", duplicateOf: original.message.id });
    expect(again.message.id).not.toBe(original.message.id);
  });

  it.each([
    ["another partner", { environment: "test", partnerId: "p2" }],
    ["another environment", { environment: "production", partnerId: "p1" }],
  ])("does not count the same bytes from %s as a duplicate", async (_label, other) => {
    const { intake } = service();
    await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    const second = await intake.receive({ ...other, bytes: FILE });
    expect(second.message.state).toBe("received");
  });

  it("records one message for concurrent retries with the same key", async () => {
    const { intake } = service();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        intake.receive({
          environment: "test",
          partnerId: "p1",
          bytes: FILE,
          idempotencyKey: "same",
        }),
      ),
    );
    expect(new Set(results.map((result) => result.message.id)).size).toBe(1);
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
  });

  it("asks for the file again when retention removed it between its write and its record", async () => {
    const archive = new MemoryIntakeArchive();
    // The archive has these bytes already, from a message past its retention, and skips the
    // write; retention removes them before the record is written.
    await archive.put(FILE);
    let removes = true;
    class RemovedMeanwhile extends MemoryMessageRepository {
      override async insert(message: StoredMessage, idempotencyKey?: string): Promise<void> {
        if (removes) archive.objects.clear();
        removes = false;
        await super.insert(message, idempotencyKey);
      }
    }
    const messages = new RemovedMeanwhile();
    const intake = new IntakeService({ archive, messages });
    const file = { environment: "test", partnerId: "p1", bytes: FILE, idempotencyKey: "k1" };
    await expect(intake.receive(file)).rejects.toMatchObject({
      statusCode: 503,
      retryAfterSeconds: 5,
    });
    expect(await messages.list({ environment: "test", limit: 10 })).toEqual([]);
    const { message, replayed } = await intake.receive(file);
    expect([message.state, replayed]).toEqual(["received", false]);
    expect(await archive.stat(message.fileSha256)).toEqual({ size: FILE.length });
  });

  it("takes a file part by part, and keeps nothing of one that fails on the way", async () => {
    const archive = new MemoryIntakeArchive();
    const messages = new MemoryMessageRepository();
    const intake = new IntakeService({
      archive,
      messages,
      partnerLimits: { ...DEFAULT_PARTNER_LIMITS, maxFileBytes: 10 },
    });
    async function* parts(...texts: (string | Error)[]) {
      for (const text of texts) {
        if (text instanceof Error) throw text;
        yield new TextEncoder().encode(text);
      }
    }
    const receive = (bytes: AsyncIterable<Uint8Array>, size?: number) =>
      intake.receive({ environment: "test", partnerId: "p1", bytes, size });
    const { message } = await receive(parts("UNB+", "12345'"));
    expect(message).toMatchObject({
      size: 10,
      fileSha256: sha256Of(new TextEncoder().encode("UNB+12345'")),
    });
    expect(archive.objects.size).toBe(1);

    // Too large, said in advance: not a byte of it is read.
    let read = false;
    async function* unread() {
      read = true;
      yield new Uint8Array(11);
    }
    await expect(receive(unread(), 11)).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(read).toBe(false);
    // Too large and not said, or said to be smaller: refused as it passes the limit.
    for (const size of [undefined, 3]) {
      await expect(receive(parts("12345", "678901"), size)).rejects.toMatchObject({
        code: "FILE_TOO_LARGE",
        message: "The file has more than 10 bytes; a partner's file may have 10 at most.",
      });
    }
    await expect(receive(parts())).rejects.toMatchObject({ name: "EmptyFile", statusCode: 400 });
    await expect(receive(parts("UNB", new Error("aborted")))).rejects.toMatchObject({
      name: "IncompleteFile",
      statusCode: 400,
    });
    expect(archive.objects.size).toBe(1);
    expect(await messages.list({ environment: "test", limit: 10 })).toHaveLength(1);
  });

  it("reads the file of a request sent again to know that it is the same, and does not keep it again", async () => {
    const archive = new MemoryIntakeArchive();
    const intake = new IntakeService({ archive });
    const file = { environment: "test", partnerId: "p1", idempotencyKey: "k1" };
    const first = await intake.receive({ ...file, bytes: FILE });
    archive.objects.clear();
    const again = await intake.receive({ ...file, bytes: FILE });
    expect([again.replayed, again.message.id]).toEqual([true, first.message.id]);
    await expect(intake.receive({ ...file, bytes: OTHER })).rejects.toMatchObject({
      name: "IdempotencyConflict",
    });
    expect(archive.objects.size).toBe(0);
  });

  it("refuses, records nothing and asks for a retry when a connector's file went before its record", async () => {
    const archive = new MemoryIntakeArchive();
    const { sha256, size } = await archive.put(FILE);
    class RemovedMeanwhile extends MemoryMessageRepository {
      override async insert(message: StoredMessage, idempotencyKey?: string): Promise<void> {
        archive.objects.clear();
        await super.insert(message, idempotencyKey);
      }
    }
    const messages = new RemovedMeanwhile();
    const intake = new IntakeService({ archive, messages });
    const request = {
      environment: "test",
      partnerId: "p1",
      sha256,
      size,
      receivedAt: new Date(),
      idempotencyKey: "k1",
    };
    await expect(intake.receiveArchived(request)).rejects.toBeInstanceOf(ArchiveObjectGone);
    expect(await messages.findByIdempotencyKey("test", "k1")).toBeUndefined();
  });

  it("records nothing when the archive fails: no record without its bytes", async () => {
    const messages = new MemoryMessageRepository();
    const failing: IntakeArchive = {
      put: async () => {
        throw new Error("disk full");
      },
      read: async function* () {},
      stat: async () => undefined,
    };
    const intake = new IntakeService({ archive: failing, messages });
    await expect(
      intake.receive({ environment: "test", partnerId: "p1", bytes: FILE, idempotencyKey: "k" }),
    ).rejects.toThrow("disk full");
    expect(await messages.findByIdempotencyKey("test", "k")).toBeUndefined();
  });
});

describe("POST /messages and GET /messages/{id}", () => {
  async function setup() {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const operator = (
      await tokens.create({ name: "erp", role: "operator", environments: ["test", "production"] })
    ).secret;
    const viewer = (
      await tokens.create({ name: "reader", role: "viewer", environments: ["test", "production"] })
    ).secret;
    // The partners of the environments, p1 and p2: a file sent to the api names one (#480).
    const app = buildApp({ tokens, intake: new IntakeService({ endpoints: PARTNERS }) });
    const post = (
      bytes: Uint8Array | string,
      headers: Record<string, string> = {},
      query = "environment=test&partnerId=p1",
    ) =>
      app.inject({
        method: "POST",
        url: `/messages?${query}`,
        headers: {
          authorization: `Bearer ${operator}`,
          "content-type": "application/octet-stream",
          ...headers,
        },
        payload: typeof bytes === "string" ? bytes : Buffer.from(bytes),
      });
    return { app, operator, viewer, post };
  }

  it("answers 201 with the message, which can be read back", async () => {
    const { app, post, viewer } = await setup();
    const created = await post(FILE, {}, "environment=test&fileName=orders.edi&partnerId=p1");
    expect(created.statusCode).toBe(201);
    const message = created.json();
    expect(message).toMatchObject({
      state: "received",
      fileName: "orders.edi",
      partnerId: "p1",
      size: FILE.byteLength,
    });
    expect(created.headers["location"]).toBe(`messages/${message.id}`);

    const read = await app.inject({
      url: `/messages/${message.id}`,
      headers: { authorization: `Bearer ${viewer}` },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(message);
  });

  it("answers a repeated intake with the same message id (Idempotency-Key)", async () => {
    const { post } = await setup();
    const first = await post(FILE, { "idempotency-key": "erp-batch-42" });
    const retry = await post(FILE, { "idempotency-key": "erp-batch-42" });
    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().id).toBe(first.json().id);

    const conflict = await post(OTHER, { "idempotency-key": "erp-batch-42" });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().detail).toContain(first.json().id);
  });

  it("records a resent file as a duplicate", async () => {
    const { post } = await setup();
    const first = await post(FILE);
    const again = await post(FILE);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toMatchObject({ state: "duplicate", duplicateOf: first.json().id });
  });

  it.each(["application/edifact", "text/plain", "application/xml"])(
    "takes a %s body as bytes",
    async (type) => {
      const { post } = await setup();
      const response = await post(FILE, { "content-type": type });
      expect(response.statusCode).toBe(201);
      expect(response.json().fileSha256).toBe(sha256Of(FILE));
    },
  );

  it.each([
    ["an empty body", "", {}, "environment=test", 400],
    ["no environment", FILE, {}, "", 400],
    // Refused before validation: no token has it (#274: fail closed).
    ["an invalid environment", FILE, {}, "environment=Prod!", 403],
    [
      "an invalid idempotency key",
      FILE,
      { "idempotency-key": "has spaces" },
      "environment=test",
      400,
    ],
  ] as const)("refuses %s", async (_label, body, headers, query, status) => {
    const { post } = await setup();
    const response = await post(body, headers, query);
    expect(response.statusCode).toBe(status);
    expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
  });

  it("needs the operator role to receive, and the viewer role to read", async () => {
    const { app, viewer } = await setup();
    const forbidden = await app.inject({
      method: "POST",
      url: "/messages?environment=test",
      headers: { authorization: `Bearer ${viewer}`, "content-type": "application/octet-stream" },
      payload: Buffer.from(FILE),
    });
    expect(forbidden.statusCode).toBe(403);
    expect((await app.inject({ url: `/messages/${uuidv7()}` })).statusCode).toBe(401);
  });

  it("serves the bytes of a message as they were received", async () => {
    const { app, post, viewer } = await setup();
    const message = (
      await post(FILE, {}, "environment=test&partnerId=p1&fileName=Orders%20%C3%A9t%C3%A9.edi")
    ).json();
    const response = await app.inject({
      url: `/messages/${message.id}/content`,
      headers: { authorization: `Bearer ${viewer}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    expect(response.headers["content-disposition"]).toBe(
      "attachment; filename=\"Orders _t_.edi\"; filename*=UTF-8''Orders%20%C3%A9t%C3%A9.edi",
    );
    // Data, whatever the proxy: never run, sniffed, framed or read by another site.
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(response.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(new Uint8Array(response.rawPayload)).toEqual(FILE);
    // A list of messages, and a refusal, are kept by no cache either.
    const list = await app.inject({
      url: "/messages?environment=test",
      headers: { authorization: `Bearer ${viewer}` },
    });
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.headers["content-security-policy"]).toMatch(/default-src 'none'/);
    const refused = await app.inject({ url: "/messages?environment=test" });
    expect(refused.statusCode).toBe(401);
    expect(refused.headers["x-content-type-options"]).toBe("nosniff");
    expect(refused.headers["cache-control"]).toBe("no-store");
  });

  it.each([
    ['report".html', `attachment; filename="report_.html"; filename*=UTF-8''report%22.html`],
    [
      "../../evil;x=1",
      `attachment; filename=".._.._evil_x=1"; filename*=UTF-8''..%2F..%2Fevil%3Bx%3D1`,
    ],
    [
      "o'brien (1)*.edi",
      `attachment; filename="o'brien (1)*.edi"; filename*=UTF-8''o%27brien%20%281%29%2A.edi`,
    ],
    [
      "line\r\nX-Evil: 1",
      `attachment; filename="line__X-Evil: 1"; filename*=UTF-8''line%0D%0AX-Evil%3A%201`,
    ],
    ["", `attachment; filename="file"; filename*=UTF-8''file`],
    ["a\uD800b.edi", `attachment; filename="a_b.edi"; filename*=UTF-8''a%EF%BF%BDb.edi`],
  ])(
    "names a download %j as an attachment, in a header nothing can break out of",
    (name, header) => {
      expect(attachment(name)).toBe(header);
    },
  );

  it("refuses to serve bytes that no longer match their SHA-256", async () => {
    const archive = new MemoryIntakeArchive();
    const intake = new IntakeService({ archive });
    const { message } = await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    archive.objects.set(message.fileSha256, OTHER);
    await expect(intake.content(message)).rejects.toThrow(/damaged/);
  });

  it("answers 404 for an unknown message", async () => {
    const { app, viewer } = await setup();
    const response = await app.inject({
      url: `/messages/${uuidv7()}`,
      headers: { authorization: `Bearer ${viewer}` },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe("GET /messages", () => {
  async function setup() {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const viewer = (
      await tokens.create({ name: "reader", role: "viewer", environments: ["test", "production"] })
    ).secret;
    let clock = Date.parse("2026-11-01T00:00:00Z");
    // One minute between messages, so that dates and ids are ordered.
    const now = () => {
      clock += 60_000;
      return new Date(clock);
    };
    const intake = new IntakeService({ now });
    const app = buildApp({ tokens, intake });
    const list = (query: string) =>
      app.inject({ url: `/messages?${query}`, headers: { authorization: `Bearer ${viewer}` } });
    return { intake, list };
  }
  const bytes = (n: number) =>
    new TextEncoder().encode(`UNB+UNOC:3+A:14+B:14+261101:0000+REF${n}'`);

  it("lists the messages of an environment, newest first, a page at a time", async () => {
    const { intake, list } = await setup();
    for (let n = 1; n <= 5; n++) {
      await intake.receive({
        environment: "test",
        partnerId: "p1",
        bytes: bytes(n),
        fileName: `orders-${n}.edi`,
      });
    }
    await intake.receive({ environment: "production", partnerId: "p1", bytes: bytes(9) });

    const first = (await list("environment=test&limit=2")).json();
    expect(first.items.map((m: { fileName: string }) => m.fileName)).toEqual([
      "orders-5.edi",
      "orders-4.edi",
    ]);
    expect(first.nextCursor).toBe(first.items[1].id);
    const second = (await list(`environment=test&limit=2&cursor=${first.nextCursor}`)).json();
    expect(second.items.map((m: { fileName: string }) => m.fileName)).toEqual([
      "orders-3.edi",
      "orders-2.edi",
    ]);
    const last = (await list(`environment=test&limit=2&cursor=${second.nextCursor}`)).json();
    expect(last.items).toHaveLength(1);
    expect(last.nextCursor).toBeNull();
  });

  it("filters on state, partner, dates and text", async () => {
    const { intake, list } = await setup();
    const a = await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: bytes(1),
      fileName: "INVOIC.edi",
    });
    await intake.receive({ environment: "test", partnerId: "p1", bytes: bytes(1) }); // duplicate
    const c = await intake.receive({
      environment: "test",
      partnerId: "p2",
      bytes: bytes(3),
      fileName: "orders.edi",
    });
    const names = async (query: string) =>
      (await list(`environment=test&${query}`)).json().items.map((m: { id: string }) => m.id);

    expect(await names("state=duplicate")).toHaveLength(1);
    expect(await names("partnerId=p2")).toEqual([c.message.id]);
    expect(await names("q=invoic")).toEqual([a.message.id]);
    expect(await names(`q=${c.message.id.slice(0, 13)}`)).toEqual([c.message.id]);
    const from = encodeURIComponent(c.message.receivedAt.toISOString());
    expect(await names(`receivedFrom=${from}`)).toEqual([c.message.id]);
    expect(await names(`receivedTo=${from}`)).toHaveLength(2);
  });

  it.each([
    "",
    "environment=test&limit=0",
    "environment=test&limit=101",
    "environment=test&state=lost",
  ])("refuses the query %j", async (query) => {
    const { list } = await setup();
    expect((await list(query)).statusCode).toBe(400);
  });
});

describe("POST /messages/archived", () => {
  async function setup() {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const operator = (
      await tokens.create({
        name: "connectors",
        role: "operator",
        environments: ["test", "production"],
      })
    ).secret;
    const viewer = (
      await tokens.create({ name: "reader", role: "viewer", environments: ["test", "production"] })
    ).secret;
    const testOnly = (await tokens.create({ name: "test connectors", role: "operator" })).secret;
    const archive = new MemoryIntakeArchive();
    // Endpoint 7 ("retailer sftp") is a partner's (p1), endpoint 8 ("erp out") the ERP's, and
    // endpoint 9 ("erp-sftp") the ERP's on the SFTP gateway.
    const endpoints = {
      endpoint: async (_environment: string, idOrName: string) =>
        idOrName === "7" || idOrName === "retailer sftp"
          ? { id: "7", partnerId: "p1", enabled: true }
          : idOrName === "8" || idOrName === "erp out"
            ? { id: "8", partnerId: null, enabled: true }
            : idOrName === "9" || idOrName === "erp-sftp"
              ? { id: "9", partnerId: null, kind: "sftp-folder", enabled: true }
              : undefined,
    };
    const intake = new IntakeService({ archive, endpoints });
    const app = buildApp({ tokens, intake });
    const record = (payload: object, token = operator) =>
      app.inject({
        method: "POST",
        url: "/messages/archived",
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
    return { app, archive, intake, record, viewer, testOnly };
  }
  const reference = (overrides: object = {}) => ({
    environment: "test",
    archiveSha256: sha256Of(FILE),
    size: FILE.byteLength,
    receivedAt: "2026-12-01T01:00:00.000Z",
    idempotencyKey: "sftp-retailer:orders-42.edi:2026-12-01T01:00:00Z",
    endpointId: "7",
    remoteName: "orders-42.edi",
    ...overrides,
  });

  it("records a file the connector archived, with its endpoint, name and reception time", async () => {
    const { archive, record } = await setup();
    await archive.put(FILE);
    const created = await record(reference());
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      state: "received",
      endpointId: "7",
      fileName: "orders-42.edi",
      fileSha256: sha256Of(FILE),
      size: FILE.byteLength,
      receivedAt: "2026-12-01T01:00:00.000Z",
    });
  });

  it("takes an endpoint named as the connectors name it, and keeps its id", async () => {
    const { app, archive, record, viewer } = await setup();
    await archive.put(FILE);
    const created = await record(reference({ endpointId: "erp out" }));
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ endpointId: "8", direction: "outbound" });
    // What is read back is what was answered.
    const read = await app.inject({
      url: `/messages/${created.json().id}`,
      headers: { authorization: `Bearer ${viewer}` },
    });
    expect(read.json()).toEqual(created.json());
  });

  it("answers a retry with the same message, and records a second file with the same bytes as a duplicate", async () => {
    const { archive, record } = await setup();
    await archive.put(FILE);
    const first = (await record(reference())).json();
    const retry = await record(reference());
    expect(retry.statusCode).toBe(200);
    expect(retry.json().id).toBe(first.id);
    const again = await record(reference({ idempotencyKey: "sftp-retailer:orders-43.edi" }));
    expect(again.json()).toMatchObject({ state: "duplicate", duplicateOf: first.id });
  });

  it("refuses a file of an environment the token does not have, and hides its messages (#274)", async () => {
    const { app, archive, record, testOnly } = await setup();
    await archive.put(FILE);
    const created = (await record(reference({ environment: "production" }))).json();
    const refused = await record(
      reference({ environment: "production", idempotencyKey: "other" }),
      testOnly,
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toMatch(/production/);
    for (const url of [`/messages/${created.id}`, `/messages/${created.id}/content`]) {
      const hidden = await app.inject({ url, headers: { authorization: `Bearer ${testOnly}` } });
      expect(hidden.statusCode, url).toBe(404);
    }
  });

  it("reads no byte of a message the token may not see", async () => {
    const { app, archive, record, testOnly } = await setup();
    await archive.put(FILE);
    const created = (await record(reference({ environment: "production" }))).json();
    const read = vi.spyOn(archive, "read");
    const as = (url: string) =>
      app.inject({ url, headers: { authorization: `Bearer ${testOnly}` } });
    // The message is found and its environment checked first: the archive is not read for it.
    const hidden = await as(`/messages/${created.id}/content`);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().detail).toBe("There is no message with this id.");
    // Nor for what is not the id of a message: the same answer.
    const notAnId = await as("/messages/not-an-id/content");
    expect(notAnId.statusCode).toBe(404);
    expect(notAnId.json().detail).toBe("There is no message with this id.");
    expect(read).not.toHaveBeenCalled();
  });

  it("looks up only what is the id of a message, on every route that takes one", async () => {
    const { app, intake, viewer } = await setup();
    const lookup = vi.spyOn(intake, "get");
    for (const route of ["", "/content", "/history"]) {
      const response = await app.inject({
        url: `/messages/not-an-id${route}`,
        headers: { authorization: `Bearer ${viewer}` },
      });
      expect(response.statusCode, route).toBe(404);
    }
    // PostgreSQL keeps ids as uuid: anything else would fail there rather than be not found.
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses a reference the archive does not hold, or with another size, with 422", async () => {
    const { archive, record } = await setup();
    const missing = await record(reference());
    expect(missing.statusCode).toBe(422);
    expect(missing.json().detail).toMatch(/holds no object/);
    await archive.put(FILE);
    const wrongSize = await record(reference({ size: FILE.byteLength + 1 }));
    expect(wrongSize.statusCode).toBe(422);
    // The same answer: nothing says the object exists, nor its size (#149).
    expect(wrongSize.json().detail.replace(/\d+ bytes/, "")).toBe(
      missing.json().detail.replace(/\d+ bytes/, ""),
    );
    expect(wrongSize.json().detail).not.toContain(String(FILE.byteLength));
  });

  it("takes the direction from the endpoint: a partner's is inbound, the ERP's outbound", async () => {
    const { archive, record } = await setup();
    await archive.put(FILE);
    const fromPartner = (await record(reference({ idempotencyKey: "a" }))).json();
    expect(fromPartner).toMatchObject({ direction: "inbound", partnerId: "p1", endpointId: "7" });
    const fromErp = (await record(reference({ idempotencyKey: "b", endpointId: "8" }))).json();
    expect(fromErp).toMatchObject({ direction: "outbound", partnerId: null, endpointId: "8" });
    // The same bytes in the other direction are not a duplicate: directions are kept apart.
    expect(fromErp.state).toBe("received");
    // Without an endpoint, the caller names the partner the file comes from (#480).
    const noEndpoint = (
      await record(reference({ idempotencyKey: "c", endpointId: undefined, partnerId: "p2" }))
    ).json();
    expect(noEndpoint).toMatchObject({ direction: "inbound", partnerId: "p2", endpointId: null });
    const neither = await record(reference({ idempotencyKey: "d", endpointId: undefined }));
    expect(neither.statusCode).toBe(422);
    expect(neither.json().detail).toMatch(/endpointId.*partnerId/);
  });

  it("refuses a partner other than the one of the endpoint, and keeps the one named for the ERP", async () => {
    const { archive, record } = await setup();
    await archive.put(FILE);
    const wrong = await record(reference({ idempotencyKey: "w", partnerId: "p2" }));
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().detail).toBe("Endpoint 7 belongs to partner p1, not p2.");
    const same = await record(reference({ idempotencyKey: "s", partnerId: "p1" }));
    expect(same.json()).toMatchObject({ direction: "inbound", partnerId: "p1" });
    const forPartner = await record(
      reference({ idempotencyKey: "e", endpointId: "8", partnerId: "p2" }),
    );
    expect(forPartner.json()).toMatchObject({ direction: "outbound", partnerId: "p2" });
  });

  it("refuses a partner on the ERP's endpoint of the SFTP gateway, and takes the ERP's own files (#546)", async () => {
    const { archive, record } = await setup();
    await archive.put(FILE);
    // A partner's SFTPGo user mapped to the ERP's endpoint by mistake: refused for good, so the
    // gateway sets the file aside rather than send it on to partners as the ERP's.
    const mapped = await record(
      reference({ idempotencyKey: "m", endpointId: "erp-sftp", partnerId: "p2" }),
    );
    expect(mapped.statusCode).toBe(422);
    expect(mapped.json().detail).toBe(
      "Endpoint erp-sftp is the ERP's on the SFTP gateway: a file of partner p2 does not come through it.",
    );
    const own = await record(reference({ idempotencyKey: "o", endpointId: "erp-sftp" }));
    expect(own.json()).toMatchObject({ direction: "outbound", partnerId: null, endpointId: "9" });
  });

  it("refuses an endpoint the environment does not have, with 422", async () => {
    const { archive, record } = await setup();
    await archive.put(FILE);
    const response = await record(reference({ endpointId: "99" }));
    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toMatch(/no endpoint 99/);
  });

  it("needs the operator role and a valid reference", async () => {
    const { record, viewer } = await setup();
    expect((await record(reference(), viewer)).statusCode).toBe(403);
    expect((await record(reference({ archiveSha256: "not-a-sha" }))).statusCode).toBe(400);
    expect((await record(reference({ idempotencyKey: undefined }))).statusCode).toBe(400);
  });
});

describe("the processing job", () => {
  const envelopeSchema = JSON.parse(
    readFileSync(
      new URL("../../../../contracts/jobs/job-envelope.schema.json", import.meta.url),
      "utf8",
    ),
  ) as object;
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  const validEnvelope = ajv.compile(envelopeSchema);

  it("sends message.parse for an original, in the envelope of contracts/jobs", async () => {
    const queue = new MemoryProcessingQueue();
    const intake = new IntakeService({ queue });
    const traceparent = "00-12345678901234567890123456789012-1234567890123456-01";
    const { message } = await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      traceparent,
    });
    expect(queue.sent).toHaveLength(1);
    const [{ queue: name, job } = { queue: "", job: undefined }] = queue.sent;
    expect(name).toBe("messages");
    expect(job).toMatchObject({
      type: "message.parse",
      version: 1,
      messageId: message.id,
      environment: "test",
      traceparent,
      payload: { fileSha256: message.fileSha256 },
    });
    expect(validEnvelope(job), JSON.stringify(validEnvelope.errors)).toBe(true);
  });

  it("names whose job it is, so that one partner's files take turns with the others' (#811)", async () => {
    const queue = new MemoryProcessingQueue();
    const intake = new IntakeService({ queue });
    await intake.receive({ environment: "production", partnerId: "p1", bytes: FILE });
    expect(queue.groups).toEqual(["production/p1"]);
    // A file of the ERP: its partner is known once it is read.
    const file = { environment: "test", partnerId: null, endpointId: "7" };
    expect(processingGroup(file)).toBe("test/endpoint/7");
    expect(processingGroup({ ...file, partnerId: "p1" })).toBe("test/p1");
    expect(processingGroup({ ...file, endpointId: null })).toBe("test/");
  });

  it("sends nothing for a duplicate, a retry, or an environment that jobs do not know", async () => {
    const queue = new MemoryProcessingQueue();
    const intake = new IntakeService({ queue });
    await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      idempotencyKey: "k",
    });
    await intake.receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
      idempotencyKey: "k",
    });
    await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    await intake.receive({ environment: "staging", partnerId: "p1", bytes: OTHER });
    expect(queue.sent).toHaveLength(1);
  });

  it("carries the trace context of an HTTP intake", async () => {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const operator = (
      await tokens.create({ name: "erp", role: "operator", environments: ["test", "production"] })
    ).secret;
    const queue = new MemoryProcessingQueue();
    const app = buildApp({ tokens, intake: new IntakeService({ queue }) });
    await app.inject({
      method: "POST",
      url: "/messages?environment=test&partnerId=p1",
      headers: {
        authorization: `Bearer ${operator}`,
        "content-type": "application/octet-stream",
        traceparent: "00-12345678901234567890123456789012-1234567890123456-01",
      },
      payload: Buffer.from(FILE),
    });
    expect(queue.sent[0]?.job.traceparent).toMatch(
      /^00-12345678901234567890123456789012-[0-9a-f]{16}-01$/,
    );
    expect(queue.sent[0]?.job.environment).toBe("test");
  });

  it("gives back the duplicate keys of a message that could not be recorded", async () => {
    const messages = new MemoryMessageRepository();
    let fail = true;
    const flaky = Object.create(messages) as MemoryMessageRepository;
    flaky.insert = async (message, key) => {
      if (fail) {
        fail = false;
        throw new Error("database unavailable");
      }
      return messages.insert(message, key);
    };
    flaky.partnerUsage = (...args) => messages.partnerUsage(...args);
    const intake = new IntakeService({ messages: flaky });
    await expect(
      intake.receive({ environment: "test", partnerId: "p1", bytes: FILE }),
    ).rejects.toThrow("unavailable");
    // The resend is the original, not the duplicate of a message that was never recorded.
    expect(
      (await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE })).message.state,
    ).toBe("received");
  });
});

describe("one unit of work per intake (claim, record, job)", () => {
  it("records nothing, and claims nothing, when the job cannot be sent", async () => {
    const messages = new MemoryMessageRepository();
    const queue = new MemoryProcessingQueue();
    let down = true;
    const flaky = {
      sent: queue.sent,
      send: async (name: string, job: Parameters<typeof queue.send>[1]) => {
        if (down) throw new Error("the queue is down");
        await queue.send(name, job);
      },
    };
    const intake = new IntakeService({ messages, queue: flaky });
    await expect(
      intake.receive({ environment: "test", partnerId: "p1", bytes: FILE }),
    ).rejects.toThrow(/down/);
    expect(await messages.list({ environment: "test", limit: 10 })).toEqual([]);
    expect(queue.sent).toEqual([]);

    // The claim went back with the rest: the same file is an original, not a duplicate of nothing.
    down = false;
    const { message } = await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    expect(message.state).toBe("received");
    expect(queue.sent).toHaveLength(1);
  });

  it("records a copy that arrived with its original as a duplicate, not as an error", async () => {
    const messages = new MemoryMessageRepository();
    const queue = new MemoryProcessingQueue();
    const original = await new IntakeService({ messages, queue }).receive({
      environment: "test",
      partnerId: "p1",
      bytes: FILE,
    });
    // A store whose check missed the original (it was not committed yet) and whose insert then
    // finds it, as PostgreSQL's unique index on content does.
    let raced = false;
    const racing = Object.assign(Object.create(null) as object, {
      insert: async (message: StoredMessage, key?: string) => {
        if (message.state === "received" && !raced) {
          raced = true;
          throw new ContentTaken(original.message.id);
        }
        await messages.insert(message, key);
      },
      findById: (id: string) => messages.findById(id),
      findByIdempotencyKey: (environment: string, key: string) =>
        messages.findByIdempotencyKey(environment, key),
      list: (filter: Parameters<typeof messages.list>[0]) => messages.list(filter),
      partnerUsage: (...args: Parameters<typeof messages.partnerUsage>) =>
        messages.partnerUsage(...args),
    }) as MessageRepository;
    const blind = { check: async () => ({ duplicate: false as const }), release: async () => {} };
    const intake = new IntakeService({ messages: racing, queue, duplicates: blind });
    const { message } = await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    expect(message).toMatchObject({ state: "duplicate", duplicateOf: original.message.id });
    expect(await messages.findById(message.id)).toMatchObject({ state: "duplicate" });
    // Only the original was sent to the worker.
    expect(queue.sent).toHaveLength(1);
  });
});

describe("who may send a file as a partner (#480)", () => {
  async function setup() {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const both: ("test" | "production")[] = ["test", "production"];
    const operator = (await tokens.create({ name: "erp", role: "operator", environments: both }))
      .secret;
    const admin = (await tokens.create({ name: "root", role: "admin", environments: both })).secret;
    const archive = new MemoryIntakeArchive();
    const audit = new MemoryAuditLog();
    const intake = new IntakeService({ archive, endpoints: PARTNERS });
    const app = buildApp({ tokens, intake, audit });
    const post = (query: string, token = operator) =>
      app.inject({
        method: "POST",
        url: `/messages?${query}`,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
        payload: Buffer.from(FILE),
      });
    let keys = 0;
    const record = (payload: object, token = operator) =>
      app.inject({
        method: "POST",
        url: "/messages/archived",
        headers: { authorization: `Bearer ${token}` },
        payload: {
          archiveSha256: sha256Of(FILE),
          size: FILE.byteLength,
          receivedAt: "2026-12-01T01:00:00.000Z",
          idempotencyKey: `archived-${keys++}`,
          ...payload,
        },
      });
    // Who sent each file, and for which partner: the entries message.receive (#460).
    const posted = async () =>
      (await audit.list({ action: "message.receive", limit: 50 })).items.map((entry) => ({
        environment: entry.environment,
        tokenName: entry.tokenName,
        details: { partnerId: entry.details["partnerId"], via: entry.details["via"] },
      }));
    return { app, archive, post, record, posted, admin };
  }

  it("needs a partner of the environment", async () => {
    const { post } = await setup();
    expect((await post("environment=test")).statusCode).toBe(400);
    const unknown = await post("environment=test&partnerId=p9");
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().detail).toMatch(/no partner p9 in test/);
  });

  it("lets an operator send as a partner in test, and only an administrator in production", async () => {
    const { archive, post, posted, admin } = await setup();
    expect((await post("environment=test&partnerId=p1")).statusCode).toBe(201);
    const refused = await post("environment=production&partnerId=p1");
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toMatch(/only an administrator/);
    expect((await post("environment=production&partnerId=p1", admin)).statusCode).toBe(201);
    // Each file sent so is in the audit log, with who sent it and as which partner.
    expect(await posted()).toEqual([
      {
        environment: "production",
        tokenName: "root",
        details: { partnerId: "p1", via: "upload" },
      },
      {
        environment: "test",
        tokenName: "erp",
        details: { partnerId: "p1", via: "upload" },
      },
    ]);
    expect(archive.objects.size).toBe(1);
  });

  it("applies the same rules to a file already archived that names its partner, not its endpoint", async () => {
    const { archive, record, posted, admin } = await setup();
    await archive.put(FILE);
    expect((await record({ environment: "test" })).statusCode).toBe(422);
    expect((await record({ environment: "test", partnerId: "p9" })).statusCode).toBe(422);
    expect((await record({ environment: "production", partnerId: "p1" })).statusCode).toBe(403);
    const sent = await record({ environment: "production", partnerId: "p2" }, admin);
    expect(sent.statusCode).toBe(201);
    expect(sent.json()).toMatchObject({ direction: "inbound", partnerId: "p2", endpointId: null });
    expect((await posted()).map((entry) => entry.details["partnerId"])).toEqual(["p2"]);
  });

  it("takes a file already archived only from the services of the deployment, not through the proxy", async () => {
    const { app, archive, admin } = await setup();
    await archive.put(FILE);
    const payload = {
      environment: "test",
      partnerId: "p1",
      archiveSha256: sha256Of(FILE),
      size: FILE.byteLength,
      receivedAt: "2026-12-01T01:00:00.000Z",
      idempotencyKey: "outside",
    };
    const proxied = await app.inject({
      method: "POST",
      url: "/messages/archived",
      headers: { authorization: `Bearer ${admin}`, "x-forwarded-for": "198.51.100.7" },
      payload,
    });
    expect(proxied.statusCode).toBe(403);
    expect(proxied.json().detail).toMatch(/services of the deployment/);
    const outside = await app.inject({
      method: "POST",
      url: "/messages/archived",
      remoteAddress: "203.0.113.9",
      headers: { authorization: `Bearer ${admin}` },
      payload,
    });
    expect(outside.statusCode).toBe(403);
  });

  it("records a time to come as the api's own: a file counts from when it is recorded", async () => {
    const { archive, record } = await setup();
    await archive.put(FILE);
    const before = Date.now();
    const sent = await record({
      environment: "test",
      partnerId: "p1",
      receivedAt: "2099-01-01T00:00:00.000Z",
    });
    expect(sent.statusCode).toBe(201);
    const receivedAt = Date.parse(sent.json().receivedAt);
    expect(receivedAt).toBeGreaterThanOrEqual(before);
    expect(receivedAt).toBeLessThanOrEqual(Date.now());
  });
});

describe("ids, cursors and uploads (#469)", () => {
  async function setup(
    archive: IntakeArchive = new MemoryIntakeArchive(),
    repository = new InMemoryTokenRepository(),
  ) {
    const tokens = new TokenService(repository);
    const operator = async (name: string) =>
      (await tokens.create({ name, role: "operator", environments: ["test", "production"] }))
        .secret;
    const secrets = [await operator("erp"), await operator("other")];
    const app = buildApp({ tokens, intake: new IntakeService({ archive, endpoints: PARTNERS }) });
    const call = (method: "GET" | "POST", url: string, payload?: unknown, as = 0) =>
      app.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${secrets[as]}`,
          // A replay needs its key (#439); a file sent does not.
          ...(url.endsWith("/replay") ? { "idempotency-key": "replay-1" } : {}),
          ...(payload instanceof Uint8Array ? { "content-type": "application/octet-stream" } : {}),
        },
        ...(payload === undefined
          ? {}
          : {
              payload: payload instanceof Uint8Array ? Buffer.from(payload) : (payload as object),
            }),
      });
    return { app, call, secret: secrets[0] as string };
  }

  /** An archive whose writes wait for `release`; `waiting` counts the writes begun. */
  function slowArchive() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = new MemoryIntakeArchive();
    const state = { waiting: 0, release: () => release() };
    const archive: IntakeArchive = {
      put: async (bytes, options) => {
        state.waiting += 1;
        await gate;
        return inner.put(bytes, options);
      },
      read: (sha256) => inner.read(sha256),
      stat: (sha256) => inner.stat(sha256),
    };
    return { archive, state };
  }
  const until = async (condition: () => boolean) => {
    while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  it("answers an id that is no message's with 404, and a cursor that is none with 400", async () => {
    const { call } = await setup();
    expect((await call("GET", "/messages/x/content")).statusCode).toBe(404);
    const replay = await call("POST", "/environments/test/messages/x/replay", {
      mappings: [{ mappingId: "1", version: 1 }],
    });
    expect(replay.statusCode).toBe(404);
    expect((await call("GET", "/messages?environment=test&cursor=x")).statusCode).toBe(400);
    expect((await call("GET", `/messages?environment=test&cursor=${uuidv7()}`)).statusCode).toBe(
      200,
    );
  });

  it("lets a token send so many files a minute", async () => {
    const { call } = await setup();
    const body = (n: number) => new TextEncoder().encode(`UNB+${n}'`);
    for (let n = 0; n < UPLOADS_PER_MINUTE; n++) {
      const sent = await call("POST", "/messages?environment=test&partnerId=p1", body(n));
      expect(sent.statusCode, `file ${n + 1}`).toBe(201);
    }
    const limited = await call("POST", "/messages?environment=test&partnerId=p1", body(-1));
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
  });

  it("receives a few files at once on a replica, and asks the others to come back", async () => {
    const { archive, state } = slowArchive();
    const { call } = await setup(archive);
    const body = (n: number) => new TextEncoder().encode(`UNB+${n}'`);
    // Two tokens, each at its own limit: together they fill the replica.
    const first = Array.from({ length: CONCURRENT_UPLOADS }, (_, n) =>
      call(
        "POST",
        "/messages?environment=test&partnerId=p1",
        body(n),
        Math.floor(n / CONCURRENT_UPLOADS_PER_TOKEN),
      ),
    );
    await until(() => state.waiting >= CONCURRENT_UPLOADS);
    const busy = await call("POST", "/messages?environment=test&partnerId=p1", body(99), 1);
    expect(busy.statusCode).toBe(503);
    expect(busy.headers["retry-after"]).toBe("5");
    state.release();
    expect((await Promise.all(first)).map((answer) => answer.statusCode)).toEqual(
      Array(CONCURRENT_UPLOADS).fill(201),
    );
    // Once they are answered, the replica takes files again.
    expect(
      (await call("POST", "/messages?environment=test&partnerId=p1", body(100))).statusCode,
    ).toBe(201);
  });

  it("lets one token send only a part of the files a replica receives at once", async () => {
    expect(CONCURRENT_UPLOADS_PER_TOKEN).toBeLessThan(CONCURRENT_UPLOADS);
    const { archive, state } = slowArchive();
    const { call } = await setup(archive);
    const body = (n: number) => new TextEncoder().encode(`UNB+${n}'`);
    const first = Array.from({ length: CONCURRENT_UPLOADS_PER_TOKEN }, (_, n) =>
      call("POST", "/messages?environment=test&partnerId=p1", body(n)),
    );
    await until(() => state.waiting >= CONCURRENT_UPLOADS_PER_TOKEN);
    // A token that trickles its bodies cannot take the places of the others.
    const more = await call("POST", "/messages?environment=test&partnerId=p1", body(50));
    expect(more.statusCode).toBe(503);
    expect(more.json().detail).toContain("A token sends");
    const other = call("POST", "/messages?environment=test&partnerId=p2", body(51), 1);
    await until(() => state.waiting > CONCURRENT_UPLOADS_PER_TOKEN);
    state.release();
    expect((await other).statusCode).toBe(201);
    expect((await Promise.all(first)).map((answer) => answer.statusCode)).toEqual(
      Array(CONCURRENT_UPLOADS_PER_TOKEN).fill(201),
    );
    // The refused upload spent none of the token's files of the minute, and its places are back.
    expect(
      (await call("POST", "/messages?environment=test&partnerId=p1", body(52))).statusCode,
    ).toBe(201);
  });

  it("takes no place for an upload whose client left while its token was checked", async () => {
    // Token checks that wait until the test lets them go.
    let hold: Promise<void> | undefined;
    let checking = 0;
    class SlowTokens extends InMemoryTokenRepository {
      override async findById(id: string) {
        checking += 1;
        await hold;
        return super.findById(id);
      }
    }
    const { app, call, secret } = await setup(new MemoryIntakeArchive(), new SlowTokens());
    await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const { port } = app.server.address() as AddressInfo;
      for (let n = 0; n < CONCURRENT_UPLOADS; n++) {
        let letGo = () => {};
        hold = new Promise<void>((resolve) => {
          letGo = resolve;
        });
        const before = checking;
        const socket = connect(port, "127.0.0.1");
        socket.on("error", () => {});
        socket.write(
          `POST /messages?environment=test&partnerId=p1 HTTP/1.1\r\nhost: api\r\n` +
            `authorization: Bearer ${secret}\r\ncontent-type: application/octet-stream\r\n` +
            `content-length: 10\r\n\r\nUNB`,
        );
        await until(() => checking > before);
        // Gone before the token is known: the api has nothing to answer it.
        await new Promise<void>((resolve) => socket.destroy() && socket.once("close", resolve));
        await new Promise((resolve) => setTimeout(resolve, 20));
        letGo();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      hold = undefined;
      // Had they kept their places, the token and the replica would be full.
      const sent = await Promise.all(
        Array.from({ length: CONCURRENT_UPLOADS_PER_TOKEN }, (_, n) =>
          call(
            "POST",
            "/messages?environment=test&partnerId=p1",
            new TextEncoder().encode(`UNB+${n}'`),
          ),
        ),
      );
      expect(sent.map((answer) => answer.statusCode)).toEqual(
        Array(CONCURRENT_UPLOADS_PER_TOKEN).fill(201),
      );
    } finally {
      await app.close();
    }
  });

  it("gives back the place of an upload whose client left before the answer", async () => {
    const { archive, state } = slowArchive();
    const { app, call, secret } = await setup(archive);
    await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const { port } = app.server.address() as AddressInfo;
      for (let n = 0; n < CONCURRENT_UPLOADS_PER_TOKEN; n++) {
        const socket = connect(port, "127.0.0.1");
        socket.on("error", () => {});
        socket.write(
          `POST /messages?environment=test&partnerId=p1 HTTP/1.1\r\nhost: api\r\n` +
            `authorization: Bearer ${secret}\r\ncontent-type: application/octet-stream\r\n` +
            `content-length: 4\r\n\r\nUNB${n}`,
        );
        // The whole file is received and is being archived when the client leaves.
        await until(() => state.waiting > n);
        await new Promise<void>((resolve) => socket.destroy() && socket.once("close", resolve));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      const next = () =>
        call(
          "POST",
          "/messages?environment=test&partnerId=p1",
          new TextEncoder().encode("UNB+next'"),
        );
      // The files of the clients that left are still being written: their places are taken.
      const early = await next();
      expect(early.statusCode).toBe(503);
      expect(early.json()).toMatchObject({ code: "OVERLOADED" });
      state.release();
      await expect.poll(async () => (await next()).statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });
});

describe("downloads", () => {
  const PART = 1024 * 1024;

  /** An archive whose objects are `parts` of 1 MiB, counting the parts read and the files open. */
  function largeFiles(parts: number, damaged = false) {
    const inner = new MemoryIntakeArchive();
    const state = { read: 0, open: 0 };
    const archive: IntakeArchive = {
      put: (bytes, options) => inner.put(bytes, options),
      stat: async () => ({ size: parts * PART }),
      read: async function* () {
        state.open += 1;
        try {
          for (let n = 1; n <= parts; n++) {
            if (damaged && n === parts) throw new Error("the object is damaged");
            state.read += 1;
            yield new Uint8Array(PART).fill(n);
          }
        } finally {
          state.open -= 1;
        }
      },
    };
    return { archive, state };
  }

  async function setup(
    archive: IntakeArchive,
    limits: Partial<ApiLimits> = {},
    options: AppOptions = {},
  ) {
    const tokens = new TokenService(new InMemoryTokenRepository());
    const secrets = await Promise.all(
      ["first", "second", "third"].map(
        async (name) => (await tokens.create({ name, role: "viewer" })).secret,
      ),
    );
    const intake = new IntakeService({ archive, endpoints: PARTNERS });
    const { message } = await intake.receive({ environment: "test", partnerId: "p1", bytes: FILE });
    const app = buildApp({ tokens, intake, limits, ...options });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/messages/${message.id}/content`;
    const get = (as = 0) => fetch(url, { headers: { authorization: `Bearer ${secrets[as]}` } });
    /** A client that reads the first bytes of the answer, then nothing until it leaves. */
    const stalled = async (as = 0) => {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.write(
        `GET /messages/${message.id}/content HTTP/1.1\r\nhost: api\r\n` +
          `authorization: Bearer ${secrets[as]}\r\n\r\n`,
      );
      const start = await new Promise<Buffer>((resolve) => socket.once("data", resolve));
      socket.pause();
      return { socket, start: start.toString("latin1") };
    };
    return { app, get, stalled };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("reads a file as its client takes it, and closes it when the client leaves", async () => {
    const { archive, state } = largeFiles(50);
    const { app, stalled } = await setup(archive);
    try {
      const { socket, start } = await stalled();
      expect(start).toContain("HTTP/1.1 200");
      await settled();
      // What fits in the buffers of the connection and a few parts, never the 50 MiB of the file.
      expect(state.read).toBeLessThan(20);
      expect(state.open).toBe(1);
      socket.destroy();
      await vi.waitFor(() => expect(state.open).toBe(0));
    } finally {
      await app.close();
    }
  });

  it("sends the whole file, with its length", async () => {
    const { archive, state } = largeFiles(3);
    const { app, get } = await setup(archive);
    try {
      const response = await get();
      expect(response.headers.get("content-length")).toBe(String(3 * PART));
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect([bytes.length, bytes[0], bytes.at(-1)]).toEqual([3 * PART, 1, 3]);
      expect(state.open).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("never ends a damaged file as if it were whole", async () => {
    const small = await setup(largeFiles(1, true).archive);
    const large = await setup(largeFiles(3, true).archive);
    try {
      // Damaged and small: an error, before anything is sent.
      expect((await small.get()).status).toBe(500);
      // Large: known at its end only, so the answer is cut short of its length.
      const cut = await large.get();
      expect(cut.status).toBe(200);
      await expect(cut.arrayBuffer()).rejects.toThrow();
    } finally {
      await Promise.all([small.app.close(), large.app.close()]);
    }
  });

  it("cuts a client that stops reading, which then keeps neither its place nor the file", async () => {
    const { archive, state } = largeFiles(50);
    const { app, stalled } = await setup(archive, { downloadTimeoutMs: 100 });
    try {
      const all = await Promise.all(
        Array.from({ length: CONCURRENT_DOWNLOADS_PER_TOKEN }, () => stalled()),
      );
      await vi.waitFor(() => expect(state.open).toBe(0), { timeout: 5_000 });
      // None of them left: the api did, and the token may download again.
      const next = await stalled();
      expect(next.start).toContain("HTTP/1.1 200");
      for (const { socket } of [...all, next]) socket.destroy();
    } finally {
      await app.close();
    }
  });

  it("closes a file opened after the route answered that it took too long", async () => {
    const { archive, state } = largeFiles(3);
    let letGo = () => {};
    let gate: Promise<void> | undefined;
    const stat = archive.stat;
    const { app, get } = await setup(
      {
        ...archive,
        // The file is open when its size is asked for, and the answer is slow to come.
        stat: async (sha256) => {
          await gate;
          return stat(sha256);
        },
      },
      { routeTimeoutMs: 100 },
    );
    try {
      gate = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      expect((await get()).status).toBe(503);
      expect(state.open).toBe(1);
      letGo();
      await vi.waitFor(() => expect(state.open).toBe(0));
    } finally {
      await app.close();
    }
  });

  it("sends as many files at once as the operator says", async () => {
    const { archive } = largeFiles(50);
    const downloadsAtOnce = CONCURRENT_DOWNLOADS + 1;
    const { app, get, stalled } = await setup(archive, {}, { downloadsAtOnce });
    try {
      const sockets = [];
      for (let n = 0; n < downloadsAtOnce; n++) {
        const { socket, start } = await stalled(Math.floor(n / CONCURRENT_DOWNLOADS_PER_TOKEN));
        expect(start).toContain("HTTP/1.1 200");
        sockets.push(socket);
      }
      const more = await get(2);
      expect(more.status).toBe(503);
      expect(((await more.json()) as { detail: string }).detail).toContain("This replica sends");
      for (const socket of sockets) socket.destroy();
    } finally {
      await app.close();
    }
  });

  it("sends a few files at once to a token and from a replica", async () => {
    const { archive } = largeFiles(50);
    const { app, get, stalled } = await setup(archive);
    try {
      const sockets = [];
      for (let n = 0; n < CONCURRENT_DOWNLOADS_PER_TOKEN; n++) sockets.push(await stalled(0));
      const more = await get(0);
      expect([more.status, more.headers.get("retry-after")]).toEqual([503, "5"]);
      expect(((await more.json()) as { detail: string }).detail).toContain("A token receives");
      for (let n = CONCURRENT_DOWNLOADS_PER_TOKEN; n < CONCURRENT_DOWNLOADS; n++) {
        sockets.push(await stalled(1));
      }
      expect((await get(2)).status).toBe(503);
      // Every client leaves without reading the rest: the places are back.
      for (const { socket } of sockets) socket.destroy();
      await settled();
      const next = await stalled(0);
      expect(next.start).toContain("HTTP/1.1 200");
      next.socket.destroy();
    } finally {
      await app.close();
    }
  });
});
