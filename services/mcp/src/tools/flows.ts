import type { LibrediApi } from "@libredi/api-client";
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
  type Said,
  SLOW_API_TIMEOUT_MS,
  say,
  searched,
  startInput,
  type Toolbox,
  testEnvironment,
} from "../tool.ts";
import { type Chained, chainOf, missingVersions, present, type Reader } from "./chain.ts";
import { FORMAT_EXAMPLE, flowSettings, sameSettings, unknownSettings } from "./flow-settings.ts";
import { newest } from "./mappings.ts";
import { doubtsCopied, doubtsLost, type Step, tableChanges } from "./review.ts";

type FlowBody = Parameters<LibrediApi["createFlow"]>[0]["body"];
type FlowPatch = Parameters<LibrediApi["updateFlow"]>[0]["body"];

const name = z
  .string()
  .min(1)
  .max(200)
  .describe("Its name, for people.")
  .meta({ examples: ["Sample Retail orders"] });
const endpointId = (what: string) =>
  z
    .string()
    .min(1)
    .max(64)
    .nullable()
    .describe(what)
    .meta({ examples: ["12"] });
const chain = z
  .array(
    z.strictObject({
      mappingId: z.string().min(1).max(64),
      version: z.int().min(1).max(999_999_999),
    }),
  )
  .max(10)
  .describe(
    "The mapping versions it runs, in order: inbound, the partner mapping first; outbound, last.",
  )
  .meta({ examples: [[{ mappingId: "12", version: 3 }]] });

const fields = {
  name,
  sourceEndpointId: endpointId("The id of the endpoint its files come from."),
  destinationEndpointId: endpointId(
    "The id of the endpoint the worker delivers to, which every flow needs: the ERP's for an inbound flow, the partner's for an outbound one.",
  ),
  validation: z
    .enum(["strict", "lenient"])
    .describe("Recorded with the flow; today a file with an error is refused with either."),
  acknowledgement: z
    .enum(["none", "contrl"])
    .describe("`contrl`: answer the partner; then name settings.acknowledgements.endpoint."),
  settings: flowSettings
    .describe("The format of the ERP file, and what else the flow needs.")
    .meta({ examples: [{ format: FORMAT_EXAMPLE }] }),
  enabled: z.boolean().describe("Whether it takes messages."),
};

/** Failed fixtures of a promotion's report, and differences of each, given at most. */
const DIFFERENCES = 20;

/** The flows of an environment, and whether one is ready for a person to promote. */
export function registerFlowTools(tools: Toolbox): void {
  tools.read({
    name: "list_flows",
    title: "List flows",
    description:
      "Lists the flows of one environment, a page at a time: partner, direction, message type and version, endpoints, validation, acknowledgement, and the mapping versions they run; not their settings, which get_flow gives. Use it to find a flow's id, or which mapping versions run. Flows reach production by promotion from test only.",
    input: {
      environment,
      text: searched("Only those with this in their name or message type.", "ORDERS"),
      partnerId: itemId("Only the flows of this partner.").optional(),
      ...pageInput,
    },
    run: async (input, api) => {
      const { items } = await api.listFlows({ params: { environment: input.environment } });
      const found = items.filter(
        (flow) =>
          mentions(input.text, flow.name, flow.messageType) &&
          (input.partnerId === undefined || flow.partnerId === input.partnerId),
      );
      const page = pageOf(
        found,
        input,
        say`flows in ${input.environment}`,
        ({ settings: _, createdAt: __, environment: ___, ...flow }) => flow,
      );
      return result(page.said, { items: page.items });
    },
  });

  tools.read({
    name: "get_flow",
    title: "Read a flow",
    description:
      "Gives one flow of an environment whole, its settings included: the format of the ERP file, the envelope of its interchanges, the expected parties; in parts from `start` when it is long. Use it before changing a flow, or to take the ERP format of a flow that works for a new one; to see only what runs, list_flows is enough.",
    input: { environment, id: itemId("The id of the flow, from list_flows."), start: startInput },
    run: async (input, api) => {
      const { items } = await api.listFlows({ params: { environment: input.environment } });
      const flow = items.find((known) => known.id === input.id);
      return flow === undefined
        ? notThere(say`flow ${input.id} in ${input.environment}`, "list_flows")
        : inParts(say`Flow ${flow.id} of ${flow.environment}`, json(flow), input.start);
    },
  });

  tools.action({
    name: "create_flow",
    title: "Create a flow in test",
    description:
      "Creates a flow in a test environment: which messages of a partner it takes (direction, type, version), the mapping versions it runs, the endpoints, and the format of the ERP file in `settings.format`. Use it once the partner, its endpoints and a mapping version exist (create_partner, create_endpoint, create_mapping_version). Only one flow handles a message of a partner: if there is one, change it with update_flow. The same flow asked again is given back. Try it with send_test_file, then check_promotion; a person promotes it.",
    input: {
      environment: testEnvironment,
      partnerId: itemId("The id of its partner, from list_partners."),
      direction: z
        .enum(["inbound", "outbound"])
        .describe("`inbound`: from the partner to the ERP; `outbound`: the other way."),
      messageType: z
        .string()
        .regex(/^[A-Z0-9]{1,6}$/)
        .describe("The type of its message (UNH 0065).")
        .meta({ examples: ["ORDERS"] }),
      messageVersion: z
        .string()
        .min(1)
        .max(17)
        .describe("Its directory, version and release (UNH 0052 and 0054).")
        .meta({ examples: ["D.96A"] }),
      associationCode: z.string().max(35).default("").describe("UNH 0057, such as `EAN008`."),
      name: fields.name,
      sourceEndpointId: fields.sourceEndpointId.default(null),
      destinationEndpointId: fields.destinationEndpointId.default(null),
      validation: fields.validation.default("strict"),
      acknowledgement: fields.acknowledgement.default("none"),
      settings: fields.settings.default({}),
      enabled: fields.enabled.default(true),
      mappings: chain,
    },
    role: "admin",
    idempotent: true,
    plan: async ({ environment, ...wanted }, api) => {
      const params = { environment };
      const [flows, partners, endpoints] = await Promise.all([
        api.listFlows({ params }),
        api.listPartners({ params }),
        api.listEndpoints({ params }),
      ]);
      const same = flows.items.find((flow) => sameMessage(flow, wanted));
      const asked = same !== undefined && Object.keys(changesOf(same, wanted)).length === 0;
      const steps = asked ? [] : await chainOf(wanted.mappings, api);
      const lost = asked ? [] : await doubtsOfNew(flows.items, wanted, steps, api);
      return {
        would: asked
          ? say`change nothing: flow ${same.id} of ${environment} is already as asked`
          : say`create an ${wanted.direction} flow for ${wanted.messageType} ${wanted.messageVersion} in ${environment}${wanted.settings.format === undefined ? say`, without the ERP format its messages need (settings.format)` : NOTHING}${settingsNote(wanted.settings)[0]}`,
        ...(lost.length === 0 ? {} : { details: lost }),
        problems: asked
          ? []
          : [
              ...(partners.items.some((partner) => partner.id === wanted.partnerId)
                ? []
                : [say`there is no partner ${wanted.partnerId} in ${environment}`]),
              ...unknownEndpoints(
                [wanted.sourceEndpointId, wanted.destinationEndpointId],
                endpoints,
              ),
              ...(same === undefined
                ? []
                : [say`flow ${same.id} already handles this message: change it with update_flow`]),
              ...missingVersions(wanted.mappings, steps),
              ...(lost.length === 0 ? [] : [say`it loses ${lost.length} ${DOUBTS}`]),
            ],
      };
    },
    run: async ({ environment, ...wanted }, api) => {
      const params = { environment };
      const { items: flows } = await api.listFlows({ params });
      // Asked again, it is given back: there is nothing to compare.
      const lost = flows.some((flow) => sameMessage(flow, wanted))
        ? []
        : await doubtsOfNew(flows, wanted, await chainOf(wanted.mappings, api), api);
      if (lost.length > 0) {
        return doubtsRefused(
          lost,
          say`Draft a version where these fields are low (create_mapping_version), and give that one.`,
        );
      }
      try {
        const flow = await api.createFlow({ params, body: wanted as unknown as FlowBody });
        const [note, data] = settingsNote(wanted.settings);
        return result(
          say`Created flow ${flow.id} in ${environment}.${note} Try it with send_test_file, then check_promotion.`,
          ...data,
        );
      } catch (error) {
        if (!isConflict(error)) throw error;
        const { items } = await api.listFlows({ params });
        const same = items.find((flow) => sameMessage(flow, wanted));
        if (same === undefined || Object.keys(changesOf(same, wanted)).length > 0) throw error;
        return result(
          say`Flow ${same.id} of ${environment} is already as asked: nothing was changed.`,
        );
      }
    },
  });

  tools.action({
    name: "update_flow",
    title: "Change a flow in test",
    description:
      "Changes a flow of a test environment: the mapping versions it runs, its endpoints, validation, acknowledgement, settings, name, whether it is enabled. Use it to run a new mapping version, from the next message on: a version of the mapping it runs, not of another, when that one has fields of low confidence, which a person alone leaves behind. What is not given stays as it is; `settings` and `mappings`, when given, replace all of theirs: read them with get_flow first. Production is not changed: a person promotes the flow.",
    input: {
      environment: testEnvironment,
      id: itemId("The id of the flow, from list_flows."),
      name: fields.name.optional(),
      sourceEndpointId: fields.sourceEndpointId.optional(),
      destinationEndpointId: fields.destinationEndpointId.optional(),
      validation: fields.validation.optional(),
      acknowledgement: fields.acknowledgement.optional(),
      settings: sameSettings
        .optional()
        .describe("The settings whole, as create_flow takes them: read them with get_flow first.")
        .meta({ examples: [{ format: FORMAT_EXAMPLE }] }),
      enabled: fields.enabled.optional(),
      mappings: chain.optional(),
    },
    role: "admin",
    destructive: true,
    idempotent: true,
    plan: async ({ environment, id, ...patch }, api) => {
      const params = { environment };
      const [{ items }, known] = await Promise.all([
        api.listFlows({ params }),
        api.listEndpoints({ params }),
      ]);
      const flow = items.find((one) => one.id === id);
      if (flow === undefined) {
        return {
          would: say`change flow ${id}`,
          problems: [say`there is no flow ${id} in ${environment}`],
        };
      }
      const changes = changesOf(flow, patch);
      const wanted = patch.mappings ?? [];
      const steps = await chainOf(wanted, api);
      const lost =
        patch.mappings === undefined
          ? []
          : doubtsLost(present(await chainOf(flow.mappings, api)), present(steps));
      return {
        would: say`change ${namesOf(changes)} of flow ${id} in ${environment}${settingsNote(patch.settings)[0]}`,
        details: lost.length === 0 ? changes : { ...changes, lowConfidenceLost: lost },
        problems: [
          ...missingVersions(wanted, steps),
          ...unknownEndpoints([patch.sourceEndpointId, patch.destinationEndpointId], known),
          ...(lost.length === 0 ? [] : [say`it loses ${lost.length} ${DOUBTS}`]),
        ],
      };
    },
    run: async ({ environment, id, ...patch }, api) => {
      const body = given(patch);
      const names = Object.keys(body);
      if (names.length === 0) {
        return refusal(
          "INVALID_ARGUMENTS",
          say`There is nothing to change.`,
          say`Give a field of the flow, such as mappings.`,
        );
      }
      if (patch.mappings !== undefined) {
        const { items } = await api.listFlows({ params: { environment } });
        const now = items.find((known) => known.id === id);
        if (now === undefined) return notThere(say`flow ${id} in ${environment}`, "list_flows");
        const [runs, wanted] = [
          await chainOf(now.mappings, api),
          await chainOf(patch.mappings, api),
        ];
        const lost = doubtsLost(present(runs), present(wanted));
        if (lost.length > 0) {
          return doubtsRefused(
            lost,
            say`Draft the next version of the mapping the flow runs (create_mapping_version), these fields still low.`,
          );
        }
      }
      const flow = await api.updateFlow({
        params: { environment, id },
        body: body as unknown as FlowPatch,
      });
      const [note] = settingsNote(patch.settings);
      return result(say`Flow ${id} of ${environment} is changed (${listed(names)}).${note}`, {
        value: { ...flow, settings: Object.keys(flow.settings) },
      });
    },
  });

  tools.read({
    name: "check_promotion",
    title: "Check whether a flow can be promoted",
    description:
      "Runs the checks of a promotion on a flow of test, and changes nothing: the fixtures of its mapping versions, the fields of low confidence, the endpoints and the partner production needs; it also gives the codes of the lookup tables that changed since the version last promoted, which no field shows. Use it when the flow works in test, then tell the user it is ready and what you drafted: the promotion itself is a person's decision, in the console (Flows, Review and promote), and no tool makes it. The token needs the admin role, with production too, which the checks read.",
    input: {
      environment: testEnvironment,
      id: itemId("The id of the flow in test, from list_flows."),
    },
    run: async (input, api) => {
      const report = await api.checkFlowPromotion(
        { params: { environment: input.environment, id: input.id } },
        { timeoutMs: SLOW_API_TIMEOUT_MS },
      );
      const mappings = report.mappings.map((mapping) => ({
        mappingId: mapping.mappingId,
        name: mapping.name,
        version: mapping.version,
        fixturesPassed: mapping.fixtures.filter((fixture) => fixture.passed).length,
        fixturesFailed: mapping.fixtures.filter((fixture) => !fixture.passed).length,
        // Enough to correct the mapping; the counts say what is not here.
        failures: mapping.fixtures
          .filter((fixture) => !fixture.passed)
          .slice(0, DIFFERENCES)
          .map((fixture) => ({
            name: fixture.name,
            error: fixture.error,
            differencesFound: fixture.differences.length,
            differences: fixture.differences.slice(0, DIFFERENCES),
          })),
        lowConfidence: mapping.lowConfidence,
      }));
      const value = {
        problems: report.problems,
        mappings,
        tablesChanged: await tablesSincePromotion(report.mappings, api),
      };
      const tables =
        value.tablesChanged.length === 0
          ? NOTHING
          : say` Codes of its lookup tables changed (tablesChanged): tell the user which, no field shows them.`;
      if (report.passed) {
        return result(
          say`Ready: a person can promote it in the console (Flows, Review and promote). Nothing was promoted.${tables}`,
          { value },
        );
      }
      const low = report.mappings.some((mapping) => mapping.lowConfidence.length > 0)
        ? say` A person reviews the fields of low confidence and raises them: not you.`
        : NOTHING;
      return result(
        say`Not ready.${low}${tables} At most ${DIFFERENCES} failures of a mapping are given, and ${DIFFERENCES} differences of each.`,
        { value },
      );
    },
  });
}

/** Whether two flows take the same message of the same partner: an environment has one of them. */
const sameMessage = (a: MessageOf, b: MessageOf) =>
  a.partnerId === b.partnerId &&
  a.direction === b.direction &&
  a.messageType === b.messageType &&
  a.messageVersion === b.messageVersion &&
  a.associationCode === b.associationCode;

interface MessageOf {
  readonly partnerId: string;
  readonly direction: string;
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode: string;
}

/** What is said of settings this server does not know: kept as they are, whether right or not. */
function settingsNote(
  settings: Readonly<Record<string, unknown>> | undefined,
): [Said, { value: unknown }[]] {
  const unknown = unknownSettings(settings);
  return unknown.length === 0
    ? [NOTHING, []]
    : [
        say` This server does not know ${unknown.length} of its settings: check their names (contracts/flow).`,
        [{ value: { unknownSettings: unknown } }],
      ];
}

/** The endpoints named that the environment does not have. */
const unknownEndpoints = (
  named: readonly (string | null | undefined)[],
  { items }: { readonly items: readonly { readonly id: string }[] },
): Said[] =>
  named.flatMap((id) =>
    typeof id === "string" && !items.some((endpoint) => endpoint.id === id)
      ? [say`there is no endpoint ${id} in this environment`]
      : [],
  );

const DOUBTS = say`fields of low confidence that only a person raises`;

const doubtsRefused = (lost: readonly string[], instead: Said) =>
  refusal(
    "DRAFT_REFUSED",
    say`Nothing was changed: fields of low confidence would no longer be low, and no person has looked at them.`,
    say`${instead} If the user wants this mapping all the same, a person does it in the console.`,
    { text: lost.map((field) => `- ${field}`).join("\n") },
  );

/** Flows of a partner a new one is compared with, at most: it has one per version of a message. */
const COMPARED = 20;

/** The doubts a new flow would leave behind, of the flows of its partner for the same messages. */
async function doubtsOfNew(
  flows: readonly (MessageOf & { readonly mappings: readonly Chained[] })[],
  wanted: MessageOf,
  steps: readonly (Step | undefined)[],
  api: Reader,
): Promise<string[]> {
  const others = flows.filter(
    (flow) =>
      flow.partnerId === wanted.partnerId &&
      flow.direction === wanted.direction &&
      flow.messageType === wanted.messageType,
  );
  const chains: (Step | undefined)[] = [];
  for (const flow of others.slice(0, COMPARED)) chains.push(...(await chainOf(flow.mappings, api)));
  return doubtsCopied(present(chains), present(steps));
}

/** The codes that changed in the tables of each mapping since the version a person last promoted. */
async function tablesSincePromotion(
  mappings: readonly Chained[],
  api: Pick<LibrediApi, "getMappingVersion" | "listMappingVersions">,
): Promise<{ mappingId: string; since: number; changes: string[] }[]> {
  const changed: { mappingId: string; since: number; changes: string[] }[] = [];
  for (const { mappingId, version } of mappings) {
    const { items } = await api.listMappingVersions(newest(mappingId));
    const last = items.find((one) => one.status === "promoted" && one.version !== version);
    if (last === undefined) continue;
    const [before, after] = present(
      await chainOf(
        [
          { mappingId, version: last.version },
          { mappingId, version },
        ],
        api,
      ),
    );
    if (before === undefined || after === undefined) continue;
    const changes = tableChanges(before.document, after.document);
    if (changes.length > 0) changed.push({ mappingId, since: last.version, changes });
  }
  return changed;
}
