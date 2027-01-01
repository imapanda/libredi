import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  const ids = { partner: "", endpoint: "", mapping: "", flow: "", token: "", specification: "" };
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
            "endpoints",
            "endpoint_secrets",
            "mappings",
            "mapping_versions",
            "flows",
            "flow_mappings",
            "tokens",
            "alert_settings",
            "alert_tests",
            "specifications",
          ].map(
            async (table) =>
              (await api.owner.query(`SELECT to_jsonb(x) AS row FROM api.${table} x ORDER BY 1`))
                .rows,
          ),
        ),
      );
    const digest = await reviewed();
    const before = await state();
    await api.owner.query("REVOKE INSERT ON api.audit_log FROM libredi_api");
    try {
      const changes: [string, string, object?][] = [
        ["POST", `${t}/partners`, { name: "Unrecorded" }],
        ["PATCH", `${t}/partners/${ids.partner}`, { active: false }],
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
        ["POST", "/tokens", { name: "unrecorded", role: "viewer" }],
        ["POST", `/tokens/${ids.token}/rotation`, {}],
        ["DELETE", `/tokens/${ids.token}`],
        ["POST", `${t}/specifications`, { name: "unrecorded", kind: "sample", content: "UNB" }],
        ["DELETE", `${t}/specifications/${ids.specification}`],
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

  it("is refused when it was made from what is no longer there, and says so by a code", async () => {
    const changed = (answer: Answer) => {
      expect(answer.status, JSON.stringify(answer.body)).toBe(409);
      expect(answer.body.code).toBe("CHANGED_SINCE_READ");
    };
    const read = (await api.call("GET", `${t}/partners`)).body.items[0];
    const path = `${t}/partners/${read.id}`;
    const mine = { identifiers: [], expectedUpdatedAt: read.updatedAt };
    // A colleague adds an identifier while the form is open: the form does not take it away.
    const identifiers = [{ scheme: "gln", qualifier: "14", value: "9520000000011" }];
    const theirs = await api.call("PATCH", path, { ...mine, identifiers });
    expect(theirs.status).toBe(200);
    changed(await api.call("PATCH", path, mine));
    expect((await api.call("GET", `${t}/partners`)).body.items[0].identifiers).toEqual(identifiers);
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
