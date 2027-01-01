import type { LibrediApi } from "@libredi/api-client";
import { z } from "zod";
import {
  changesOf,
  environment,
  given,
  isConflict,
  itemId,
  listed,
  mentions,
  namesOf,
  pageInput,
  pageOf,
  refusal,
  result,
  type Said,
  SHOWN,
  sameValue,
  say,
  searched,
  type Toolbox,
  testEnvironment,
} from "../tool.ts";

const name = z
  .string()
  .min(1)
  .max(200)
  .describe("Its name; production finds the partner by the same name.")
  .meta({ examples: ["Sample Retail"] });

const identifiers = z
  .array(
    z.strictObject({
      scheme: z.enum(["gln", "siret", "duns", "edifact", "x12", "other"]),
      qualifier: z
        .string()
        .max(4)
        .describe("The EDIFACT qualifier, such as `14` for a GLN or `ZZ`; empty when none."),
      value: z.string().min(1).max(35),
    }),
  )
  .max(50)
  .describe(
    "How its messages name it. Give the one its interchanges have as sender (UNB), with its qualifier: without it, its files are refused.",
  )
  .meta({ examples: [[{ scheme: "gln", qualifier: "14", value: "9520000000011" }]] });

/** The partners of an environment. */
export function registerPartnerTools(tools: Toolbox): void {
  tools.read({
    name: "list_partners",
    title: "List partners",
    description:
      "Lists the trading partners of one environment, a page at a time, with their ids, their identifiers (GLN, SIRET, EDIFACT identifiers with their qualifiers) and whether they are active. Use it to find the id other tools ask for; partners are not shared: each environment has its own partners: the same partner in test and production is two partners with the same name.",
    input: {
      environment,
      text: searched("Only partners with this text in their name or an identifier.", "retail"),
      ...pageInput,
    },
    run: async (input, api) => {
      const { items } = await api.listPartners({ params: { environment: input.environment } });
      const found = items.filter((partner) =>
        mentions(input.text, partner.name, ...partner.identifiers.map((i) => i.value)),
      );
      const page = pageOf(found, input, say`partners in ${input.environment}`);
      return result(page.said, { items: page.items });
    },
  });

  tools.action({
    name: "create_partner",
    title: "Create a partner in test",
    description:
      "Creates a trading partner in a test environment, with the identifiers its messages name it by. Use it when list_partners does not show the partner: a name and an identifier belong to one partner of an environment. The same partner asked again is given back. It reaches production with the first promotion of one of its flows, which a person does.",
    input: {
      environment: testEnvironment,
      name,
      identifiers: identifiers.default([]),
    },
    role: "admin",
    idempotent: true,
    plan: async (input, api) => {
      const { items } = await api.listPartners({ params: { environment: input.environment } });
      const same = items.find((partner) => partner.name === input.name);
      const asked = same?.active === true && sameValue(same.identifiers, input.identifiers);
      return {
        would: asked
          ? say`change nothing: partner ${same.id} of ${input.environment} is already as asked`
          : say`create a partner with ${input.identifiers.length} identifiers in ${input.environment}`,
        details: { name: input.name, identifiers: input.identifiers },
        problems: asked
          ? []
          : [
              ...(same === undefined ? [] : [say`partner ${same.id} already has this name`]),
              ...identifierProblems(items, same?.id, input.identifiers),
            ],
      };
    },
    run: async (input, api) => {
      const params = { environment: input.environment };
      try {
        const partner = await api.createPartner({
          params,
          body: { name: input.name, identifiers: input.identifiers as [] },
        });
        return result(say`Created partner ${partner.id} in ${partner.environment}.`);
      } catch (error) {
        if (!isConflict(error)) throw error;
        const { items } = await api.listPartners({ params });
        const same = items.find((partner) => partner.name === input.name);
        if (same?.active !== true || !sameValue(same.identifiers, input.identifiers)) throw error;
        return result(
          say`Partner ${same.id} of ${same.environment} is already as asked: nothing was changed.`,
        );
      }
    },
  });

  tools.action({
    name: "update_partner",
    title: "Change a partner in test",
    description:
      "Changes a partner of a test environment: its name, its identifiers, whether it is active. Use it when its files are refused for their sender (SENDER_NOT_PARTNER), then replay the message with replay_messages. What is not given stays as it is; `identifiers`, when given, replaces all of them, so give the current ones too. A partner is made inactive, never deleted.",
    input: {
      environment: testEnvironment,
      id: itemId("The id of the partner, from list_partners."),
      name: name.optional(),
      active: z.boolean().optional().describe("Whether its files are taken."),
      identifiers: identifiers.optional(),
    },
    role: "admin",
    destructive: true,
    idempotent: true,
    plan: async ({ environment, id, ...patch }, api) => {
      const { items } = await api.listPartners({ params: { environment } });
      const partner = items.find((known) => known.id === id);
      if (partner === undefined) {
        return {
          would: say`change partner ${id}`,
          problems: [say`there is no partner ${id} in ${environment}`],
        };
      }
      const changes = changesOf(partner, patch);
      return {
        would: say`change ${namesOf(changes)} of partner ${id} in ${environment}`,
        details: changes,
        problems: [
          ...items
            .filter((other) => other.id !== id && other.name === patch.name)
            .map((other) => say`partner ${other.id} already has this name`),
          ...identifierProblems(items, id, patch.identifiers ?? []),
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
          say`Give name, active or identifiers.`,
        );
      }
      const partner = await api.updatePartner({
        params: { environment, id },
        body: body as Parameters<typeof api.updatePartner>[0]["body"],
      });
      return result(say`Partner ${id} of ${environment} is changed (${listed(names)}).`, {
        value: partner,
        max: SHOWN,
      });
    },
  });
}

type Identifier = z.infer<typeof identifiers>[number];
type Partner = Awaited<ReturnType<LibrediApi["listPartners"]>>["items"][number];

/**
 * Why identifiers are not ones a partner may have, as the api says it: the sender of an interchange is
 * one partner's, whatever the scheme, and an empty qualifier stands for any.
 */
function identifierProblems(
  partners: readonly Partner[],
  self: string | undefined,
  wanted: readonly Identifier[],
): Said[] {
  const keys = wanted.map((one) => JSON.stringify([one.scheme, one.qualifier, one.value]));
  const same = (a: Pick<Identifier, "qualifier" | "value">, b: typeof a) =>
    a.value === b.value &&
    (a.qualifier === b.qualifier || a.qualifier === "" || b.qualifier === "");
  return [
    ...(new Set(keys).size < keys.length ? [say`an identifier is given twice`] : []),
    ...partners
      .filter((one) => one.id !== self)
      .filter((one) => one.identifiers.some((its) => wanted.some((mine) => same(its, mine))))
      .map((one) => say`partner ${one.id} has one of these identifiers`),
  ];
}
