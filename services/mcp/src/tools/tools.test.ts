import { testCertificate } from "@libredi/api/testing";
import { createApiClient } from "@libredi/api-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promote } from "../onboarding.ts";
import {
  ALERTS,
  type Assistant,
  DRAFT,
  dataOf,
  FORMAT,
  startInstance,
  type TestInstance,
} from "../testing.ts";

/*
 * What an operator does, done by an assistant through the tools, against the real api: each tool
 * gives what it promises, the same call made twice does no more than one, and a refusal says why.
 */

let instance: TestInstance;
let admin: Assistant;
let operator: Assistant;
/** An admin of both environments, who may check a promotion. */
let both: Assistant;

beforeAll(async () => {
  instance = await startInstance();
  admin = await instance.connect(await instance.api.token("admin"));
  operator = await instance.connect(await instance.api.token("operator"));
  both = await instance.connect(await instance.api.token("admin", ["test", "production"]));
});
afterAll(async () => instance?.close());

const pick = ({ channels }: { channels: object[] }) => ({ channels });
const messageId = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const idIn = (text: string) =>
  /(?:Created \w+|Partner|Endpoint|Flow|Mapping) ([\w-]+)/i.exec(text)?.[1];

/** Calls a tool that must work, and gives its text. */
async function ok(assistant: Assistant, name: string, args: Record<string, unknown> = {}) {
  const answer = await assistant.call(name, args);
  expect(answer.isError, `${name}: ${answer.text}`).toBe(false);
  return answer.text;
}
/** Calls a tool that must refuse, and gives its text. */
async function refused(assistant: Assistant, name: string, args: Record<string, unknown> = {}) {
  const answer = await assistant.call(name, args);
  expect(answer.isError, `${name}: ${answer.text}`).toBe(true);
  return answer.text;
}

describe("the connection", () => {
  it("says what the token may do, and which environment is production", async () => {
    const text = await ok(operator, "get_connection");
    expect(text).toMatch(/^Role operator, environments: test\./);
    expect(dataOf(text)).toMatchObject({
      token: { role: "operator", environments: ["test"] },
      environments: [
        { key: "test", isProduction: false },
        { key: "production", isProduction: true },
      ],
    });
  });

  it("lists the tokens without a secret, a page at a time, to an admin", async () => {
    const text = await ok(both, "list_tokens", { limit: 2 });
    expect(text).toMatch(
      /^3 tokens, 1 to 2 given\. More follow: call again with start 2 \(1 left\)/,
    );
    expect(text).not.toMatch(/libredi_/);
    expect(await refused(operator, "list_tokens")).toMatch(/needs the admin role/);
  });
});

describe("partners and endpoints", () => {
  const gln = [{ scheme: "gln", qualifier: "14", value: "9520000000011" }];

  it("creates a partner once, however often it is asked, and refuses another of its name", async () => {
    const planned = await ok(admin, "create_partner", {
      name: "Sample Retail",
      identifiers: gln,
      dry_run: true,
    });
    expect(planned).toMatch(/would create a partner with 1 identifiers in test\./);
    const created = await ok(admin, "create_partner", { name: "Sample Retail", identifiers: gln });
    expect(created).toMatch(/^Created partner \S+ in test\./);
    const again = await ok(admin, "create_partner", { name: "Sample Retail", identifiers: gln });
    expect(again).toMatch(/^Partner (\S+) of test is already as asked: nothing was changed\./);
    expect(idIn(again)).toBe(idIn(created));
    const other = { name: "Sample Retail", identifiers: [] };
    expect(await refused(admin, "create_partner", other)).toMatch(
      /^Error CONFLICT[\s\S]*already named/,
    );
    expect(await refused(admin, "create_partner", { ...other, dry_run: true })).toMatch(
      /would be refused: partner \S+ already has this name/,
    );
  });

  it("changes what is given of a partner, and keeps the rest", async () => {
    const id = idIn(await ok(admin, "create_partner", { name: "Sample Foods" }));
    const planned = await ok(admin, "update_partner", { id, active: false, dry_run: true });
    expect(planned).toContain(`would change active of partner ${id} in test.`);
    expect(dataOf(planned)).toEqual({ active: { from: true, to: false } });
    const changed = await ok(admin, "update_partner", { id, active: false });
    expect(dataOf(changed)).toMatchObject({ id, name: "Sample Foods", active: false });
    // An inactive partner is not the one asked for.
    expect(await refused(admin, "create_partner", { name: "Sample Foods" })).toMatch(
      /^Error CONFLICT/,
    );
    expect(await refused(admin, "update_partner", { id })).toMatch(
      /^Error INVALID_ARGUMENTS: There is nothing to change\. Next: Give /,
    );
    expect(await refused(admin, "update_partner", { id: "none", name: "x" })).toMatch(
      /^Error NOT_FOUND/,
    );
  });

  it("reads and sets the numbers of the interchanges to a partner", async () => {
    const named = { environment: "test", text: "Sample Retail" };
    const [{ id }] = dataOf(await ok(admin, "list_partners", named)) as [{ id: string }];
    const before = await ok(admin, "get_partner_numbering", { environment: "test", id });
    expect(dataOf(before)).toMatchObject({ next: 1, nextReference: "1", state: "unset" });
    const form = { id, prefix: "IC", width: 6 };
    expect(await refused(admin, "set_partner_numbering", { ...form, dry_run: true })).toContain(
      "nobody set these numbers yet: give next",
    );
    expect(await refused(admin, "set_partner_numbering", form)).toContain("Give the next number");
    const planned = await ok(admin, "set_partner_numbering", { ...form, next: 47, dry_run: true });
    expect(planned).toContain(`would set prefix, width, next of the numbers of partner ${id}`);
    expect(await ok(admin, "set_partner_numbering", { ...form, next: 47 })).toContain(
      "has the reference IC000047.",
    );
  });

  it("finds partners by name or identifier", async () => {
    const found = await ok(admin, "list_partners", { environment: "test", text: "95200000000" });
    expect(dataOf(found)).toMatchObject([{ name: "Sample Retail" }]);
    const none = await ok(admin, "list_partners", { environment: "test", start: 40 });
    expect(none).toMatch(/^2 partners in test, none from 40\./);
  });

  it("names the secrets of an endpoint by what a person stored for it, and by nothing else", async () => {
    for (const reference of [
      { env: "OTHER_PASSWORD" },
      { file: "/run/secrets/other" },
      { ENV: "OTHER_PASSWORD" },
    ]) {
      const settings = { host: "sftp.example.com", auth: [{ password: reference }] };
      const wanted = { name: "by-reference", kind: "sftp-remote", settings };
      expect(await refused(admin, "create_endpoint", wanted)).toMatch(
        /^Error PERSON_ONLY: Nothing was changed[\s\S]*auth\.0\.password names a secret by (env|file)/i,
      );
      expect(await refused(admin, "create_endpoint", { ...wanted, dry_run: true })).toMatch(
        /which a person does in the console/,
      );
      const existing = { name: "stored", kind: "sftp-remote" };
      const id = idIn(await ok(admin, "create_endpoint", existing));
      expect(await refused(admin, "update_endpoint", { id, settings })).toMatch(/Nothing was/);
      // Its name changes, whatever its settings say.
      await ok(admin, "update_endpoint", { id, enabled: true });
    }
  });

  it("lists the certificates of AS2, to read and no more", async () => {
    const api = createApiClient({
      baseUrl: instance.api.base,
      token: await instance.api.token("admin"),
    });
    const day = 86_400_000;
    const { certificate } = testCertificate({
      name: "ACME TEST ONLY",
      from: new Date(Date.now() - day),
      to: new Date(Date.now() + 10.5 * day),
    });
    for (const as2Id of ["ACME", "OTHER"]) {
      await api.addAs2Certificate({
        params: { environment: "test" },
        body: { as2Id, certificate },
      });
    }
    const all = await ok(operator, "list_as2_certificates", { environment: "test" });
    expect(dataOf(all)).toHaveLength(2);
    const wanted = { environment: "test", as2Id: "ACME" };
    const listed = await ok(operator, "list_as2_certificates", wanted);
    expect(dataOf(listed)).toMatchObject([
      { as2Id: "ACME", ours: false, state: "current", daysLeft: 10 },
    ]);
    expect(listed).toContain("ACME TEST ONLY");
    expect(listed).not.toContain("BEGIN CERTIFICATE");
  });

  it("creates, reads, changes and tests an endpoint, never a secret", async () => {
    const wanted = {
      name: "retailer-sftp",
      kind: "sftp-remote",
      settings: { host: "sftp.example.com", password: { stored: "password" } },
    };
    const id = idIn(await ok(admin, "create_endpoint", wanted));
    expect(await ok(admin, "create_endpoint", wanted)).toContain("is already as asked");
    expect(
      await refused(admin, "create_endpoint", {
        ...wanted,
        name: "other",
        settings: { password: "hunter2" },
      }),
    ).toMatch(/holds a secret: name it by reference/);
    const listed = await ok(operator, "list_endpoints", { environment: "test", text: "RETAILER" });
    expect(listed).not.toContain("sftp.example.com");
    expect(dataOf(listed)).toMatchObject([{ id, name: "retailer-sftp", enabled: true }]);
    const read = await ok(operator, "get_endpoint", { environment: "test", id });
    expect(dataOf(read)).toMatchObject({ settings: wanted.settings, storedSecrets: [] });
    await ok(admin, "update_endpoint", { id, settings: { host: "sftp2.example.com" } });
    expect(dataOf(await ok(operator, "get_endpoint", { environment: "test", id }))).toMatchObject({
      settings: { host: "sftp2.example.com" },
    });

    // An address is read without its path, its credential, and kept when it is given back so.
    const secret = "https://hooks.example.com/services/T000/very-secret";
    const hook = idIn(
      await ok(admin, "create_endpoint", {
        name: "erp-hook",
        kind: "http-webhook",
        settings: { url: secret },
      }),
    );
    const shown = await ok(admin, "get_endpoint", { environment: "test", id: hook });
    const { settings } = dataOf(shown) as { settings: { url: string } };
    expect(settings.url).toBe("https://hooks.example.com/…");
    const more = { id: hook, settings: { ...settings, timeoutSeconds: 20 } };
    const answers = [
      shown,
      await ok(admin, "update_endpoint", { ...more, dry_run: true }),
      await ok(admin, "update_endpoint", more),
    ];
    expect(answers.join()).not.toContain("very-secret");
    const saved = await instance.api.configuration.listEndpoints("test");
    expect(saved.find((endpoint) => endpoint.id === hook)?.settings).toEqual({
      url: secret,
      timeoutSeconds: 20,
    });
    // Nor does it go where it was not: a header of an address the assistant chose.
    const unknown = {
      settings: { url: "https://other.example.com/in", header: "https://hooks.example.com/…" },
    };
    for (const dry_run of [true, false]) {
      expect(await refused(admin, "update_endpoint", { id: hook, ...unknown, dry_run })).toMatch(
        /masked/,
      );
      const other = { name: "other-hook", kind: "http-webhook", ...unknown, dry_run };
      expect(await refused(admin, "create_endpoint", other)).toMatch(/masked/);
    }
    const tested = await ok(operator, "test_endpoint", { id, write: true });
    expect(tested).toMatch(/^Every step passed, in 12 ms\./);
    expect(dataOf(tested)).toContainEqual(expect.objectContaining({ step: "write" }));
  });

  it("tests an account of the SFTP gateway, and no AS2 station", async () => {
    const partnerId = idIn(await ok(admin, "create_partner", { name: "Sample Station" }));
    const made = async (kind: string, settings = {}) =>
      idIn(
        await ok(admin, "create_endpoint", { name: `partner-${kind}`, kind, partnerId, settings }),
      );
    const gateway = await made("sftp-folder");
    const station = await made("as2", {
      url: "https://as2.example.com/",
      as2From: "LIBREDI",
      as2To: "SAMPLE-STATION",
    });
    expect(await ok(operator, "test_endpoint", { id: gateway, dry_run: true })).toContain(
      `connect to endpoint ${gateway}`,
    );
    expect(await refused(operator, "test_endpoint", { id: station, dry_run: true })).toContain(
      "an endpoint of kind as2 cannot be tested",
    );
  });
});

describe("mappings and flows", () => {
  let mappingId: string;
  const DATE = "requestedDeliveryDate";
  /** The draft, its author saying something else of the requested delivery date. */
  const withDate = (confidence?: string) => {
    const { confidence: _, ...field } = DRAFT.fields[DATE] as Record<string, unknown>;
    return {
      ...DRAFT,
      fields: {
        ...DRAFT.fields,
        [DATE]: { ...field, ...(confidence === undefined ? {} : { confidence }) },
      },
    };
  };
  /** Another order number: a field that is not the one of version 1. */
  const unsaid = {
    ...DRAFT,
    fields: { ...DRAFT.fields, documentNumber: { expression: "BGM.e2 & ''" } },
  };

  it("drafts versions with a confidence and a reference per field, and leaves low ones to a person", async () => {
    mappingId = idIn(await ok(admin, "create_mapping", { name: "Sample orders" })) as string;
    expect(await ok(admin, "create_mapping", { name: "Sample orders" })).toMatch(
      new RegExp(`^Mapping ${mappingId} already has this name \\(latest version: none\\)`),
    );
    const first = await ok(admin, "create_mapping_version", { mappingId, document: DRAFT });
    expect(first).toMatch(/^Kept as version 1 of mapping \S+, a draft\./);
    expect(await ok(admin, "create_mapping_version", { mappingId, document: DRAFT })).toMatch(
      /^Version 1 \(draft\) .* has this document: nothing was changed\./,
    );

    for (const dry_run of [true, false]) {
      const draft = { mappingId, document: unsaid, dry_run };
      expect(await refused(admin, "create_mapping_version", draft)).toContain(
        "documentNumber: no confidence",
      );
    }
    await ok(admin, "create_mapping_version", { mappingId, document: withDate("low") });
    expect(
      await refused(admin, "create_mapping_version", { mappingId, document: withDate() }),
    ).toContain("only a person raises or removes it");
    expect(
      await refused(admin, "create_mapping_version", { mappingId, document: withDate("medium") }),
    ).toMatch(
      /requestedDeliveryDate: its confidence is low in an earlier version, and only a person raises/,
    );

    const versions = await ok(operator, "list_mapping_versions", { mappingId });
    expect(versions).toMatch(/^2 versions, newest first\./);
    expect(dataOf(versions)).toMatchObject([
      { version: 2, status: "draft", promotedAt: null },
      { version: 1, status: "draft", promotedAt: null },
    ]);
    expect(versions).not.toContain("expression");
    const newest = await ok(operator, "list_mapping_versions", { mappingId, limit: 1 });
    expect(newest).toMatch(/^1 versions, newest first\. More follow: call again with cursor 2\./);
    const before = { mappingId, limit: 1, cursor: "2" };
    expect(dataOf(await ok(operator, "list_mapping_versions", before))).toMatchObject([
      { version: 1 },
    ]);
    const document = await ok(operator, "get_mapping_version", { mappingId, version: 2 });
    expect(dataOf(document)).toEqual(withDate("low"));

    // The same fields in another order write another output: it is another version, and version 1,
    // asked again after it, is still found.
    const [head, ...rest] = Object.entries(DRAFT.fields);
    const moved = { ...DRAFT, fields: Object.fromEntries([...rest, head as [string, object]]) };
    const other = idIn(await ok(admin, "create_mapping", { name: "Sample orders, moved" }));
    const draft = (document: object) =>
      ok(admin, "create_mapping_version", { mappingId: other, document });
    expect(await draft(DRAFT)).toMatch(/^Kept as version 1 /);
    expect(await draft(moved)).toMatch(/^Kept as version 2 /);
    expect(await draft(DRAFT)).toMatch(/^Version 1 \(draft\) /);

    // A table changes the output of every line, and no field shows it: it is said.
    const changed = await draft({ ...DRAFT, lookups: { units: { PCE: "BX" } } });
    expect(changed).toContain("tell the user which codes changed");
    expect(dataOf(changed)).toEqual({
      tablesChanged: ['units: "PCE" gave nothing, and gives "BX"'],
    });
  });

  it("runs a version on the input of a fixture", async () => {
    const [fixture] = (DRAFT as unknown as { fixtures: { input: object; expected: object }[] })
      .fixtures;
    const input = fixture?.input;
    const ran = await ok(operator, "run_mapping", { mappingId, version: 1, input });
    expect(dataOf(ran)).toEqual(fixture?.expected);
  });

  it("builds a flow, changes its version, and says whether a person can promote it", async () => {
    const partnerId = idIn(await ok(admin, "create_partner", { name: "Sample Grocer" }));
    const destinationEndpointId = idIn(
      await ok(admin, "create_endpoint", { name: "erp-orders", kind: "local-folder" }),
    );
    const wanted = {
      partnerId,
      name: "Sample Grocer orders",
      direction: "inbound",
      messageType: "ORDERS",
      messageVersion: "D.96A",
      destinationEndpointId,
      settings: { format: FORMAT },
      mappings: [{ mappingId, version: 2 }],
    };
    const planned = await refused(admin, "create_flow", {
      ...wanted,
      mappings: [{ mappingId, version: 9 }],
      dry_run: true,
    });
    expect(planned).toContain(`mapping ${mappingId} has no version 9`);
    const id = idIn(await ok(admin, "create_flow", wanted));
    expect(await ok(admin, "create_flow", wanted)).toContain("is already as asked");
    expect(await refused(admin, "create_flow", { ...wanted, name: "Another" })).toMatch(
      /^Error CONFLICT[\s\S]*already handles this message/,
    );
    // A setting the server does not know is kept, and said: the contract may have gained it.
    const toCome = { id, settings: { format: FORMAT, formats: {} } };
    for (const dry_run of [true, false]) {
      expect(await ok(admin, "update_flow", { ...toCome, dry_run })).toMatch(
        /This server does not know 1 of its settings/,
      );
    }
    expect(await refused(admin, "update_flow", { id, settings: { format: {} } })).toMatch(
      /^Error INVALID_ARGUMENTS: [\s\S]*settings\.format\.format/,
    );
    await ok(admin, "update_flow", { id, settings: { format: FORMAT } });
    const listed = await ok(operator, "list_flows", { environment: "test", partnerId });
    expect(listed).not.toContain("orders.csv");
    expect(dataOf(listed)).toMatchObject([{ id, mappings: [{ mappingId, version: 2 }] }]);
    const read = await ok(operator, "get_flow", { environment: "test", id });
    expect(dataOf(read)).toMatchObject({ settings: { format: FORMAT } });

    // Production has no such endpoint, and a field of low confidence is a person's.
    const early = await ok(both, "check_promotion", { id });
    expect(early).toMatch(/^Not ready\. A person reviews the fields of low confidence/);
    expect(dataOf(early)).toMatchObject({
      problems: [expect.stringContaining("erp-orders")],
      mappings: [{ version: 2, fixturesPassed: 2, fixturesFailed: 0, lowConfidence: [DATE] }],
    });

    // A doubt is a person's to remove: not by another version, another mapping or another flow.
    const copy = idIn(await ok(admin, "create_mapping", { name: "Sample orders, again" }));
    await ok(admin, "create_mapping_version", { mappingId: copy, document: withDate("high") });
    const chains = [
      { mappingId, version: 1 },
      { mappingId: copy, version: 1 },
    ];
    const flow = { ...wanted, name: "Another", messageVersion: "D.01B" };
    for (const dry_run of [true, false]) {
      for (const step of chains) {
        const kept = await refused(admin, "update_flow", { id, mappings: [step], dry_run });
        expect(kept).toMatch(dry_run ? /^Error WOULD_BE_REFUSED/ : /^Error DRAFT_REFUSED/);
        expect(kept).toContain(`${DATE}: its confidence is low in version 2`);
      }
      const other = { ...flow, mappings: chains.slice(1), dry_run };
      expect(await refused(admin, "create_flow", other)).toContain(
        `${DATE}: its confidence is low`,
      );
    }
    expect(dataOf(await ok(operator, "get_flow", { environment: "test", id }))).toMatchObject({
      mappings: [{ mappingId, version: 2 }],
    });

    // A person raises the field, in the console.
    await instance.api.configuration.createVersion(mappingId, withDate("high"));
    await ok(admin, "update_flow", { id, mappings: [{ mappingId, version: 3 }] });
    await instance.api.configuration.createEndpoint("production", {
      name: "erp-orders",
      kind: "local-folder",
    });
    const ready = await ok(both, "check_promotion", { id });
    expect(ready).toMatch(/^Ready: a person can promote it in the console .* Nothing was promoted/);
    expect(await instance.api.configuration.listFlows("production")).toEqual([]);

    // Once promoted, the codes that change since are said: no field shows them.
    const person = await instance.person();
    await promote(person, id as string);
    const document = { ...withDate("high"), lookups: { units: { PCE: "BX" } } };
    await ok(admin, "create_mapping_version", { mappingId, document });
    await ok(admin, "update_flow", { id, mappings: [{ mappingId, version: 4 }] });
    const again = await ok(both, "check_promotion", { id });
    expect(again).toMatch(/^Ready: .* Codes of its lookup tables changed \(tablesChanged\): tell/);
    expect(dataOf(again)).toMatchObject({
      tablesChanged: [
        { mappingId, since: 3, changes: ['units: "PCE" gave nothing, and gives "BX"'] },
      ],
    });

    // What stops nothing is said: production has this partner, turned off.
    const { configuration } = instance.api;
    for (const { id: there } of await configuration.listPartners("production"))
      await configuration.updatePartner("production", there, { active: false });
    const warned = await ok(both, "check_promotion", { id });
    expect(warned).toMatch(/^Ready: .* tell the user what they say\./);
    expect(dataOf(warned)).toMatchObject({
      warnings: expect.arrayContaining([expect.stringMatching(/is turned off in production/)]),
    });
    // Without production, the token cannot run the checks: a refusal, in words.
    expect(await refused(admin, "check_promotion", { id })).toMatch(/needs access to production/);
  });
});

type Replayed = { readonly replayId: string };

describe("messages", () => {
  const tree = JSON.stringify({ BGM: { e2: "PO-1" } });

  beforeAll(async () => {
    const { api } = instance;
    const edifact = await api.archive(tree);
    const contrl = await api.archive("UNB+UNOA:3+A+B+301015:0800+CT1'");
    await api.message(
      { id: messageId(1), state: "failed", fileName: "order-1.edi" },
      new Uint8Array(Buffer.from("UNB+UNOC:3+A+B'\r\nNAD+BY+++Caf\xe9'", "latin1")),
      {
        error: {
          code: "MISSING_SEGMENT",
          message: "Segment BGM is missing",
          issues: [
            {
              code: "MISSING_SEGMENT",
              severity: "error",
              message: "Segment BGM is missing",
              expected: "BGM",
              found: "DTM",
              tag: "DTM",
              element: null,
              component: null,
              offset: 74,
            },
          ],
          issueCount: 12,
        },
        transitions: ["parsed", "failed"].map((to, i) => ({
          from: i === 0 ? ("received" as const) : ("parsed" as const),
          to: to as "parsed" | "failed",
          at: new Date("2030-10-15T08:00:00Z"),
          component: "worker",
          flowId: null,
          mappingVersions: [],
          error: null,
        })),
        documents: [
          {
            position: 1,
            reference: "1",
            messageType: "ORDERS",
            messageVersion: "D.96A",
            edifact,
            canonical: null,
          },
        ],
        acknowledgements: {
          requested: null,
          awaitedSince: null,
          count: 1200,
          items: [
            {
              direction: "sent",
              position: 1,
              interchange: "IC000101",
              outcome: "rejected",
              at: new Date("2030-10-15T08:00:02Z"),
              file: { fileName: "CT1.contrl.edi", ...contrl },
              reference: "CT1",
              deliveredAt: null,
              failedAt: new Date("2030-10-15T08:05:00Z"),
              error: { code: "REFUSED", message: "The server refused the password." },
              messageId: null,
              applied: null,
            },
          ],
        },
      },
    );
    await api.message({ id: messageId(2) }, new Uint8Array([0, 1, 2, 255]));
    await api.message({ id: messageId(3), fileName: "big.edi" }, "x".repeat(4 * 1024 * 1024 + 1));
    await api.message({ id: messageId(4) }, "é".repeat(60_000));
  });

  it("says why one failed and where, part by part", async () => {
    const id = messageId(1);
    const message = dataOf(await ok(operator, "get_message", { id }));
    expect(message).toMatchObject({
      error: { code: "MISSING_SEGMENT", issueCount: 12 },
      history: { moves: 2, documents: 1, files: 0, acknowledgements: 1200 },
      acknowledgements: { last: { reference: "CT1", error: { code: "REFUSED" } } },
    });
    const problems = await ok(operator, "get_message_history", { id });
    expect(problems).toMatch(/^1 problems kept\. The worker found 12 in the file\./);
    expect(dataOf(problems)).toMatchObject({ problems: [{ expected: "BGM", offset: 74 }] });
    const moves = await ok(operator, "get_message_history", { id, part: "moves", limit: 1 });
    expect(moves).toMatch(/^2 moves, oldest first, 1 to 1 given\. More follow/);
    expect(await ok(operator, "get_message_history", { id: messageId(2) })).toBe(
      "The message has no error now.",
    );
  });

  it("reads its file and its documents as text, in parts, and no file that is not its own", async () => {
    const id = messageId(1);
    const received = await ok(operator, "read_message_file", { id });
    expect(received).toContain("as ISO-8859-1.");
    expect(received).toContain("NAD+BY+++Café'");
    const documents = dataOf(
      await ok(operator, "get_message_history", { id, part: "documents" }),
    ) as { edifact: { sha256: string } }[];
    const { sha256 } = (documents[0] as (typeof documents)[number]).edifact;
    expect(await ok(operator, "read_message_file", { id, sha256 })).toContain(tree);
    expect(await refused(operator, "read_message_file", { id: messageId(2), sha256 })).toMatch(
      /has no document, output file or acknowledgement with this SHA-256/,
    );
    const given = await ok(operator, "get_message_history", { id, part: "acknowledgements" });
    expect(given).toMatch(
      /^1 acknowledgements, oldest first.* The message has 1200: these are the/,
    );
    const [answer] = dataOf(given) as { file: { sha256: string } }[];
    expect(await ok(operator, "read_message_file", { id, sha256: answer?.file.sha256 })).toContain(
      "UNB+UNOA:3+A+B",
    );
    expect(await ok(operator, "read_message_file", { id: messageId(2) })).toContain("AAEC/w==");
    expect(await refused(operator, "read_message_file", { id: messageId(3) })).toMatch(
      /^Error TOO_LARGE: .* over the 4194304 read here\. Next: Ask a person/,
    );
    const long = { id: messageId(4) };
    expect(await ok(operator, "read_message_file", long)).toContain(
      "More follows: call again with start 50000 (10000 characters left).",
    );
    expect(await ok(operator, "read_message_file", { ...long, start: 50_000 })).toContain(
      "characters 50000 to 60000 of 60000",
    );
    expect(await refused(operator, "read_message_file", { ...long, start: 60_000 })).toMatch(
      /start must be below/,
    );
  });

  it("sends a file as a partner once, and says when it was already sent", async () => {
    const partnerId = idIn(await ok(admin, "create_partner", { name: "Sample Sender" }));
    const file = { partnerId, fileName: "order-9.edi", content: "UNB+UNOC:3+A+B+301015:0800+9'" };
    expect(await ok(operator, "send_test_file", { ...file, dry_run: true })).toMatch(
      /would send a file of 29 bytes in test as partner/,
    );
    const sent = await ok(operator, "send_test_file", { ...file, idempotency_key: "order-9" });
    const id = /message (\S+) \(received\)/.exec(sent)?.[1];
    expect(await ok(operator, "send_test_file", { ...file, idempotency_key: "order-9" })).toBe(
      sent,
    );
    expect(await ok(operator, "send_test_file", file)).toContain(`a duplicate of ${id}:`);
    expect(
      await refused(operator, "send_test_file", { ...file, partnerId: "none", dry_run: true }),
    ).toContain("there is no partner none in test");
    // What is not base64 would be other bytes, sent without a word.
    const broken = { ...file, content: "UNB+", encoding: "base64" };
    for (const dry_run of [true, false]) {
      expect(
        await refused(operator, "send_test_file", { ...broken, content: "VU5C!", dry_run }),
      ).toContain("the content is not base64");
    }
    const found = await ok(operator, "list_messages", { environment: "test", partnerId, limit: 1 });
    expect(found).toMatch(/^1 messages\. More follow: call again with cursor /);
  });

  it("replays messages once per key, and says what it refuses", async () => {
    const [received, missing] = [messageId(2), messageId(99)];
    const mappingId = idIn(await ok(admin, "create_mapping", { name: "Sample orders" })) as string;
    const mappings = [{ mappingId, version: 1 }];
    // A file that came before the flow of its partner.
    const { configuration } = instance.api;
    const partner = await configuration.createPartner("test", { name: "Sample early sender" });
    const flow = async (messageType: string) =>
      (
        await configuration.createFlow("test", {
          partnerId: partner.id,
          name: messageType,
          direction: "inbound",
          messageType,
          messageVersion: "D96A",
          mappings,
        })
      ).id;
    await flow("ORDERS");
    const failed = messageId(8);
    await instance.api.message({ id: failed, state: "failed", partnerId: partner.id });
    const planned = await refused(operator, "replay_messages", {
      messageIds: [failed, received, missing],
      mappings,
      idempotency_key: "fix-1",
      dry_run: true,
    });
    expect(planned).toContain(`message ${received} is received, not failed`);
    expect(planned).toContain(`there is no message ${missing} in test`);
    const call = { messageIds: [failed, received], mappings, idempotency_key: "fix-1" };
    const replayed = await ok(operator, "replay_messages", call);
    expect(replayed).toMatch(
      /^1 replayed, 0 replayed before with this key, 1 refused\. Those refused were not replayed/,
    );
    expect(await ok(operator, "replay_messages", call)).toMatch(/^0 replayed, 1 replayed before/);
    const [item] = dataOf(replayed) as { replayId: string }[];
    const replay = dataOf(await ok(operator, "get_message", { id: item?.replayId }));
    expect(replay).toMatchObject({ replayOf: failed, state: "received" });

    // Its replay is on its way: a second one would deliver the file twice, and waits for a person.
    const second = { ...call, messageIds: [failed], idempotency_key: "fix-2" };
    expect(await refused(operator, "replay_messages", second)).toMatch(
      /^Error REJECTED: None of the 1 was replayed\.[\s\S]*WOULD_DELIVER_AGAIN/,
    );
    expect(await ok(operator, "replay_messages", { ...second, deliverAgain: [failed] })).toMatch(
      /^1 replayed/,
    );
    // Several flows could handle it now: the user says which.
    const orders = await flow("ORDCHG");
    const third = { ...second, deliverAgain: [failed], idempotency_key: "fix-3" };
    expect(await refused(operator, "replay_messages", third)).toContain("FLOW_AMBIGUOUS");
    const named = { ...third, flowId: orders, idempotency_key: "fix-4" };
    const [replayOne] = dataOf(await ok(operator, "replay_messages", named)) as Replayed[];
    expect(dataOf(await ok(operator, "replay_messages", named))).toEqual([replayOne]);
    expect(dataOf(await ok(operator, "get_message", { id: replayOne?.replayId }))).toMatchObject({
      replayOf: failed,
    });
    const two = { ...named, messageIds: [failed, received] };
    expect(await refused(operator, "replay_messages", two)).toMatch(
      /^Error INVALID_ARGUMENTS: Nothing was replayed\./,
    );
    expect(await refused(operator, "replay_messages", { ...two, dry_run: true })).toContain(
      "flowId is for one message",
    );
    const delivered = messageId(9);
    await instance.api.message({ id: delivered, state: "delivered" }, new Uint8Array([1]));
    const plan = async (more: object) =>
      (await operator.call("replay_messages", { ...second, ...more, dry_run: true })).text;
    expect(await plan({ messageIds: [delivered] })).toContain("would be delivered again");
    expect(await plan({ messageIds: [delivered], deliverAgain: [delivered] })).not.toContain(
      "would be delivered again",
    );
  });
});

describe("alerts, usage and the audit log", () => {
  it("lists what waits for a person, and says who is on it", async () => {
    const incident = instance.api.incident(messageId(1), { fileName: "order-1.edi" });
    const listed = await ok(operator, "list_incidents", { environment: "test" });
    expect(dataOf(listed)).toMatchObject([{ incident, kind: "failed", acknowledged: null }]);
    instance.api.incident(messageId(2));
    const first = await ok(operator, "list_incidents", { environment: "test", limit: 1 });
    expect(first).toMatch(
      /^1 incidents in test, the oldest of each kind first\. There are more: call again with start 1;/,
    );
    const next = { environment: "test", limit: 1, start: 1 };
    // As far as the api lists them: 500.
    const last = { environment: "test", start: 499, limit: 100 };
    expect(await ok(operator, "list_incidents", last)).toMatch(/^0 incidents in test/);
    expect(await ok(operator, "list_incidents", next)).toMatch(
      /^1 incidents in test, the oldest of each kind first\.\n/,
    );
    const note = "Checking the partner's guide.";
    expect(await ok(operator, "acknowledge_incident", { incident, note })).toMatch(
      /^Acknowledged at \S+ by token /,
    );
    const other = { incident, note: "Me too." };
    expect(await ok(operator, "acknowledge_incident", other)).toContain("your note is not kept");
    expect(await ok(operator, "acknowledge_incident", { incident, dry_run: true })).toMatch(
      /would change nothing: someone is on this incident already/,
    );
    const unknown = "0".repeat(64);
    expect(
      await refused(operator, "acknowledge_incident", { incident: unknown, dry_run: true }),
    ).toContain("there is no such incident in test now");
  });

  it("gives every incident once over the pages, and the one that failed on the first (#698)", async () => {
    const own = await startInstance();
    try {
      const reader = await own.connect(await own.api.token("viewer"));
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      const stuck = Array.from({ length: 24 }, (_, n) =>
        own.api.incident(messageId(n), { state: "parsed", since: ago(1_000 - n) }),
      );
      const failed = own.api.incident(messageId(90), { since: ago(1) });
      const pages: string[][] = [];
      for (let start = 0; start < 25; start += 10) {
        const page = await ok(reader, "list_incidents", { environment: "test", start, limit: 10 });
        pages.push((dataOf(page) as { incident: string }[]).map(({ incident }) => incident));
      }
      expect(pages.map((page) => page.length)).toEqual([10, 10, 5]);
      expect(pages[0]?.slice(0, 3)).toEqual([stuck[0], failed, stuck[1]]);
      expect(pages.flat().sort()).toEqual([...stuck, failed].sort());
    } finally {
      await own.close();
    }
  });

  it("saves the alert settings whole, and sends a test alert once", async () => {
    expect(await refused(admin, "send_test_alert", { dry_run: true })).toContain(
      "no saved settings have a channel",
    );
    // The first ones are a person's: they take the place of the worker's file, and alerts link to
    // the address of the console they name.
    for (const dry_run of [true, false]) {
      const first = { stuckAfterMinutes: 30, dry_run };
      expect(await refused(admin, "save_alert_settings", first)).toContain("no settings are saved");
    }
    const person = await instance.person();
    const params = { environment: "test" } as const;
    expect((await person.getAlertSettings({ params })).savedAt).toBeNull();
    await person.saveAlertSettings({ params, body: ALERTS });
    expect(
      await refused(admin, "save_alert_settings", { consoleUrl: "https://other.example.com" }),
    ).toContain("no argument is named consoleUrl");
    const settings = {
      failed: true,
      stuckAfterMinutes: 45,
      acknowledgementWithinMinutes: null,
      channels: [{ type: "email", to: ["edi@example.com"], endpoint: "alerts-smtp" }],
    };
    const planned = await ok(admin, "save_alert_settings", { ...settings, dry_run: true });
    expect(planned).toMatch(/would change .*stuckAfterMinutes.* in the alert settings of test\./);
    await ok(admin, "save_alert_settings", settings);
    const read = async (who: typeof admin) =>
      dataOf(await ok(who, "get_alert_settings", { environment: "test" }));
    expect(await read(admin)).toMatchObject({ stuckAfterMinutes: 45, channels: settings.channels });
    // The api gives the whole addresses to an admin only.
    expect(await read(operator)).toMatchObject({ channels: [{ to: ["…@example.com"] }] });
    expect(await ok(admin, "send_test_alert")).toMatch(/goes to 1 channels within a minute/);
    expect(await refused(admin, "send_test_alert")).toMatch(/already waits for the next sweep/);
  });

  it("gives of a webhook where it goes, never its address, and keeps the address it has", async () => {
    const url = "https://hooks.example.com/services/T000/very-secret";
    const webhook = { type: "webhook", url, endpoint: "alerts-hook" };
    const texts = [
      await ok(admin, "save_alert_settings", { channels: [webhook], dry_run: true }),
      await ok(admin, "save_alert_settings", { channels: [webhook] }),
      await ok(admin, "get_alert_settings", { environment: "test" }),
    ];
    const read = dataOf(texts[2] as string) as { channels: object[] };
    expect(read.channels).toEqual([
      { ...webhook, url: expect.stringMatching(/^https:\/\/hooks\.example\.com\/…#[0-9a-f]{12}$/) },
    ]);
    // Another setting, the channels as they were read, and the channels left out.
    texts.push(await ok(admin, "save_alert_settings", { ...pick(read), stuckAfterMinutes: 20 }));
    texts.push(await ok(admin, "save_alert_settings", { stuckAfterMinutes: 25 }));
    instance.api.sweep();
    texts.push(await ok(admin, "send_test_alert", { dry_run: true }));
    // The first is a dry run, of what the assistant gives in the same call.
    for (const text of texts.slice(1)) expect(text).not.toContain("very-secret");
    const person = createApiClient({
      baseUrl: instance.api.base,
      token: await instance.api.token("admin"),
    });
    const saved = await person.getAlertSettings({ params: { environment: "test" } });
    expect(saved).toMatchObject({ stuckAfterMinutes: 25, channels: [webhook] });
    // A masked address that is no saved one would go nowhere.
    const other = { ...webhook, url: "https://other.example.com/…#0123456789ab" };
    for (const dry_run of [true, false]) {
      expect(await refused(admin, "save_alert_settings", { channels: [other], dry_run })).toMatch(
        /a webhook has a masked address/,
      );
    }
    expect(await refused(admin, "save_alert_settings")).toMatch(
      /^Error INVALID_ARGUMENTS: There is nothing to change\. Next: Give /,
    );
  });

  it("keeps the address of each webhook, two of one host and one endpoint included", async () => {
    const hook = (path: string, endpoint = "alerts-hook") => ({
      type: "webhook",
      url: `https://hooks.example.com/services/${path}`,
      endpoint,
    });
    const person = createApiClient({
      baseUrl: instance.api.base,
      token: await instance.api.token("admin"),
    });
    const saved = async () =>
      (await person.getAlertSettings({ params: { environment: "test" } })).channels;
    await ok(admin, "save_alert_settings", { channels: [hook("one"), hook("two")] });
    const read = dataOf(await ok(admin, "get_alert_settings", { environment: "test" })) as {
      channels: [{ url: string }, { url: string }];
    };
    expect(read.channels[0].url).not.toBe(read.channels[1].url);
    // Both as they were read, with another setting.
    await ok(admin, "save_alert_settings", { ...pick(read), stuckAfterMinutes: 33 });
    expect(await saved()).toEqual([hook("one"), hook("two")]);
    // The first removed, and the second sent by another endpoint: it keeps its own address.
    const [, second] = read.channels;
    const left = [{ ...second, endpoint: "other-hook" }];
    await ok(admin, "save_alert_settings", { channels: left, dry_run: true });
    await ok(admin, "save_alert_settings", { channels: left });
    expect(await saved()).toEqual([hook("two", "other-hook")]);
  });

  it("gives the counters per day, and the changes made", async () => {
    const usage = await ok(admin, "get_usage");
    expect(usage).toMatch(/^From \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\. \d+ rows/);
    const log = await ok(admin, "list_audit_log", { action: "flow.update", environment: "test" });
    expect(dataOf(log)).toMatchObject(
      ["mappings", "mappings", "settings", "settings"].map((field) => ({
        via: "mcp",
        details: { fields: [field] },
      })),
    );
  });
});

describe("an api that does not answer as expected", () => {
  /** An assistant whose calls of some paths get a status, as from an api that is overloaded. */
  async function troubled(path: RegExp, status: number) {
    const faulty = await startInstance({}, (url) => (path.test(url) ? status : undefined));
    const secret = await faulty.api.token("admin");
    return { faulty, assistant: await faulty.connect(secret) };
  }

  it("never says that something is missing when it could not be read", async () => {
    const { faulty, assistant } = await troubled(/\/messages\/|\/versions\//, 503);
    try {
      const replay = { messageIds: [messageId(1)], idempotency_key: "k", dry_run: true };
      const version = { id: "1", mappings: [{ mappingId: "1", version: 1 }], dry_run: true };
      await faulty.api.configuration.createPartner("test", { name: "Sample" });
      const partnerId = ((await faulty.api.configuration.listPartners("test"))[0] as { id: string })
        .id;
      const flow = {
        partnerId,
        name: "Sample",
        direction: "inbound",
        messageType: "ORDERS",
        messageVersion: "D.96A",
        mappings: version.mappings,
        dry_run: true,
      };
      for (const [tool, args] of [
        ["replay_messages", replay],
        ["create_flow", flow],
      ] as const) {
        const answer = await refused(assistant, tool, args);
        expect(answer, tool).toMatch(
          /^Error UNAVAILABLE: Dry run, nothing was done, and it could not be checked\. The API answered 503/,
        );
        expect(answer, tool).not.toMatch(/there is no message|has no version/);
      }
    } finally {
      await faulty.close();
    }
  });

  it("gives a message whose history is late, and says why when it may not be read", async () => {
    for (const [status, said] of [
      [503, /^Its history could not be read now/],
      [403, /^Error FORBIDDEN/],
    ] as const) {
      const { faulty, assistant } = await troubled(/\/history$/, status);
      try {
        await faulty.api.message({ id: messageId(1) });
        const answer = await assistant.call("get_message", { id: messageId(1) });
        expect(answer.text).toMatch(said);
        expect(answer.isError).toBe(status === 403);
      } finally {
        await faulty.close();
      }
    }
  });

  it("says that a change without an answer may have been made", async () => {
    const { faulty, assistant } = await troubled(/\/partners$/, 502);
    try {
      expect(await refused(assistant, "create_partner", { name: "Sample" })).toMatch(
        /^Error UNAVAILABLE: The API answered 502: .* It may have been done all the same/,
      );
      expect(await refused(assistant, "list_partners", { environment: "test" })).toMatch(
        /Try again in a moment/,
      );
    } finally {
      await faulty.close();
    }
  });
});

describe("the arguments of a tool", () => {
  it("are refused by name when the tool does not take them", async () => {
    await expect(
      admin.call("create_partner", { name: "Sample Retail", glns: ["9520000000011"] }),
    ).resolves.toMatchObject({ isError: true, text: expect.stringContaining("glns") });
    await expect(
      admin.call("list_messages", { environment: "test", status: "failed" }),
    ).resolves.toMatchObject({ isError: true, text: expect.stringContaining("status") });
  });
});

describe("a dry run", () => {
  /** What a dry run of arguments says, and what the call then does: both, or neither. */
  const compared = async (caller: Assistant, tool: string, args: Record<string, unknown>) => {
    const planned = await caller.call(tool, { ...args, dry_run: true });
    const done = await caller.call(tool, args);
    expect(planned.isError, `${tool}: ${planned.text}\n${done.text}`).toBe(done.isError);
    return [planned.text, done.text] as const;
  };

  it("says what the call would be refused for, and nothing it would do", async () => {
    const partner = async (name: string, qualifier: string, value: string) =>
      idIn(
        await ok(admin, "create_partner", {
          name,
          identifiers: [{ scheme: "gln", qualifier, value }],
        }),
      );
    const first = await partner("Dry one", "14", "9520000000103");
    const second = await partner("Dry two", "14", "9520000000110");
    const taken = { scheme: "duns", qualifier: "", value: "9520000000103" };
    // Refused, for what another partner has: an empty qualifier stands for any.
    for (const change of [{ name: "Dry one" }, { identifiers: [taken] }]) {
      const [planned] = await compared(admin, "update_partner", { id: second, ...change });
      expect(planned).toContain(`partner ${first} `);
    }
    // The same value under another qualifier is another sender.
    const other = { scheme: "duns", qualifier: "1", value: "9520000000103" };
    const [, made] = await compared(admin, "create_partner", {
      name: "Dry three",
      identifiers: [other],
    });
    expect(made).toMatch(/^Created partner/);

    const endpoint = async (name: string) =>
      idIn(await ok(admin, "create_endpoint", { name, kind: "local-folder" }));
    const one = await endpoint("dry-one");
    const two = await endpoint("dry-two");
    expect((await compared(admin, "update_endpoint", { id: two, name: "dry-one" }))[0]).toContain(
      `endpoint ${one} already has this name`,
    );

    const mappingId = idIn(await ok(admin, "create_mapping", { name: "Dry orders" }));
    await ok(admin, "create_mapping_version", { mappingId, document: DRAFT });
    const flowId = idIn(
      await ok(admin, "create_flow", {
        partnerId: first,
        name: "Dry orders",
        direction: "inbound",
        messageType: "ORDERS",
        messageVersion: "D.96A",
        destinationEndpointId: one,
        settings: { format: FORMAT },
        mappings: [{ mappingId, version: 1 }],
      }),
    );
    for (const change of [
      { sourceEndpointId: "987654" },
      { destinationEndpointId: "987654" },
      { mappings: [{ mappingId, version: 7 }] },
    ]) {
      await compared(admin, "update_flow", { id: flowId, ...change });
    }

    const guide = { name: "Dry guide", content: "1. The order number" };
    await ok(operator, "ingest_specification", guide);
    expect((await compared(operator, "ingest_specification", guide))[0]).toContain(
      "change nothing",
    );
    for (const change of [{ content: "2. Another" }, { partnerId: first }]) {
      const [planned] = await compared(operator, "ingest_specification", { ...guide, ...change });
      expect(planned).toContain("delete it first");
    }

    const large = { partnerId: first, fileName: "large.edi", content: "A".repeat(1_200_000) };
    expect((await compared(operator, "send_test_file", large))[1]).toMatch(/^Error TOO_LARGE: /);
  });

  it("says that a replay names a version there is not", async () => {
    const id = messageId(901);
    await instance.api.message({ id, state: "failed" });
    const replay = { messageIds: [id], mappings: [{ mappingId: "987654", version: 1 }] };
    const [planned] = await compared(operator, "replay_messages", {
      ...replay,
      idempotency_key: "dry-replay",
    });
    expect(planned).toContain("mapping 987654 has no version 1");
  });
});
