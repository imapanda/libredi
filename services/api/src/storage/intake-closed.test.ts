import { createHash } from "node:crypto";
import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestApi, type TestApi } from "./testing.ts";

/*
 * What an administrator turns off takes no file: a disabled endpoint, a partner that is not active.
 * The api as server.ts wires it, on PostgreSQL, called over HTTP as the connectors and a person
 * call it. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

const t = "/environments/test";

describe.skipIf(TEST_DATABASE_URL === "")("an intake that an administrator closed", () => {
  let api: TestApi;
  const ids = { partner: "", other: "", endpoint: "", erp: "" };
  let sent = 0;

  /** The bytes of a file of its own, already in the archive. */
  const archived = async () => {
    const bytes = new TextEncoder().encode(`UNB+CLOSED+${sent++}'`);
    const first = await api.call(
      "POST",
      `/messages?environment=test&partnerId=${ids.other}`,
      bytes,
    );
    expect(first.status).toBe(201);
    return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength };
  };
  /** Records an archived file as the connectors do, for an endpoint named by its id or its name. */
  const record = (
    file: { sha256: string; size: number },
    endpointId: string,
    key = `key-${sent++}`,
  ) =>
    api.call("POST", "/messages/archived", {
      environment: "test",
      archiveSha256: file.sha256,
      size: file.size,
      receivedAt: new Date().toISOString(),
      idempotencyKey: key,
      endpointId,
    });
  const set = async (path: string, body: object) =>
    expect((await api.call("PATCH", `${t}/${path}`, body)).status).toBe(200);
  const count = async () =>
    Number((await api.owner.query("SELECT count(*) FROM api.messages")).rows[0].count);

  beforeAll(async () => {
    api = await startTestApi();
    const create = async (path: string, body: object) =>
      (await api.call("POST", `${t}/${path}`, body)).body.id as string;
    ids.partner = await create("partners", { name: "Sample Retail" });
    ids.other = await create("partners", { name: "Another Retail" });
    ids.endpoint = await create("endpoints", {
      name: "retailer sftp",
      kind: "sftp-remote",
      partnerId: ids.partner,
    });
    ids.erp = await create("endpoints", { name: "erp out", kind: "local-folder" });
  });
  afterAll(() => api?.close());

  it("refuses a file that came through a disabled endpoint, by its id or its name, until it is enabled", async () => {
    const file = await archived();
    for (const [id, name] of [
      [ids.endpoint, "retailer sftp"],
      [ids.erp, "erp out"],
    ] as const) {
      await set(`endpoints/${id}`, { enabled: false });
      const before = await count();
      for (const named of [id, name]) {
        const refused = await record(file, named);
        // Neither 413 nor 422: the connectors keep the file at its source.
        expect(refused.status, named).toBe(409);
        expect(refused.body).toMatchObject({
          code: "ENDPOINT_DISABLED",
          detail: `Endpoint ${id} is disabled in test: it takes no file until it is enabled.`,
        });
      }
      expect(await count()).toBe(before);
      const noted = await api.call("GET", "/audit?action=message.refused&limit=1");
      expect(noted.body.items[0]).toMatchObject({
        environment: "test",
        targetType: "endpoint",
        targetId: id,
        outcome: "refused",
        details: { code: "ENDPOINT_DISABLED", endpointId: id },
      });
      await set(`endpoints/${id}`, { enabled: true });
      expect((await record(file, name)).status).toBe(201);
    }
  });

  it("refuses a file of a partner that is not active, through its endpoint or named, until it is", async () => {
    const file = await archived();
    const recorded = await record(file, "retailer sftp", "before");
    expect(recorded.status).toBe(201);
    await set(`partners/${ids.partner}`, { active: false });
    const before = await count();
    const named = () =>
      api.call(
        "POST",
        `/messages?environment=test&partnerId=${ids.partner}`,
        new TextEncoder().encode("UNB+NAMED'"),
      );
    for (const refused of [await record(file, ids.endpoint), await named()]) {
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: "PARTNER_INACTIVE" });
    }
    expect(await count()).toBe(before);
    // Noted once for a partner, whichever way its files come.
    const noted = await api.call("GET", "/audit?action=message.refused&limit=100");
    expect(
      noted.body.items.filter(
        (entry: { details: { code: string } }) => entry.details.code === "PARTNER_INACTIVE",
      ),
    ).toMatchObject([{ targetType: "partner", targetId: ids.partner }]);
    // What was recorded before is given back to a retry, and another partner is not concerned.
    const retry = await record(file, "retailer sftp", "before");
    expect([retry.status, retry.body.id]).toEqual([200, recorded.body.id]);
    await archived();
    await set(`partners/${ids.partner}`, { active: true });
    expect((await named()).status).toBe(201);
  });

  it("says by a code which reference is wrong, for the connectors to tell them apart (#648)", async () => {
    const file = await archived();
    const code = async (answer: Promise<{ status: number; body: { code?: string } }>) => {
      const { status, body } = await answer;
      return [status, body.code];
    };
    expect(await code(record(file, "nowhere"))).toEqual([422, "ENDPOINT_UNKNOWN"]);
    expect(await code(record({ ...file, size: 1 }, "erp out"))).toEqual([
      422,
      "ARCHIVE_OBJECT_MISSING",
    ]);
    expect(
      await code(
        api.call(
          "POST",
          "/messages?environment=test&partnerId=999999",
          new TextEncoder().encode("UNB'"),
        ),
      ),
    ).toEqual([422, "PARTNER_UNKNOWN"]);
  });

  it("does not take a key again for another partner", async () => {
    const send = (partner: string) =>
      api.call(
        "POST",
        `/messages?environment=test&partnerId=${partner}`,
        new TextEncoder().encode("UNB+KEY'"),
        { "idempotency-key": "one-file" },
      );
    const first = await send(ids.partner);
    expect(first.status).toBe(201);
    expect((await send(ids.partner)).body.id).toBe(first.body.id);
    const other = await send(ids.other);
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(other.body.detail).toMatch(/another partner/);
  });
});
