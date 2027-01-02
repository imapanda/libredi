import { z } from "zod";
import {
  changesOf,
  environment,
  given,
  inParts,
  isConflict,
  itemId,
  json,
  mentions,
  pageInput,
  pageOf,
  result,
  shown,
  startInput,
  type Toolbox,
  testEnvironment,
  untrusted,
} from "../tool.ts";

const KINDS = [
  "sftp-folder",
  "sftp-remote",
  "ftp-remote",
  "as2",
  "http-webhook",
  "mailbox",
  "local-folder",
] as const;
/** What the connectors can test (services/api/src/connectors/endpoint-test.ts). */
const TESTABLE: readonly string[] = [
  "sftp-remote",
  "ftp-remote",
  "http-webhook",
  "mailbox",
  "local-folder",
];

const name = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "Its name, the same as in the connectors' configuration, such as `retailer-sftp`: promotion finds production's endpoint by it.",
  );
const settings = z
  .record(z.string().min(1).max(100), z.unknown())
  .describe(
    'What its kind needs, such as {"host": "sftp.example.com", "user": "libredi", "password": {"stored": "password"}}. Never a secret: a password, key or token is the reference {"stored": "<field>"}, and a person stores its value in the console.',
  );

const SETTINGS_REFUSED =
  'the settings name a secret by env or file, which a person does in the console: use {"stored": "<field>"}';
const notGiven = (problems: readonly string[]) =>
  // The names are those of the settings given.
  result(`Nothing was changed.\n${untrusted(problems.join("\n"))}`, true);

/** Deeper settings are refused by the api. */
const DEPTH = 16;

/**
 * Why settings are not ones an assistant may give: a secret is the one a person stored for this
 * endpoint. A variable or a file of the connectors (`env`, `file`) is no property of the endpoint,
 * and which one an endpoint reads, and where it then goes, is a person's choice.
 */
export function settingsProblems(settings: unknown): string[] {
  const walk = (value: unknown, at: string, depth: number): string[] => {
    if (value === null || typeof value !== "object" || depth > DEPTH) return [];
    const entries = Object.entries(value);
    const [only] = entries;
    if (!Array.isArray(value) && entries.length === 1 && only !== undefined) {
      if ((only[0] === "env" || only[0] === "file") && typeof only[1] === "string") {
        return [
          `${at === "" ? "settings" : at} names a secret by ${only[0]}, which a person does in the console: use {"stored": "<field>"}`,
        ];
      }
    }
    return entries.flatMap(([name, inner]) =>
      walk(inner, at === "" ? name : `${at}.${name}`, depth + 1),
    );
  };
  return walk(settings, "", 0);
}

/** How files come in and go out. */
export function registerEndpointTools(tools: Toolbox): void {
  tools.read({
    name: "list_endpoints",
    title: "List endpoints",
    description:
      "Lists the endpoints of one environment, a page at a time: where files come from and go to (SFTP, FTP, webhook, mailbox, folder), with their ids, names, kinds, partner (none for the ERP's) and whether they are enabled. Use it to find the id a flow or another tool needs; get_endpoint gives the settings.",
    input: {
      environment,
      text: z.string().min(1).max(200).optional().describe("Only those with this in their name."),
      partnerId: itemId("Only the endpoints of this partner.").optional(),
      ...pageInput,
    },
    run: async (input, api) => {
      const { items } = await api.listEndpoints({ params: { environment: input.environment } });
      const found = items.filter(
        (endpoint) =>
          mentions(input.text, endpoint.name) &&
          (input.partnerId === undefined || endpoint.partnerId === input.partnerId),
      );
      const page = pageOf(found, input, `endpoints in ${input.environment}`);
      const short = page.items.map(({ settings: _, createdAt: __, environment: ___, ...e }) => e);
      return result(`${page.said}\n${untrusted(json(short))}`);
    },
  });

  tools.read({
    name: "list_as2_certificates",
    title: "List AS2 certificates",
    description:
      "Lists the certificates of the AS2 gateway in one environment, a page at a time: for each AS2 identifier, ours or a partner's, the current one (it signs and encrypts) and the one that is understood besides during a change (next or previous), with its fingerprint, its dates and the days it has left (negative once it has ended). Use it to see why AS2 messages are refused (decryption-failed, authentication-failed, an identifier without a current certificate), or what must be changed soon. Nobody adds, promotes or removes one here: a person does, after comparing the fingerprint with the partner by another channel.",
    input: {
      environment,
      as2Id: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe(
          "Only those of this AS2 identifier, such as the as2From or as2To of an endpoint.",
        ),
      ...pageInput,
    },
    run: async (input, api) => {
      const { items } = await api.listAs2Certificates({
        params: { environment: input.environment },
      });
      const found = items.filter(
        (certificate) => input.as2Id === undefined || certificate.as2Id === input.as2Id,
      );
      const page = pageOf(found, input, `AS2 certificates in ${input.environment}`);
      const now = Date.now();
      const short = page.items.map(
        ({ id, as2Id, ours, state, fingerprint, subject, notBefore, notAfter }) => ({
          ...{ id, as2Id, ours, state, fingerprint, subject, notBefore, notAfter },
          daysLeft: Math.floor((Date.parse(notAfter) - now) / 86_400_000),
        }),
      );
      return result(`${page.said}\n${untrusted(json(short))}`);
    },
  });

  tools.read({
    name: "get_endpoint",
    title: "Read an endpoint",
    description:
      "Gives one endpoint of an environment with its settings, and the names of its secrets that are stored, with when each was set: never a value, which nobody can read back; in parts from `start` when it is long. Use it before changing an endpoint, or to see why a connection fails (a secret the settings name and nobody stored).",
    input: {
      environment,
      id: itemId("The id of the endpoint, from list_endpoints."),
      start: startInput,
    },
    run: async (input, api) => {
      const { items } = await api.listEndpoints({ params: { environment: input.environment } });
      const endpoint = items.find((known) => known.id === input.id);
      if (endpoint === undefined) {
        return result(
          `There is no endpoint ${input.id} in ${input.environment}: list_endpoints gives the ids.`,
          true,
        );
      }
      const secrets = await api.listEndpointSecrets({
        params: { environment: input.environment, id: input.id },
      });
      return inParts(
        `Endpoint ${endpoint.id} of ${endpoint.environment}`,
        json({ ...endpoint, storedSecrets: secrets.items }),
        input.start,
      );
    },
  });

  tools.action({
    name: "create_endpoint",
    title: "Create an endpoint in test",
    description:
      "Creates an endpoint in a test environment: where files of a partner or of the ERP come from or go to. Use it when a flow needs one that list_endpoints does not show. It describes the endpoint for the flows; the connectors connect to it once a person has it in their configuration too, and its secrets are stored by a person, never through this server. The same endpoint asked again is given back.",
    input: {
      environment: testEnvironment,
      name,
      kind: z.enum(KINDS).describe("`sftp-folder` is a folder of Libredi's own SFTP server."),
      partnerId: z
        .string()
        .min(1)
        .max(64)
        .nullable()
        .default(null)
        .describe("The partner it belongs to; null, the default, for an endpoint of the ERP."),
      settings: settings.default({}),
      enabled: z.boolean().default(true),
    },
    role: "admin",
    idempotent: true,
    plan: async ({ environment, ...wanted }, api) => {
      const { items } = await api.listEndpoints({ params: { environment } });
      const partners = await api.listPartners({ params: { environment } });
      const same = items.find((endpoint) => endpoint.name === wanted.name);
      const asked = same !== undefined && Object.keys(changesOf(same, wanted)).length === 0;
      const unknown =
        wanted.partnerId !== null && !partners.items.some((p) => p.id === wanted.partnerId);
      return {
        would: asked
          ? `change nothing: endpoint ${same.id} of ${environment} is already as asked`
          : `create a ${wanted.kind} endpoint in ${environment}`,
        details: wanted,
        problems: asked
          ? []
          : [
              ...(settingsProblems(wanted.settings).length > 0 ? [SETTINGS_REFUSED] : []),
              ...(same === undefined ? [] : [`endpoint ${same.id} already has this name`]),
              ...(unknown ? [`there is no partner ${wanted.partnerId} in ${environment}`] : []),
            ],
      };
    },
    run: async ({ environment, ...wanted }, api) => {
      const refused = settingsProblems(wanted.settings);
      if (refused.length > 0) return notGiven(refused);
      const params = { environment };
      try {
        const endpoint = await api.createEndpoint({ params, body: wanted });
        return result(`Created endpoint ${endpoint.id} in ${environment}.`);
      } catch (error) {
        if (!isConflict(error)) throw error;
        const { items } = await api.listEndpoints({ params });
        const same = items.find((endpoint) => endpoint.name === wanted.name);
        if (same === undefined || Object.keys(changesOf(same, wanted)).length > 0) throw error;
        return result(
          `Endpoint ${same.id} of ${environment} is already as asked: nothing was changed.`,
        );
      }
    },
  });

  tools.action({
    name: "update_endpoint",
    title: "Change an endpoint in test",
    description:
      "Changes an endpoint of a test environment: its name, its settings, whether it is enabled. What is not given stays as it is; `settings`, when given, replaces all of them: read them with get_endpoint first and give them whole. An endpoint whose secrets are named by a variable or a file (`env`, `file`) has its settings changed by a person. Check it with test_endpoint afterwards.",
    input: {
      environment: testEnvironment,
      id: itemId("The id of the endpoint, from list_endpoints."),
      name: name.optional(),
      settings: settings.optional(),
      enabled: z.boolean().optional(),
    },
    role: "admin",
    idempotent: true,
    plan: async ({ environment, id, ...patch }, api) => {
      const { items } = await api.listEndpoints({ params: { environment } });
      const endpoint = items.find((known) => known.id === id);
      if (endpoint === undefined) {
        return {
          would: `change endpoint ${id}`,
          problems: [`there is no endpoint ${id} in ${environment}`],
        };
      }
      const changes = changesOf(endpoint, patch);
      return {
        would: `change ${Object.keys(changes).length === 0 ? "nothing" : Object.keys(changes).join(", ")} of endpoint ${id} in ${environment}`,
        details: changes,
        problems: settingsProblems(patch.settings).length > 0 ? [SETTINGS_REFUSED] : [],
      };
    },
    run: async ({ environment, id, ...patch }, api) => {
      const body = given(patch);
      const names = Object.keys(body);
      if (names.length === 0) {
        return result("Nothing to change: give name, settings or enabled.", true);
      }
      const refused = settingsProblems(patch.settings);
      if (refused.length > 0) return notGiven(refused);
      const endpoint = await api.updateEndpoint({
        params: { environment, id },
        body: body as Parameters<typeof api.updateEndpoint>[0]["body"],
      });
      return result(
        `Endpoint ${id} of ${environment} is changed (${names.join(", ")}).\n${untrusted(shown(endpoint))}`,
      );
    },
  });

  tools.action({
    name: "test_endpoint",
    title: "Test the connection to an endpoint, in test",
    description:
      "Connects to an endpoint of a test environment as a transfer would, step by step (name resolution, TCP, TLS or SSH host key, authentication, listing the folder), and says which step failed and why. Use it after creating or changing an endpoint, or when files do not come in or go out. With `write`, it also creates a temporary file there and removes it. `sftp-folder` and `as2` endpoints cannot be tested.",
    input: {
      environment: testEnvironment,
      id: itemId("The id of the endpoint, from list_endpoints."),
      write: z
        .boolean()
        .default(false)
        .describe("Also check the right to write; not for `http-webhook` and `mailbox`."),
    },
    role: "operator",
    outside: true,
    idempotent: true,
    plan: async (input, api) => {
      const { items } = await api.listEndpoints({ params: { environment: input.environment } });
      const endpoint = items.find((known) => known.id === input.id);
      return {
        would: `connect to endpoint ${input.id} of ${input.environment}${input.write ? " and write a temporary file there" : ""}`,
        problems:
          endpoint === undefined
            ? [`there is no endpoint ${input.id} in ${input.environment}`]
            : TESTABLE.includes(endpoint.kind)
              ? []
              : [`an endpoint of kind ${endpoint.kind} cannot be tested`],
      };
    },
    run: async (input, api) => {
      const test = await api.testEndpoint({
        params: { environment: input.environment, id: input.id },
        ...(input.write ? { query: { write: "true" } } : {}),
      });
      const failed = test.steps.find((step) => !step.ok);
      return result(
        `${test.ok ? "Every step passed" : `The test stopped at ${failed?.step ?? "a step"}${failed?.code === undefined ? "" : ` (${failed.code})`}`}, in ${test.durationMs} ms.\n${untrusted(json(test.steps))}`,
      );
    },
  });
}
