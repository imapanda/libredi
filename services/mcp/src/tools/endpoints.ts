import { z } from "zod";
import {
  changesOf,
  environment,
  given,
  inParts,
  isConflict,
  itemId,
  json,
  listed,
  mentions,
  NOTHING,
  namesOf,
  notThere,
  pageInput,
  pageOf,
  refusal,
  result,
  SHOWN,
  say,
  searched,
  startInput,
  type Toolbox,
  testEnvironment,
} from "../tool.ts";
import { hasMasked, maskedSettings, unmaskedSettings } from "./masked.ts";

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
    "Its name, the same as in the connectors' configuration: promotion finds production's endpoint by it.",
  )
  .meta({ examples: ["retailer-sftp"] });
const settings = z
  .record(z.string().min(1).max(100), z.unknown())
  .describe(
    'What its kind needs, as the connectors\' configuration has it. Never a secret: a password, key or token is the reference {"stored": "<field>"}, and a person stores its value in the console.',
  )
  .meta({
    examples: [{ host: "sftp.example.com", user: "libredi", password: { stored: "password" } }],
  });

const SETTINGS_REFUSED = say`the settings name a secret by env or file, which a person does in the console: use {"stored": "<field>"}`;
const notGiven = (problems: readonly string[]) =>
  refusal(
    "PERSON_ONLY",
    say`Nothing was changed: the settings name a secret by env or file.`,
    say`Use {"stored": "<field>"}, whose value a person stores in the console, or leave these settings to a person.`,
    { text: problems.join("\n") },
  );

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

const UNKNOWN_ADDRESS = say`an address of the settings is a masked one that is none of the saved ones`;
const notSaved = () =>
  refusal(
    "INVALID_ARGUMENTS",
    say`Nothing was changed: an address of the settings is masked (it ends with "…"), and is none of those saved.`,
    say`Give the whole address, or the one get_endpoint gives for this endpoint now.`,
  );

/** An endpoint as an assistant reads it. */
const shownEndpoint = <T extends { readonly settings: Readonly<Record<string, unknown>> }>(
  endpoint: T,
) => ({ ...endpoint, settings: maskedSettings(endpoint.settings) });

/** How files come in and go out. */
export function registerEndpointTools(tools: Toolbox): void {
  tools.read({
    name: "list_endpoints",
    title: "List endpoints",
    description:
      "Lists the endpoints of one environment, a page at a time: where files come from and go to (SFTP, FTP, webhook, mailbox, folder), with their ids, names, kinds, partner (none for the ERP's) and whether they are enabled. Use it to find the id a flow or another tool needs. It does not give the settings: get_endpoint does.",
    input: {
      environment,
      text: searched("Only those with this in their name.", "sftp"),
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
      const page = pageOf(
        found,
        input,
        say`endpoints in ${input.environment}`,
        ({ settings: _, createdAt: __, environment: ___, ...endpoint }) => endpoint,
      );
      return result(page.said, { items: page.items });
    },
  });

  tools.read({
    name: "get_endpoint",
    title: "Read an endpoint",
    description:
      "Gives one endpoint of an environment with its settings, and the names of its secrets that are stored, with when each was set: never a value, which nobody can read back; an address is given without its path. In parts from `start` when it is long. Use it before changing an endpoint, or to see why a connection fails (a secret the settings name and nobody stored).",
    input: {
      environment,
      id: itemId("The id of the endpoint, from list_endpoints."),
      start: startInput,
    },
    run: async (input, api) => {
      const { items } = await api.listEndpoints({ params: { environment: input.environment } });
      const endpoint = items.find((known) => known.id === input.id);
      if (endpoint === undefined) {
        return notThere(say`endpoint ${input.id} in ${input.environment}`, "list_endpoints");
      }
      const secrets = await api.listEndpointSecrets({
        params: { environment: input.environment, id: input.id },
      });
      return inParts(
        say`Endpoint ${endpoint.id} of ${endpoint.environment}`,
        json({ ...shownEndpoint(endpoint), storedSecrets: secrets.items }),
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
      enabled: z.boolean().default(true).describe("Whether the flows may use it."),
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
          ? say`change nothing: endpoint ${same.id} of ${environment} is already as asked`
          : say`create a ${wanted.kind} endpoint in ${environment}`,
        details: wanted,
        problems: asked
          ? []
          : [
              ...(settingsProblems(wanted.settings).length > 0 ? [SETTINGS_REFUSED] : []),
              ...(hasMasked(wanted.settings) ? [UNKNOWN_ADDRESS] : []),
              ...(same === undefined ? [] : [say`endpoint ${same.id} already has this name`]),
              ...(unknown
                ? [say`there is no partner ${wanted.partnerId ?? ""} in ${environment}`]
                : []),
            ],
      };
    },
    run: async ({ environment, ...wanted }, api) => {
      const refused = settingsProblems(wanted.settings);
      if (refused.length > 0) return notGiven(refused);
      if (hasMasked(wanted.settings)) return notSaved();
      const params = { environment };
      try {
        const endpoint = await api.createEndpoint({ params, body: wanted });
        return result(say`Created endpoint ${endpoint.id} in ${environment}.`);
      } catch (error) {
        if (!isConflict(error)) throw error;
        const { items } = await api.listEndpoints({ params });
        const same = items.find((endpoint) => endpoint.name === wanted.name);
        if (same === undefined || Object.keys(changesOf(same, wanted)).length > 0) throw error;
        return result(
          say`Endpoint ${same.id} of ${environment} is already as asked: nothing was changed.`,
        );
      }
    },
  });

  tools.action({
    name: "update_endpoint",
    title: "Change an endpoint in test",
    description:
      "Changes an endpoint of a test environment: its name, its settings, whether it is enabled. Use it when test_endpoint or a delivery fails for what the endpoint says. What is not given stays as it is; `settings`, when given, replaces all of them: read them with get_endpoint first and give them whole, an address as you read it to keep it. An endpoint whose secrets are named by a variable or a file (`env`, `file`) has its settings changed by a person. Check it with test_endpoint afterwards.",
    input: {
      environment: testEnvironment,
      id: itemId("The id of the endpoint, from list_endpoints."),
      name: name.optional(),
      settings: settings.optional(),
      enabled: z.boolean().optional().describe("Whether the flows may use it."),
    },
    role: "admin",
    destructive: true,
    idempotent: true,
    plan: async ({ environment, id, ...patch }, api) => {
      const { items } = await api.listEndpoints({ params: { environment } });
      const endpoint = items.find((known) => known.id === id);
      if (endpoint === undefined) {
        return {
          would: say`change endpoint ${id}`,
          problems: [say`there is no endpoint ${id} in ${environment}`],
        };
      }
      const settings =
        patch.settings === undefined
          ? undefined
          : unmaskedSettings(patch.settings, endpoint.settings);
      const changes = changesOf(endpoint, { ...patch, settings });
      if (changes["settings"] !== undefined && settings !== undefined) {
        changes["settings"] = {
          from: maskedSettings(endpoint.settings),
          to: maskedSettings(settings),
        };
      }
      return {
        would: say`change ${namesOf(changes)} of endpoint ${id} in ${environment}`,
        details: changes,
        problems: [
          ...items
            .filter((other) => other.id !== id && other.name === patch.name)
            .map((other) => say`endpoint ${other.id} already has this name`),
          ...(settingsProblems(patch.settings).length > 0 ? [SETTINGS_REFUSED] : []),
          ...(hasMasked(settings) ? [UNKNOWN_ADDRESS] : []),
        ],
      };
    },
    run: async ({ environment, id, ...asked }, api) => {
      let patch = asked;
      if (asked.settings !== undefined && hasMasked(asked.settings)) {
        const { items } = await api.listEndpoints({ params: { environment } });
        const saved = items.find((known) => known.id === id);
        if (saved === undefined) {
          return notThere(say`endpoint ${id} in ${environment}`, "list_endpoints");
        }
        const settings = unmaskedSettings(asked.settings, saved.settings);
        if (hasMasked(settings)) return notSaved();
        patch = { ...asked, settings };
      }
      const body = given(patch);
      const names = Object.keys(body);
      if (names.length === 0) {
        return refusal(
          "INVALID_ARGUMENTS",
          say`There is nothing to change.`,
          say`Give name, settings or enabled.`,
        );
      }
      const refused = settingsProblems(patch.settings);
      if (refused.length > 0) return notGiven(refused);
      const endpoint = await api.updateEndpoint({
        params: { environment, id },
        body: body as Parameters<typeof api.updateEndpoint>[0]["body"],
      });
      return result(say`Endpoint ${id} of ${environment} is changed (${listed(names)}).`, {
        value: shownEndpoint(endpoint),
        max: SHOWN,
      });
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
        would: say`connect to endpoint ${input.id} of ${input.environment}${input.write ? say` and write a temporary file there` : NOTHING}`,
        problems:
          endpoint === undefined
            ? [say`there is no endpoint ${input.id} in ${input.environment}`]
            : TESTABLE.includes(endpoint.kind)
              ? []
              : [say`an endpoint of kind ${endpoint.kind} cannot be tested`],
      };
    },
    run: async (input, api) => {
      const test = await api.testEndpoint({
        params: { environment: input.environment, id: input.id },
        ...(input.write ? { query: { write: "true" } } : {}),
      });
      const failed = test.steps.find((step) => !step.ok);
      const where =
        failed === undefined
          ? NOTHING
          : say`: the test stopped at ${failed.step}${failed.code === undefined ? NOTHING : say` (${failed.code})`}`;
      const verdict = test.ok ? say`Every step passed` : say`The connection does not work${where}`;
      return result(say`${verdict}, in ${test.durationMs} ms.`, { items: test.steps });
    },
  });
}
