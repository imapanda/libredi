import { randomBytes } from "node:crypto";
import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testCertificate } from "../configuration/test-certificate.ts";
import { type Answer, startTestApi, type TestApi } from "./testing.ts";

/*
 * A change and its entry in the audit log are kept together or not at all (#696), and two people
 * who change the same thing do not undo each other (#687, #699): the api as server.ts wires it, on
 * PostgreSQL. Skipped without LIBREDI_TEST_DATABASE_URL.
 */

const t = "/environments/test";
/** A mapping from a canonical order, whose fixture passes. */
const MAPPING = {
  formatVersion: 1,
  name: "Order to ERP",
  version: 1,
  flow: {
    direction: "outbound",
    message: { syntax: "csv", type: "orders", version: "1" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: { number: { expression: "documentNumber", confidence: "high" } },
  fixtures: [
    {
      name: "one",
      input: {
        documentType: "order",
        schemaVersion: 1,
        documentNumber: "PO-1",
        issueDate: "2030-10-15",
        parties: { buyer: { gln: "9520000000011" }, supplier: { gln: "9520000000035" } },
        lines: [
          {
            lineNumber: 1,
            product: { gtin: "9520000010010" },
            quantity: { value: "2", unit: "PCE" },
          },
        ],
      },
      expected: { number: "PO-1" },
    },
  ],
};

describe.skipIf(TEST_DATABASE_URL === "")("a change of the configuration", () => {
  let api: TestApi;
  const ids = {
    partner: "",
    endpoint: "",
    mapping: "",
    flow: "",
    token: "",
    specification: "",
    certificate: "",
    nextCertificate: "",
  };
  const certificate = (serial: number) => ({
    as2Id: "SAMPLE",
    certificate: testCertificate({ serial }).certificate,
  });
  const made = async (path: string, body: object): Promise<string> => {
    const answer = await api.call("POST", path, body);
    expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(201);
    return answer.body.id ?? answer.body.token.id;
  };
  const alerts = (to: string) => ({
    failed: true,
    stuckAfterMinutes: 60,
    acknowledgementWithinMinutes: null,
    consoleUrl: "https://libredi.example.com",
    channels: [{ type: "email", to: [to], endpoint: "alerts-mail" }],
  });
  /** The incident of a message that failed a moment ago. */
  const failedMessage = async (): Promise<string> => {
    const file = randomBytes(32);
    await api.owner.query("INSERT INTO api.archive_objects VALUES ($1, 1) ON CONFLICT DO NOTHING", [
      file,
    ]);
    const { rows } = await api.owner.query(
      `INSERT INTO api.messages (environment_id, direction, partner_id, file_sha256)
          SELECT id, 'inbound', $1, $2 FROM api.environments WHERE key = 'test' RETURNING id`,
      [ids.partner, file],
    );
    await api.owner.query(
      "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, $2)",
      [rows[0].id, { code: "X", message: "fictitious" }],
    );
    const { items } = (await api.call("GET", `${t}/alerts`)).body;
    return items.find(({ messageId }: { messageId: string }) => messageId === rows[0].id).incident;
  };
  const reviewed = async () =>
    (await api.call("POST", `${t}/flows/${ids.flow}/promotion/check`)).body.digest as string;

  beforeAll(async () => {
    api = await startTestApi();
    ids.partner = await made(`${t}/partners`, { name: "Sample Retail" });
    ids.endpoint = await made(`${t}/endpoints`, { name: "drop", kind: "sftp-remote" });
    ids.mapping = await made("/mappings", { name: "orders" });
    await api.call("POST", `/mappings/${ids.mapping}/versions`, { document: MAPPING });
    ids.flow = await made(`${t}/flows`, {
      partnerId: ids.partner,
      name: "Orders",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D96A",
      mappings: [{ mappingId: ids.mapping, version: 1 }],
    });
    ids.token = await made("/tokens", { name: "victim", role: "viewer" });
    ids.specification = await made(`${t}/specifications`, {
      name: "guide",
      kind: "sample",
      content: "UNB",
    });
    ids.certificate = await made(`${t}/as2-certificates`, certificate(1));
    ids.nextCertificate = await made(`${t}/as2-certificates`, certificate(2));
    await api.call("PUT", `${t}/endpoints/${ids.endpoint}/secrets/password`, { value: "Fict1" });
    await api.call("PUT", `${t}/alert-settings`, alerts("first@example.com"));
  });
  afterAll(() => api?.close());
  beforeEach(() => {
    api.logged.length = 0;
  });

  it("is not made when it cannot be recorded", async () => {
    /** All that the api keeps, but the audit log and the times of use. */
    const state = async () =>
      JSON.stringify(
        await Promise.all(
          [
            "partners",
            "partner_identifiers",
            "reference_counters",
            "endpoints",
            "endpoint_secrets",
            "mappings",
            "mapping_versions",
            "flows",
            "flow_mappings",
            "tokens",
            "alert_settings",
            "alert_tests",
            "alert_acknowledgements",
            "specifications",
            "as2_certificates",
          ].map(
            async (table) =>
              (await api.owner.query(`SELECT to_jsonb(x) AS row FROM api.${table} x ORDER BY 1`))
                .rows,
          ),
        ),
      );
    const incident = await failedMessage();
    const digest = await reviewed();
    const before = await state();
    await api.owner.query("REVOKE INSERT ON api.audit_log FROM libredi_api");
    try {
      const changes: [string, string, object?][] = [
        ["POST", `${t}/partners`, { name: "Unrecorded" }],
        ["PATCH", `${t}/partners/${ids.partner}`, { active: false }],
        ["PUT", `${t}/partners/${ids.partner}/numbering`, { prefix: "IC", width: 6, next: 901 }],
        ["POST", `${t}/endpoints`, { name: "unrecorded", kind: "local-folder" }],
        ["PATCH", `${t}/endpoints/${ids.endpoint}`, { enabled: false }],
        ["PUT", `${t}/endpoints/${ids.endpoint}/secrets/password`, { value: "Other" }],
        ["DELETE", `${t}/endpoints/${ids.endpoint}/secrets/password`],
        ["POST", "/mappings", { name: "unrecorded" }],
        ["POST", `/mappings/${ids.mapping}/versions`, { document: MAPPING }],
        [
          "POST",
          `${t}/flows`,
          {
            partnerId: ids.partner,
            name: "Unrecorded",
            direction: "inbound",
            messageType: "INVOIC",
            messageVersion: "D96A",
            mappings: [],
          },
        ],
        ["PATCH", `${t}/flows/${ids.flow}`, { enabled: false }],
        ["POST", `${t}/flows/${ids.flow}/promotion`, { reviewed: digest }],
        ["PUT", `${t}/alert-settings`, alerts("other@example.com")],
        ["POST", `${t}/alert-settings/test`],
        ["POST", `${t}/alerts/${incident}/acknowledge`, { note: "on it" }],
        ["POST", "/tokens", { name: "unrecorded", role: "viewer" }],
        ["POST", `/tokens/${ids.token}/rotation`, {}],
        ["DELETE", `/tokens/${ids.token}`],
        ["POST", `${t}/specifications`, { name: "unrecorded", kind: "sample", content: "UNB" }],
        ["DELETE", `${t}/specifications/${ids.specification}`],
        ["POST", `${t}/as2-certificates`, { ...certificate(3), as2Id: "UNRECORDED" }],
        ["POST", `${t}/as2-certificates/${ids.nextCertificate}/promotion`],
        ["DELETE", `${t}/as2-certificates/${ids.nextCertificate}`],
      ];
      for (const [method, path, body] of changes) {
        const answer = await api.call(method, path, body);
        expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBe(500);
        expect(await state(), `${method} ${path}`).toBe(before);
      }
      // A file that came in is kept whatever happens to its entry: the archive has it.
      const file = await api.call(
        "POST",
        `/messages?environment=test&partnerId=${ids.partner}`,
        new TextEncoder().encode("UNB+KEPT'"),
      );
      expect(file.status).toBe(201);
    } finally {
      await api.owner.query("GRANT INSERT ON api.audit_log TO libredi_api");
    }
  });

  it("that promotes a flow is recorded in production too, with the partner it created", async () => {
    const answer = await api.call("POST", `${t}/flows/${ids.flow}/promotion`, {
      reviewed: await reviewed(),
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const { id, partnerId } = answer.body.flow;
    const entries = async (environment: string) =>
      (await api.call("GET", `/audit?environment=${environment}&limit=2`)).body.items;
    expect(await entries("production")).toMatchObject([
      {
        action: "partner.create",
        targetId: partnerId,
        details: { name: "Sample Retail", promotedWith: id },
      },
      {
        action: "flow.promote",
        targetId: id,
        details: {
          from: "test",
          fromFlowId: ids.flow,
          versions: [`${ids.mapping}@1`],
          replaced: false,
        },
      },
    ]);
    expect((await entries("test"))[0]).toMatchObject({
      action: "flow.promote",
      targetId: ids.flow,
      details: { productionFlowId: id },
    });
  });

  it("that is not the promotion reviewed is recorded as refused", async () => {
    const answer = await api.call("POST", `${t}/flows/${ids.flow}/promotion`, {
      reviewed: "0".repeat(64),
    });
    expect(answer).toMatchObject({ status: 409, body: { code: "PROMOTION_CHANGED" } });
    expect((await api.call("GET", "/audit?limit=1")).body.items[0]).toMatchObject({
      action: "flow.promote",
      targetId: ids.flow,
      outcome: "refused",
      details: { refusal: "PROMOTION_CHANGED" },
    });
  });

  it("that stops a flow of production is not undone by a promotion made at the same moment (#782)", async () => {
    const promote = async (digest: string) =>
      api.call("POST", `${t}/flows/${ids.flow}/promotion`, { reviewed: digest });
    const production = (await promote(await reviewed())).body.flow.id;
    const digest = await reviewed();
    const stop = await api.owner.connect();
    try {
      // The stop is made, and not committed yet, when the promotion reads production.
      await stop.query("BEGIN");
      await stop.query("UPDATE api.flows SET enabled = false WHERE id = $1", [production]);
      const promotion = promote(digest);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await stop.query("COMMIT");
      expect(await promotion).toMatchObject({ status: 409, body: { code: "PROMOTION_CHANGED" } });
    } finally {
      stop.release();
    }
    const { rows } = await api.owner.query("SELECT enabled FROM api.flows WHERE id = $1", [
      production,
    ]);
    expect(rows).toEqual([{ enabled: false }]);
    // Reviewed again, it starts it: the report named the flow as it was.
    expect((await promote(await reviewed())).body.flow).toMatchObject({ enabled: true });
  });

  it("that the database refuses says why, with what there is", async () => {
    const numbering = `${t}/partners/${ids.partner}/numbering`;
    const set = (body: object) => api.call("PUT", numbering, body);
    // The reason is read after the refusal, in the transaction of the change and of its entry.
    expect(await set({ prefix: "IC", width: 6 })).toMatchObject({
      status: 400,
      body: { detail: expect.stringContaining("Give the next number") },
    });
    expect((await set({ prefix: "IC", width: 6, next: 471 })).status).toBe(200);
    expect(await set({ prefix: "", width: 2 })).toMatchObject({
      status: 400,
      body: { detail: expect.stringContaining("The number 471 does not fit") },
    });
    expect((await api.call("GET", numbering)).body).toMatchObject({ prefix: "IC", next: 471 });
  });

  it("made at the same moment as another of the same thing keeps both", async () => {
    for (let round = 0; round < 10; round++) {
      await api.call("PATCH", `${t}/endpoints/${ids.endpoint}`, { enabled: true, settings: {} });
      await api.call("PATCH", `${t}/flows/${ids.flow}`, { enabled: true, name: "Orders" });
      const answers = await Promise.all([
        api.call("PATCH", `${t}/endpoints/${ids.endpoint}`, { enabled: false }),
        api.call("PATCH", `${t}/endpoints/${ids.endpoint}`, { settings: { round } }),
        api.call("PATCH", `${t}/flows/${ids.flow}`, { enabled: false }),
        api.call("PATCH", `${t}/flows/${ids.flow}`, { name: `Orders ${round}` }),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
      const find = async (what: string, id: string) =>
        (await api.call("GET", `${t}/${what}`)).body.items.find((i: { id: string }) => i.id === id);
      expect(await find("endpoints", ids.endpoint)).toMatchObject({
        enabled: false,
        settings: { round },
      });
      expect(await find("flows", ids.flow)).toMatchObject({
        enabled: false,
        name: `Orders ${round}`,
      });
    }
  });

  it("is recorded once, when it changes something", async () => {
    const last = async () => (await api.call("GET", "/audit?limit=1")).body.items[0];
    const token = await made("/tokens", { name: "twice", role: "viewer" });
    const revoke = () => api.call("DELETE", `/tokens/${token}`);
    expect((await revoke()).status).toBe(204);
    const revoked = await last();
    expect(revoked).toMatchObject({ action: "token.revoke", targetId: token });
    expect((await revoke()).status).toBe(204);
    expect((await last()).id).toBe(revoked.id);

    const path = `${t}/alerts/${await failedMessage()}/acknowledge`;
    expect((await api.call("POST", path, { note: "on it" })).status).toBe(201);
    const acknowledged = await last();
    expect(acknowledged).toMatchObject({
      action: "alert.acknowledge",
      details: { note: "on it" },
    });
    expect((await api.call("POST", path, { note: "me too" })).status).toBe(200);
    expect((await last()).id).toBe(acknowledged.id);
  });

  it("is done again, whole, when its entry meets another change", async () => {
    // The first entry meets a deadlock; the api makes the change again rather than cut the entry.
    await api.owner.query(`
      CREATE SEQUENCE public.entries;
      CREATE FUNCTION public.deadlock_once() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          IF nextval('public.entries') = 1 THEN
            RAISE EXCEPTION 'deadlock detected' USING ERRCODE = 'deadlock_detected';
          END IF;
          RETURN NEW;
        END $$;
      CREATE TRIGGER deadlock_once BEFORE INSERT ON api.audit_log
        FOR EACH ROW EXECUTE FUNCTION public.deadlock_once()`);
    try {
      const partner = await made(`${t}/partners`, { name: "Made twice" });
      const { items } = (await api.call("GET", "/audit?limit=1")).body;
      expect(items[0]).toMatchObject({ targetId: partner, details: { name: "Made twice" } });
      const { rows } = await api.owner.query("SELECT last_value::int AS n FROM public.entries");
      expect(rows[0].n).toBe(2);
    } finally {
      await api.owner.query(
        "DROP TRIGGER deadlock_once ON api.audit_log; DROP FUNCTION public.deadlock_once; DROP SEQUENCE public.entries",
      );
    }
  });

  it("of alert settings that cannot be read can be saved over, by who read that they are there", async () => {
    await api.owner.query('UPDATE api.alert_settings SET settings = \'{"by": "hand"}\'');
    const { channels, savedAt } = (await api.call("GET", `${t}/alert-settings`)).body;
    expect(channels).toEqual([]);
    expect(savedAt).toEqual(expect.any(String));
    const save = (expectedSavedAt: string | null) =>
      api.call("PUT", `${t}/alert-settings`, { ...alerts("first@example.com"), expectedSavedAt });
    expect((await save(null)).status).toBe(409);
    expect((await save(savedAt)).status).toBe(200);
  });

  it("is refused when it was made from what is no longer there, and says so by a code", async () => {
    const changed = (answer: Answer) => {
      expect(answer.status, JSON.stringify(answer.body)).toBe(409);
      expect(answer.body.code).toBe("CHANGED_SINCE_READ");
    };
    const partner = async () =>
      (await api.call("GET", `${t}/partners`)).body.items.find(
        ({ id }: { id: string }) => id === ids.partner,
      );
    const read = await partner();
    const path = `${t}/partners/${read.id}`;
    const mine = { identifiers: [], expectedUpdatedAt: read.updatedAt };
    // A colleague adds an identifier while the form is open: the form does not take it away.
    const identifiers = [{ scheme: "gln", qualifier: "14", value: "9520000000011" }];
    const theirs = await api.call("PATCH", path, { ...mine, identifiers });
    expect(theirs.status).toBe(200);
    changed(await api.call("PATCH", path, mine));
    expect((await partner()).identifiers).toEqual(identifiers);
    // Without what was read, the change is made to whatever is there, as before.
    expect((await api.call("PATCH", path, { name: "Sample Retail" })).status).toBe(200);

    const settings = (to: string, expectedSavedAt: string | null) =>
      api.call("PUT", `${t}/alert-settings`, { ...alerts(to), expectedSavedAt });
    const { savedAt } = (await api.call("GET", `${t}/alert-settings`)).body;
    expect((await settings("second@example.com", savedAt)).status).toBe(200);
    changed(await settings("third@example.com", savedAt));
    changed(await settings("third@example.com", null));
    const kept = (await api.call("GET", `${t}/alert-settings`)).body;
    expect(kept.channels[0].to).toEqual(["second@example.com"]);
    // None saved yet: the first of two who both read that none was.
    const first = (to: string) =>
      api.call("PUT", "/environments/production/alert-settings", {
        ...alerts(to),
        expectedSavedAt: null,
      });
    const both = await Promise.all([first("a@example.com"), first("b@example.com")]);
    expect(both.map((answer) => answer.status).sort()).toEqual([200, 409]);
  });
});
