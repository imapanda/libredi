import { createHash } from "node:crypto";
import { openapi } from "@libredi/contracts/openapi";
import { TEST_DATABASE_URL } from "@libredi/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testCertificate } from "../configuration/test-certificate.ts";
import { Problem } from "../schemas.ts";
import { type Answer, startTestApi, type TestApi } from "./testing.ts";

/*
 * No request makes the api answer 500, whatever a client puts in it (#580): every operation of the
 * contract is called with a request it takes, then with that request spoiled in one place at a
 * time, each parameter and each value of the body in turn, by values that are wrong in different
 * ways. What is refused is a problem document; what is taken must still be read afterwards. An
 * operation added to the contract without a request here fails the test. Skipped without
 * LIBREDI_TEST_DATABASE_URL.
 */

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

interface Parameter {
  readonly name: string;
  readonly in: "path" | "query" | "header";
}
interface Operation {
  readonly operationId: string;
  readonly parameters?: readonly Parameter[];
  readonly requestBody?: { readonly content: Readonly<Record<string, unknown>> };
}

const OPERATIONS = Object.entries(
  (openapi as unknown as { paths: Record<string, Partial<Record<string, Operation>>> }).paths,
).flatMap(([path, item]) =>
  METHODS.flatMap((method) => {
    const operation = item[method];
    return operation === undefined ? [] : [{ method: method.toUpperCase(), path, operation }];
  }),
);

/** A request an operation takes: its parameters by name, its JSON body or its file. */
interface Sample {
  readonly parameters?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly file?: Uint8Array;
}

const UUID = "01936d3e-0000-7000-8000-000000000001";
const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");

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
  // A valid canonical order (contracts/canonical/v1), fictitious: the promotion passes its gate.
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

/** Operations that the test cannot have succeed, and how each answers a request that is right. */
const CANNOT_SUCCEED: Readonly<Record<string, number>> = {
  // No connectors run here.
  testEndpoint: 503,
  // No worker ran: the message has no document, and its own file is not one of them.
  getMessageFile: 404,
};

const deep = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`;

/** Values that are wrong somewhere, as JSON text: some no `JSON.stringify` writes. */
const BAD_JSON: readonly string[] = [
  "null",
  "true",
  "0",
  "-1",
  "1.5",
  "2147483648",
  "9007199254740993",
  "1e400",
  '""',
  '" "',
  '"\\u0000"',
  '"a\\ud800b"',
  '"\\udc00"',
  '"99999999999999999999"',
  '"9999999999999999999"',
  '"007"',
  '"-1"',
  '"1e3"',
  '"\' OR 1=1; --"',
  '"%"',
  '"\\\\"',
  '"../../etc/passwd"',
  '"\\ud83d\\ude80\\u202e"',
  '"2026-02-31T00:00:00Z"',
  '"9999-12-31T23:59:59.999-23:59"',
  '"0000-01-01T00:00:00Z"',
  '"https://[::1"',
  JSON.stringify("x".repeat(100_000)),
  "[]",
  "[null]",
  "{}",
  '{"":{"":null}}',
  '{"\\u0000":1}',
  '{"toString":1,"length":-1}',
  deep(5_000),
  `[${"0,".repeat(20_000)}0]`,
];

/** The same for a parameter: text, percent-encoded or not at all. */
const BAD_TEXT: readonly string[] = [
  "",
  "%20",
  "%00",
  "a%00b",
  "%ED%A0%80",
  "%FF%FE",
  "%zz",
  "%",
  "0",
  "-1",
  "1.5",
  "007",
  "2147483648",
  "9999999999999999999",
  "99999999999999999999",
  "NaN",
  "null",
  "undefined",
  "__proto__",
  "constructor",
  "%27%20OR%201%3D1%3B%20--",
  "%25%5F%5C",
  "..%2F..%2Fetc%2Fpasswd",
  "%F0%9F%9A%80",
  "x".repeat(3_000),
  UUID,
  UUID.toUpperCase(),
  "00000000-0000-0000-0000-000000000000",
  "f".repeat(64),
  "2026-02-31",
  "0000-01-01",
  "9999-12-31",
  "0000-01-01T00:00:00Z",
  "9999-12-31T23:59:59.999-23:59",
  "production",
  "nowhere",
];
const BAD_HEADERS = ["", " ", "a b", "é", "x".repeat(256), "x".repeat(4_000), "{}", "0"];

/** Every place of a JSON value, the whole of it first: a path of keys. */
function places(value: unknown, path: readonly (string | number)[] = []): (string | number)[][] {
  const inner =
    value === null || typeof value !== "object"
      ? []
      : Object.entries(value).flatMap(([key, item]) =>
          places(item, [...path, Array.isArray(value) ? Number(key) : key]),
        );
  return [[...path], ...inner];
}

const HOLE = "@@hole@@";
/** The JSON text of a value with `text` in one place, or without that place. */
function spoiled(value: unknown, path: readonly (string | number)[], text?: string): string {
  if (path.length === 0) return text ?? "";
  const copy = structuredClone(value) as Record<string | number, unknown>;
  const parent = path
    .slice(0, -1)
    .reduce((at, key) => at[key] as Record<string | number, unknown>, copy);
  const last = path.at(-1) as string | number;
  if (text === undefined) delete parent[last];
  else parent[last] = HOLE;
  return JSON.stringify(copy).replace(JSON.stringify(HOLE), () => text ?? "");
}

describe.skipIf(TEST_DATABASE_URL === "")("a malformed request, on PostgreSQL", () => {
  let api: TestApi;
  let samples: Record<string, () => Sample | Promise<Sample>>;
  let made = 0;
  let sent = 0;
  /** Administrators, each used in turn: no limit per token hides what follows it. */
  const callers: string[] = [];
  const unique = (name: string) => `${name} ${made++}`;

  beforeAll(async () => {
    api = await startTestApi({ LIBREDI_API_DATABASE_CONNECTIONS: "10" });
    const create = async (path: string, body: unknown): Promise<string> => {
      const answer = await api.call("POST", path, body);
      expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(201);
      return answer.body.id ?? answer.body.token?.id;
    };
    const t = "/environments/test";
    for (let i = 0; i < 50; i++) {
      const caller = await api.call("POST", "/tokens", {
        name: `caller ${i}`,
        role: "admin",
        environments: ["test", "production"],
      });
      callers.push(caller.body.secret);
    }
    const partner = await create(`${t}/partners`, { name: "Sample Retail" });
    const endpoint = await create(`${t}/endpoints`, {
      name: "drop",
      kind: "sftp-remote",
      partnerId: partner,
      settings: { host: "sftp.example.com", password: { stored: "password" } },
    });
    const mapping = await create("/mappings", { name: "orders" });
    await api.call("POST", `/mappings/${mapping}/versions`, { document: MAPPING });
    // Production has what the promotion of the flow finds there by name.
    await create("/environments/production/endpoints", { name: "drop", kind: "sftp-remote" });
    const flow = await create(`${t}/flows`, {
      partnerId: partner,
      name: "Orders",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D96A",
      sourceEndpointId: endpoint,
      mappings: [{ mappingId: mapping, version: 1 }],
    });
    // What the updates change is apart from what the promotion and the replays need.
    const changed = {
      partner: await create(`${t}/partners`, { name: "Changed" }),
      endpoint: await create(`${t}/endpoints`, { name: "changed", kind: "sftp-remote" }),
      flow: await create(`${t}/flows`, {
        partnerId: partner,
        name: "Changed",
        direction: "outbound",
        messageType: "INVOIC",
        messageVersion: "D96A",
        mappings: [],
      }),
    };
    /** Where a page starts: after this id and name, which are of no row (configuration/pages.ts). */
    const aPage = Buffer.from(JSON.stringify(["1", "A"])).toString("base64url");
    /** A token of its own for each request that ends one. */
    const aToken = () => create("/tokens", { name: "victim", role: "viewer" });
    const content = bytes("UNA:+.? 'UNB+UNOC:3+A+B+261211:2300+1'");
    const message = (
      await api.call("POST", `/messages?environment=test&partnerId=${partner}`, content)
    ).body.id as string;
    // It failed in the worker: it can be replayed, and it is an incident to acknowledge.
    await api.owner.query(
      "SELECT api.record_transition($1, 'received', 'failed', 'worker', NULL, NULL, NULL, $2)",
      [message, { code: "INVALID", message: "The file is not valid." }],
    );
    const [failed] = (await api.call("GET", `${t}/alerts`)).body.items;
    // An acknowledgement (CONTRL) it sent: each request to send it again finds it given up.
    const contrl = sha256(bytes("UNB+UNOC:3+B+A+261211:2301+13'"));
    await api.owner.query(
      `WITH object AS (
        INSERT INTO api.archive_objects (sha256, size) VALUES (decode($2, 'hex'), 30)
        RETURNING sha256
      ), file AS (
        INSERT INTO api.message_files (message_id, role, sha256, file_name)
        SELECT $1::uuid, 'acknowledgement-sent', sha256, '13.contrl.edi' FROM object
        RETURNING message_id, role, sha256
      )
      INSERT INTO api.acknowledgements
        (message_id, role, sha256, position, interchange_reference, outcome, control_reference)
      SELECT message_id, role, sha256, 1, '1', 'accepted', '13' FROM file`,
      [message, contrl],
    );
    const givenUp = async () => {
      await api.owner.query(
        "UPDATE api.acknowledgements SET failed_at = now(), error = $2 WHERE message_id = $1",
        [message, { code: "REFUSED", message: "The server refused the file." }],
      );
      await api.owner.query("SELECT pgmq.send('connectors_deliver_dlq', $1::jsonb)", [
        {
          message: {
            type: "transport.deliver",
            messageId: message,
            payload: { archiveSha256: contrl },
          },
        },
      ]);
    };
    const aSpecification = () =>
      create(`${t}/specifications`, {
        name: unique("guide"),
        kind: "specification",
        content: "ORDERS D.96A",
      });
    const specification = await aSpecification();
    const aSecret = () =>
      api.call("PUT", `${t}/endpoints/${endpoint}/secrets/password`, { value: "Fict1tious" });

    // Two certificates for all the AS2 identifiers: a key takes a while to make.
    const [first, second] = [testCertificate({ serial: 1 }), testCertificate({ serial: 2 })];
    const aCertificate = (as2Id: string, certificate = first) =>
      create(`${t}/as2-certificates`, { as2Id, certificate: certificate.certificate });
    const as2Id = () => unique("PARTNER").replace(" ", "-");
    const certificate = await aCertificate(as2Id());

    const environment = "test";
    const alerts = {
      failed: true,
      stuckAfterMinutes: 60,
      acknowledgementWithinMinutes: null,
      consoleUrl: "https://libredi.example.com",
      channels: [
        { type: "email", to: ["edi-team@example.com"], endpoint: "alerts-mail" },
        { type: "webhook", url: "https://hooks.example.com/edi", endpoint: "alerts-hook" },
      ],
    };
    samples = {
      getHealth: () => ({}),
      getReadiness: () => ({}),
      getOpenApi: () => ({}),
      getCurrentToken: () => ({}),
      listTokens: () => ({}),
      createToken: () => ({
        body: { name: "erp", role: "viewer", expiresInDays: 30, environments: ["test"] },
      }),
      revokeToken: async () => ({ parameters: { id: await aToken() } }),
      rotateToken: async () => ({
        parameters: { id: await aToken() },
        body: { graceHours: 1, expiresInDays: 30 },
      }),
      listEnvironments: () => ({}),
      listPartners: () => ({
        parameters: { environment, name: "Sample Retail", limit: "10", cursor: aPage },
      }),
      getPartner: () => ({ parameters: { environment, id: partner } }),
      createPartner: () => ({
        parameters: { environment },
        body: {
          name: unique("partner"),
          identifiers: [{ scheme: "other", qualifier: "14", value: unique("ID") }],
        },
      }),
      updatePartner: () => ({
        parameters: { environment, id: changed.partner },
        body: {
          name: "Changed",
          active: true,
          identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
        },
      }),
      getPartnerNumbering: () => ({ parameters: { environment, id: changed.partner } }),
      setPartnerNumbering: () => ({
        parameters: { environment, id: changed.partner },
        body: { prefix: "IC", width: 6, next: 901 },
      }),
      listEndpoints: () => ({
        parameters: { environment, name: "drop", partnerId: partner, limit: "10", cursor: aPage },
      }),
      getEndpoint: () => ({ parameters: { environment, id: endpoint } }),
      createEndpoint: () => ({
        parameters: { environment },
        body: {
          partnerId: partner,
          name: unique("endpoint"),
          kind: "sftp-remote",
          settings: { host: "sftp.example.com", folders: [{ in: "/in" }] },
          enabled: true,
        },
      }),
      updateEndpoint: () => ({
        parameters: { environment, id: changed.endpoint },
        body: {
          name: "changed",
          settings: { host: "sftp.example.com", folders: [{ in: "/in" }] },
          enabled: true,
        },
      }),
      listEndpointSecrets: () => ({ parameters: { environment, id: endpoint } }),
      setEndpointSecret: () => ({
        parameters: { environment, id: endpoint, field: "password" },
        body: { value: "Fict1tious-p4ssword" },
      }),
      deleteEndpointSecret: async () => {
        await aSecret();
        return { parameters: { environment, id: endpoint, field: "password" } };
      },
      testEndpoint: () => ({ parameters: { environment, id: endpoint, write: "false" } }),
      listAs2Certificates: () => ({ parameters: { environment } }),
      getAs2Certificate: () => ({ parameters: { environment, id: certificate } }),
      addAs2Certificate: () => ({
        parameters: { environment },
        body: {
          as2Id: as2Id(),
          certificate: first.certificate,
          privateKey: first.privateKey,
          passphrase: "Fict1tious",
        },
      }),
      promoteAs2Certificate: async () => {
        const partner = as2Id();
        await aCertificate(partner);
        return { parameters: { environment, id: await aCertificate(partner, second) } };
      },
      deleteAs2Certificate: async () => ({
        parameters: { environment, id: await aCertificate(as2Id()) },
      }),
      getSampleLibrary: () => ({ parameters: { environment } }),
      validateSample: () => ({
        parameters: { environment, "Idempotency-Key": unique("sample").replace(" ", "-") },
        body: { content: Buffer.from(content).toString("base64"), overrides: [] },
      }),
      listSpecifications: () => ({ parameters: { environment, partnerId: partner } }),
      ingestSpecification: () => ({
        parameters: { environment },
        body: {
          name: unique("guide"),
          kind: "sample",
          partnerId: partner,
          content: "UNB",
          encoding: "text",
        },
      }),
      getSpecification: () => ({ parameters: { environment, id: specification } }),
      deleteSpecification: async () => ({
        parameters: { environment, id: await aSpecification() },
      }),
      runMappingVersion: () => ({
        parameters: {
          environment,
          id: mapping,
          version: "1",
          "Idempotency-Key": unique("run").replace(" ", "-"),
        },
        body: { input: { documentNumber: "PO-1", lines: [{ quantity: 1 }] } },
      }),
      listMappings: () => ({ parameters: { name: "orders", limit: "10", cursor: aPage } }),
      getMapping: () => ({ parameters: { id: mapping } }),
      createMapping: () => ({ body: { name: unique("mapping") } }),
      listMappingVersions: () => ({ parameters: { id: mapping, limit: "10", cursor: "5" } }),
      createMappingVersion: () => ({ parameters: { id: mapping }, body: { document: MAPPING } }),
      getMappingVersion: () => ({ parameters: { id: mapping, version: "1" } }),
      listFlows: () => ({
        parameters: {
          environment,
          name: "Orders",
          partnerId: partner,
          endpointId: endpoint,
          limit: "10",
          cursor: aPage,
        },
      }),
      getFlow: () => ({ parameters: { environment, id: flow } }),
      createFlow: async () => ({
        parameters: { environment },
        body: {
          partnerId: partner,
          name: unique("flow"),
          direction: "outbound",
          syntax: "edifact",
          messageType: "DESADV",
          messageVersion: unique("V"),
          associationCode: "EAN008",
          // An outbound flow has its source endpoint alone.
          sourceEndpointId: await create(`${t}/endpoints`, {
            name: unique("erp"),
            kind: "local-folder",
          }),
          destinationEndpointId: endpoint,
          validation: "strict",
          acknowledgement: "none",
          settings: {
            format: { format: "csv" },
            parties: { test: [{ function: "BY", identifiers: ["9520000000011"] }] },
          },
          enabled: true,
          mappings: [{ mappingId: mapping, version: 1 }],
        },
      }),
      updateFlow: () => ({
        parameters: { environment, id: changed.flow },
        body: {
          name: "Changed",
          sourceEndpointId: endpoint,
          destinationEndpointId: null,
          validation: "strict",
          acknowledgement: "contrl",
          settings: { acknowledgements: { endpoint: "drop" } },
          enabled: true,
          mappings: [{ mappingId: mapping, version: 1 }],
        },
      }),
      checkFlowPromotion: () => ({ parameters: { environment, id: flow } }),
      promoteFlow: async () => ({
        parameters: { environment, id: flow },
        body: {
          reviewed: (await api.call("POST", `${t}/flows/${flow}/promotion/check`)).body.digest,
        },
      }),
      replayMessage: () => ({
        parameters: {
          environment,
          id: message,
          "Idempotency-Key": unique("replay").replace(" ", "-"),
        },
        body: {
          mappings: [{ mappingId: mapping, version: 1 }],
          reason: "tried again",
          deliverAgain: true,
        },
      }),
      resendAcknowledgement: async () => {
        await givenUp();
        return { parameters: { environment, id: message, sha256: contrl } };
      },
      replayMessages: () => ({
        parameters: { environment, "Idempotency-Key": unique("bulk").replace(" ", "-") },
        body: {
          messageIds: [message],
          mappings: [{ mappingId: mapping, version: 1 }],
          reason: "tried again",
          deliverAgain: [message],
        },
      }),
      listMessages: () => ({
        parameters: {
          environment,
          state: "received",
          partnerId: partner,
          receivedFrom: "2026-12-01T00:00:00Z",
          receivedTo: "2026-12-31T00:00:00%2B01:00",
          q: "order",
          limit: "10",
          cursor: UUID,
        },
      }),
      receiveMessage: () => ({
        parameters: {
          environment,
          partnerId: partner,
          fileName: "order.edi",
          "Idempotency-Key": unique("file").replace(" ", "-"),
        },
        file: bytes(unique("UNB")),
      }),
      receiveArchivedMessage: () => ({
        body: {
          environment,
          archiveSha256: sha256(content),
          size: content.byteLength,
          receivedAt: "2026-12-12T10:00:00+01:00",
          idempotencyKey: unique("archived").replace(" ", "-"),
          endpointId: endpoint,
          partnerId: partner,
          remoteName: "order.edi",
        },
      }),
      getMessage: () => ({ parameters: { id: message } }),
      getMessageContent: () => ({ parameters: { id: message } }),
      getMessageCounts: () => ({ parameters: { environment, days: "7" } }),
      getMessageHistory: () => ({ parameters: { id: message } }),
      getMessageFile: () => ({ parameters: { id: message, sha256: sha256(content) } }),
      listAuditEntries: () => ({
        parameters: {
          action: "partner.create",
          tokenId: "0123456789abcdef",
          environment,
          via: "api",
          limit: "10",
          cursor: "1",
        },
      }),
      getAlertSettings: () => ({ parameters: { environment } }),
      saveAlertSettings: () => ({ parameters: { environment }, body: alerts }),
      sendTestAlert: async () => {
        await api.call("PUT", `${t}/alert-settings`, alerts);
        await api.owner.query("DELETE FROM api.alert_tests");
        return { parameters: { environment } };
      },
      listAlertIncidents: () => ({ parameters: { environment, limit: "10" } }),
      acknowledgeAlertIncident: () => ({
        parameters: { environment, incident: failed.incident },
        body: { note: "seen" },
      }),
      getUsage: () => ({ parameters: { from: "2026-12-01", to: "2026-12-31" } }),
    };
  }, 60_000);
  afterAll(() => api?.close());

  /** Sends a request with its parameters where the contract has them. */
  const send = (
    { method, path, operation }: (typeof OPERATIONS)[number],
    parameters: Readonly<Record<string, string>>,
    body: unknown,
  ): Promise<Answer> => {
    const declared = operation.parameters ?? [];
    const url = declared
      .filter((parameter) => parameter.in === "path")
      .reduce((to, { name }) => to.replace(`{${name}}`, () => parameters[name] ?? ""), path);
    const query = declared
      .filter((parameter) => parameter.in === "query" && parameters[parameter.name] !== undefined)
      .map(({ name }) => `${name}=${parameters[name]}`);
    const headers = Object.fromEntries(
      declared
        .filter(
          (parameter) => parameter.in === "header" && parameters[parameter.name] !== undefined,
        )
        .map(({ name }) => [name, parameters[name] as string]),
    );
    return api.call(method, query.length === 0 ? url : `${url}?${query.join("&")}`, body, {
      authorization: `Bearer ${callers[sent++ % callers.length]}`,
      ...headers,
    });
  };

  /** What is wrong with an answer to a request a client sent, or undefined. */
  const fault = (id: string, answer: Answer): string | undefined => {
    if (answer.status < 400) return undefined;
    const said = `${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`;
    // Nothing is busy or down here, but what the test does not run: no other 5xx, and no limit that
    // would answer before the request is looked at.
    if (answer.status >= 500 && answer.status !== CANNOT_SUCCEED[id]) return said;
    if (answer.status === 429) return said;
    if (/^The server could not process/.test(answer.body.detail ?? "")) return said;
    if (answer.headers.get("content-type") !== "application/problem+json; charset=utf-8") {
      return `${said}: not a problem document`;
    }
    const problem = Problem.safeParse(answer.body);
    return problem.success && problem.data.status === answer.status && problem.data.requestId
      ? undefined
      : `${said}: not a problem of the contract`;
  };

  it("has a request for every operation of the contract", async () => {
    expect(Object.keys(samples).sort()).toEqual(
      OPERATIONS.map(({ operation }) => operation.operationId).sort(),
    );
    for (const { operation } of OPERATIONS) {
      const sample = await samples[operation.operationId]?.();
      expect(Object.keys(sample?.parameters ?? {}).sort(), operation.operationId).toEqual(
        (operation.parameters ?? []).map((parameter) => parameter.name).sort(),
      );
      const types = Object.keys(operation.requestBody?.content ?? {});
      expect(sample?.body !== undefined, operation.operationId).toBe(
        types.includes("application/json"),
      );
    }
  });

  it.each(OPERATIONS.map((operation) => [operation.operation.operationId, operation] as const))(
    "%s answers it with a problem, never a 500",
    async (id, operation) => {
      const sample = samples[id] as () => Sample | Promise<Sample>;
      const faults: string[] = [];
      const tried = async (what: string, request: () => Promise<Answer>) => {
        api.logged.length = 0;
        const wrong = fault(id, await request());
        if (wrong !== undefined) faults.push(`${what}: ${wrong}`);
        else if (api.logged.length > 0) faults.push(`${what}: logged ${api.logged[0]}`);
      };
      const whole = await sample();
      // Taken as it is: what follows spoils one place at a time of a request that reaches its end.
      const right = await send(operation, whole.parameters ?? {}, whole.body ?? whole.file);
      const expected = CANNOT_SUCCEED[id];
      expect(
        expected === undefined ? right.status < 300 : right.status === expected,
        `as it is: ${right.status} ${JSON.stringify(right.body).slice(0, 500)}`,
      ).toBe(true);

      for (const { name, in: where } of operation.operation.parameters ?? []) {
        for (const bad of where === "header" ? BAD_HEADERS : BAD_TEXT) {
          const { parameters, body, file } = await sample();
          await tried(`${where} ${name}=${bad.slice(0, 60)}`, () =>
            send(operation, { ...parameters, [name]: bad }, body ?? file),
          );
        }
        if (where === "path") continue;
        const { parameters, body, file } = await sample();
        const { [name]: _left, ...others } = parameters ?? {};
        await tried(`without ${name}`, () => send(operation, others, body ?? file));
      }
      if (whole.body !== undefined) {
        for (const path of places(whole.body)) {
          for (const bad of BAD_JSON) {
            const { parameters, body } = await sample();
            await tried(`body /${path.join("/")} = ${bad.slice(0, 60)}`, () =>
              send(operation, parameters ?? {}, spoiled(body, path, bad)),
            );
          }
          const { parameters, body } = await sample();
          await tried(`body without /${path.join("/")}`, () =>
            send(operation, parameters ?? {}, spoiled(body, path)),
          );
        }
        for (const text of [
          "{",
          '{"a":1}garbage',
          "\u0000",
          '{"__proto__":{"a":1}}',
          "{}".repeat(9),
        ]) {
          await tried(`body ${JSON.stringify(text)}`, async () =>
            send(operation, (await sample()).parameters ?? {}, text),
          );
        }
      }
      expect(faults).toEqual([]);
    },
    120_000,
  );

  it("leaves nothing that the api cannot read back", async () => {
    for (const path of [
      "/tokens",
      "/mappings",
      "/audit?limit=100",
      "/usage",
      ...["test", "production"].flatMap((environment) => [
        `/environments/${environment}/partners`,
        `/environments/${environment}/endpoints`,
        `/environments/${environment}/flows`,
        `/environments/${environment}/alert-settings`,
        `/environments/${environment}/alerts`,
        `/environments/${environment}/as2-certificates`,
        `/messages?environment=${environment}&limit=100`,
      ]),
      "/environments/test/specifications",
    ]) {
      const answer = await api.call("GET", path);
      expect(answer.status, `${path}: ${JSON.stringify(answer.body).slice(0, 300)}`).toBe(200);
    }
  });
});
