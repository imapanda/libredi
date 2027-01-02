import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOOL_OPERATIONS, type ToolName } from "./permissions.ts";
import {
  ALERTS,
  type Assistant,
  DRAFT,
  dataOf,
  FORMAT,
  OPERATIONS,
  startInstance,
  type TestInstance,
} from "./testing.ts";

/*
 * What each tool may do, against the real api: a tool never lets a token do more than the api lets
 * it do. Every tool is called with every role and set of environments; it works exactly when the
 * contract says the role and the environments are enough, acts on no production environment
 * whatever the token, and its dry run says the same and changes nothing. The operations each tool
 * called are then those it declares in permissions.ts, no more and no fewer.
 */

const ROLES = ["viewer", "operator", "admin"] as const;
const TOOLS = Object.keys(TOOL_OPERATIONS) as ToolName[];
const byId = new Map(OPERATIONS.map((operation) => [operation.operationId, operation]));

let instance: TestInstance;
/** What the calls name: made in each environment before the tests. */
const seeded: Record<"test" | "production", Seed> = {} as never;
let mappingId: string;

interface Seed {
  partnerId: string;
  endpointId: string;
  flowId: string;
  messageId: string;
  output: string;
  incident: string;
}

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;

async function seed(environment: "test" | "production", n: number): Promise<Seed> {
  const { api } = instance;
  const partner = await api.configuration.createPartner(environment, {
    name: "Sample Retail",
    identifiers: [{ scheme: "gln", qualifier: "14", value: "9520000000011" }],
  });
  const endpoint = await api.configuration.createEndpoint(environment, {
    name: "erp-orders",
    kind: "local-folder",
    settings: { dir: "/out" },
  });
  const output = await api.archive(`PO-${n}\r\n`);
  await api.message(
    { id: id(n), environment, state: "failed", partnerId: partner.id, fileName: `order-${n}.edi` },
    `UNB+UNOC:3+A+B+301015:0800+${n}'`,
    {
      error: {
        code: "MISSING_SEGMENT",
        message: "Segment BGM is missing",
        issues: [],
        issueCount: 1,
      },
      outputs: [
        {
          version: 1,
          createdAt: new Date(),
          files: [{ fileName: "orders.csv", ...output, deliveredAt: null }],
        },
      ],
    },
  );
  const incident = api.incident(id(n), { environment });
  const input = {
    partnerId: partner.id,
    name: "Sample Retail orders",
    direction: "inbound" as const,
    messageType: "ORDERS",
    messageVersion: "D.96A",
    destinationEndpointId: endpoint.id,
    mappings: [{ mappingId, version: 1 }],
  };
  // Production gets its flow as it always does: by the promotion of the one of test.
  const promoted = async (id: string) => {
    const { digest: reviewed } = await api.configuration.checkPromotion("test", id);
    return (await api.configuration.promoteFlow("test", id, { reviewed })).flow.id;
  };
  const flowId =
    environment === "test"
      ? (await api.configuration.createFlow("test", input)).id
      : await promoted(seeded.test.flowId);
  return {
    partnerId: partner.id,
    endpointId: endpoint.id,
    flowId,
    messageId: id(n),
    output: output.sha256,
    incident,
  };
}

beforeAll(async () => {
  instance = await startInstance();
  mappingId = (await instance.api.configuration.createMapping({ name: "Sample orders" })).id;
  await instance.api.configuration.createVersion(mappingId, DRAFT);
  seeded.test = await seed("test", 1);
  seeded.production = await seed("production", 2);
  const person = await instance.person();
  for (const environment of ["test", "production"] as const) {
    await person.saveAlertSettings({ params: { environment }, body: ALERTS });
  }
});

afterAll(async () => instance?.close());

let calls = 0;
/** Arguments of each tool that work in an environment; names are new at every call. */
const ARGUMENTS: Record<ToolName, (of: Seed, n: number) => Record<string, unknown>> = {
  get_connection: () => ({}),
  list_tokens: () => ({}),
  list_audit_log: () => ({ limit: 5 }),
  get_usage: () => ({}),
  list_messages: () => ({}),
  get_message: (of) => ({ id: of.messageId }),
  get_message_history: (of) => ({ id: of.messageId, part: "files" }),
  read_message_file: (of) => ({ id: of.messageId }),
  message_statistics: () => ({}),
  replay_messages: (of, n) => ({
    ...(n % 2 === 0 ? { flowId: of.flowId } : {}),
    messageIds: [of.messageId],
    // Each token replays the same one.
    deliverAgain: [of.messageId],
    mappings: [{ mappingId, version: 1 }],
    idempotency_key: `key-${n}`,
  }),
  send_test_file: (of, n) => ({
    partnerId: of.partnerId,
    fileName: `order-${n}.edi`,
    content: `UNB+UNOC:3+A+B+301015:0800+${n}'`,
  }),
  list_incidents: () => ({}),
  acknowledge_incident: (of) => ({ incident: of.incident }),
  get_alert_settings: () => ({}),
  save_alert_settings: () => ({
    failed: true,
    stuckAfterMinutes: 30,
    acknowledgementWithinMinutes: null,
    channels: [{ type: "email", to: ["edi@example.com"], endpoint: "alerts-smtp" }],
  }),
  send_test_alert: () => ({}),
  list_partners: () => ({}),
  create_partner: (_of, n) => ({ name: `Partner ${n}` }),
  update_partner: (of, n) => ({ id: of.partnerId, name: `Sample Retail ${n}` }),
  get_partner_numbering: (of) => ({ id: of.partnerId }),
  set_partner_numbering: (of, n) => ({ id: of.partnerId, prefix: "IC", width: 6, next: n + 1 }),
  list_endpoints: () => ({}),
  get_endpoint: (of) => ({ id: of.endpointId }),
  list_as2_certificates: () => ({}),
  create_endpoint: (of, n) => ({
    name: `endpoint-${n}`,
    kind: "sftp-remote",
    partnerId: of.partnerId,
  }),
  update_endpoint: (of) => ({ id: of.endpointId, settings: { dir: "/orders" } }),
  test_endpoint: (of) => ({ id: of.endpointId }),
  read_reference: () => ({}),
  list_mappings: () => ({}),
  list_mapping_versions: () => ({ mappingId }),
  get_mapping_version: () => ({ mappingId, version: 1 }),
  create_mapping: (_of, n) => ({ name: `Mapping ${n}` }),
  create_mapping_version: (_of, n) => ({
    mappingId,
    document: { ...DRAFT, description: `Draft ${n}` },
  }),
  run_mapping: () => ({ mappingId, version: 1, input: { BGM: { e2: "PO-7" } } }),
  list_flows: () => ({}),
  get_flow: (of) => ({ id: of.flowId }),
  create_flow: (of, n) => ({
    partnerId: of.partnerId,
    name: `Flow ${n}`,
    // Of another direction than the flow that replays run: one flow handles them.
    direction: "outbound",
    messageType: "ORDERS",
    messageVersion: "D.96A",
    associationCode: `A${n}`,
    destinationEndpointId: of.endpointId,
    settings: { format: FORMAT },
    mappings: [{ mappingId, version: 1 }],
  }),
  update_flow: (of) => ({ id: of.flowId, mappings: [{ mappingId, version: 1 }] }),
  check_promotion: (of) => ({ id: of.flowId }),
  validate_sample: () => ({ content: "UNB+UNOC:3+A+B'" }),
  ingest_specification: (_of, n) => ({ name: `Guide ${n}`, content: "BGM holds the number." }),
  list_specifications: () => ({}),
  read_specification: () => ({ id: specification }),
  delete_specification: () => ({ id: specification }),
};

/** A specification kept for the tools that read or delete one; made again before each call. */
let specification = "";

/** The tools whose calls name an environment, and those of them that act. */
const named = new Set<string>();
const acts = new Set<string>();

beforeAll(async () => {
  const { client } = await instance.connect(await instance.api.assistantToken("viewer"));
  for (const tool of (await client.listTools()).tools) {
    const properties = Object.keys(tool.inputSchema.properties ?? {});
    if (properties.includes("environment")) named.add(tool.name);
    if (properties.includes("dry_run")) acts.add(tool.name);
  }
});

const rank = (role: string | undefined) => ROLES.indexOf(role as (typeof ROLES)[number]);
/** The role the contract asks for the operations of a tool. */
const roleOf = (tool: ToolName) =>
  ROLES[Math.max(0, ...TOOL_OPERATIONS[tool].map((op) => rank(byId.get(op)?.["x-libredi-role"])))];
/** Whether the environment only filters what the tool reads: the entries of the token's remain. */
const filters = (tool: ToolName) =>
  TOOL_OPERATIONS[tool].some((op) => byId.get(op)?.["x-libredi-environment-filter"] === true);
/** The environments its operations need besides the one named. */
const besides = (tool: ToolName) =>
  TOOL_OPERATIONS[tool].flatMap((op) => byId.get(op)?.["x-libredi-environments"] ?? []);

async function use(
  assistant: Assistant,
  tool: ToolName,
  environment: "test" | "production",
  more: Record<string, unknown> = {},
) {
  if (tool === "read_specification" || tool === "delete_specification") {
    const operator = await instance.connect(await instance.api.assistantToken("operator"));
    const kept = await operator.call("ingest_specification", { name: "Kept", content: "Page 1" });
    specification = /specification (\S+),/.exec(kept.text)?.[1] as string;
  }
  // A test alert waits for the worker, which takes it within a minute.
  instance.api.sweep();
  const args = ARGUMENTS[tool](seeded[environment], ++calls);
  return assistant.call(tool, {
    ...(named.has(tool) ? { environment } : {}),
    ...args,
    ...more,
  });
}

/**
 * How the api refuses a token: its role, its environments, an assistant in production, what is of a
 * test environment only; and a message or a flow of an environment the token does not have, or
 * that is not in the one named, is not there.
 */
const REFUSED =
  /needs the (operator|admin) role|needs access to (test|production)|An assistant changes nothing in production|test environment|^Error NOT_FOUND:/;

const TOKENS = ROLES.flatMap((role) =>
  ([["test"], ["production"], ["test", "production"]] as const).map((environments) => ({
    role,
    environments,
  })),
);

// Each token tries every tool against a real api: seconds on a busy runner.
describe("what each tool lets a token do", { timeout: 30_000 }, () => {
  it.each(TOKENS)("is what the api lets a $role of $environments do", async (token) => {
    const secret = await instance.api.assistantToken(token.role, token.environments);
    const assistant = await instance.connect(secret);
    for (const tool of TOOLS) {
      for (const environment of ["test", "production"] as const) {
        const enough = rank(token.role) >= rank(roleOf(tool));
        // A record asked by its id, or a shared one, names no environment: the record's counts.
        const ofOne = tool.startsWith("get_message") || tool === "read_message_file";
        const granted =
          ofOne || (named.has(tool) && !filters(tool))
            ? (token.environments as readonly string[]).includes(environment)
            : true;
        const also = besides(tool).every((e) =>
          (token.environments as readonly string[]).includes(e),
        );
        // Specifications, and the flows a promotion starts from, are of a test environment.
        const testOnly =
          acts.has(tool) || /_specification/.test(tool) || tool === "check_promotion";
        const allowed =
          enough &&
          granted &&
          also &&
          !(environment === "production" && named.has(tool) && testOnly);
        const answer = await use(assistant, tool, environment);
        expect(!answer.isError, `${tool} in ${environment}: ${answer.text}`).toBe(allowed);
        // Refused for what the token is, or for the environment: never for another reason.
        if (!allowed) expect(answer.text, `${tool} in ${environment}`).toMatch(REFUSED);
      }
    }
  });

  it("changes nothing in production, even for an admin of production, and says who does", async () => {
    const assistant = await instance.connect(
      await instance.api.assistantToken("admin", ["test", "production"]),
    );
    for (const tool of [...acts].filter((name) => named.has(name)) as ToolName[]) {
      const refused = await use(assistant, tool, "production");
      expect(refused.isError, tool).toBe(true);
      expect(refused.text, tool).toMatch(/An assistant changes nothing in production/);
      const planned = await use(assistant, tool, "production", { dry_run: true });
      expect(planned.isError, tool).toBe(true);
      expect(planned.text, tool).toMatch(
        /^Error WOULD_BE_REFUSED: Dry run, nothing was done\. \w+ would be refused: an assistant changes nothing in production/,
      );
    }
  });

  it("says in a dry run what the token may not do, and does nothing", async () => {
    const before = await changes();
    for (const role of ROLES) {
      const assistant = await instance.connect(await instance.api.assistantToken(role));
      for (const tool of [...acts] as ToolName[]) {
        const planned = await use(assistant, tool, "test", { dry_run: true });
        const enough = rank(role) >= rank(roleOf(tool));
        expect(!planned.isError, `${tool} as ${role}: ${planned.text}`).toBe(enough);
        expect(planned.text, tool).toMatch(
          enough ? /^Dry run, nothing was done\./ : /^Error WOULD_BE_REFUSED: Dry run, nothing/,
        );
        if (!enough) expect(planned.text, tool).toContain(`this needs ${roleOf(tool)}`);
      }
    }
    // The specifications this test keeps for the tools that read them aside, nothing changed.
    expect(await changes()).toEqual(before);
  });

  it("is recorded in the audit log, call by call, under the token, with the tool", async () => {
    const assistant = await instance.connect(await instance.api.assistantToken("admin"));
    await assistant.call("create_partner", { name: "Audited partner" });
    const log = await assistant.call("list_audit_log", { action: "mcp.call", limit: 10 });
    expect(dataOf(log.text)).toContainEqual(
      expect.objectContaining({
        via: "mcp",
        targetId: "POST /environments/:environment/partners",
        outcome: "success",
        details: expect.objectContaining({ tool: "create_partner", status: 201 }),
      }),
    );
    const created = await assistant.call("list_audit_log", { action: "partner.create", limit: 1 });
    expect(dataOf(created.text)).toMatchObject([{ via: "mcp", environment: "test" }]);
  });

  it("calls the operations it declares, and no other", async () => {
    // The paths the calls above do not take: a second call of the same, a document by its hash.
    const assistant = await instance.connect(await instance.api.assistantToken("admin"));
    await assistant.call("read_message_file", {
      id: seeded.test.messageId,
      sha256: seeded.test.output,
    });
    // ... and a flow whose mapping changed since a person promoted it.
    const person = await instance.person();
    const params = { environment: "test", id: seeded.test.flowId } as const;
    const { version } = await instance.api.configuration.createVersion(mappingId, {
      ...DRAFT,
      lookups: { units: { PCE: "EA" } },
    });
    await person.updateFlow({ params, body: { mappings: [{ mappingId, version }] } });
    const both = await instance.connect(await instance.api.token("admin", ["test", "production"]));
    await both.call("check_promotion", { id: seeded.test.flowId });
    for (const tool of TOOLS) {
      expect([...(instance.called.get(tool) ?? [])].sort(), tool).toEqual(
        [...TOOL_OPERATIONS[tool]].sort(),
      );
    }
  });
});

/** The changes of the audit log: everything but the calls themselves and the kept guides. */
async function changes(): Promise<string[]> {
  const { items } = await instance.api.audit.list({ limit: 10_000 });
  return items
    .filter((entry) => entry.action !== "mcp.call" && !entry.action.startsWith("specification."))
    .map((entry) => entry.id);
}
