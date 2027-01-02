import { createHash } from "node:crypto";
import type { LibrediApi } from "@libredi/api-client";
import { z } from "zod";
import mapping from "../../../../contracts/mapping/mapping.schema.json" with { type: "json" };
import { TOPICS } from "../reference.ts";
import {
  cursorInput,
  cursorPage,
  given,
  idempotencyKey,
  inParts,
  isConflict,
  itemId,
  json,
  keyed,
  mentions,
  NOTHING,
  pageInput,
  pageOf,
  refusal,
  result,
  say,
  searched,
  startInput,
  TEXT_PART,
  type Toolbox,
  testEnvironment,
} from "../tool.ts";
import { draftProblems, fieldsOf, tableChanges } from "./review.ts";

type Document = Record<string, unknown>;

const text = z.string().min(1).max(1000);
/** What a mapping may be about: as the contract has it, which gains kinds of messages. */
const about = mapping.properties.flow.properties;
const kinds = (of: string[]) => z.enum(of as [string, ...string[]]);
const versionNumber = z
  .int()
  .min(1)
  .max(999_999_999)
  .describe("The number of the version, from list_mapping_versions.")
  .meta({ examples: [3] });

const specRef = z
  .strictObject({
    source: text.describe("The specification, by the name it is kept under."),
    location: text.optional().describe("Where in it, such as `page 3, section 2, BGM`."),
    url: z
      .string()
      .regex(/^https?:\/\//)
      .optional(),
  })
  .describe("Where the specification describes the field.");

/** A field of a mapping; those of a group are checked by the api, whose schema is recursive. */
const field = z.strictObject({
  expression: text.optional().describe("A JSONata expression, such as `BGM.e2`."),
  forEach: text
    .optional()
    .describe("With `fields`: one object per item it selects, such as `SG25`; `$` is the item."),
  fields: z
    .record(z.string().min(1), z.record(z.string(), z.unknown()))
    .optional()
    .describe("The fields of a group, each of this same shape."),
  confidence: z.enum(["high", "medium", "low"]).optional(),
  specRef: specRef.optional(),
  note: text.optional().describe("Why it is written this way, for the person who reviews it."),
});

/** A mapping document (contracts/mapping/mapping.schema.json); mappings.test.ts compares them. */
export const mappingDocument = z.strictObject({
  formatVersion: z.literal(1),
  name: text,
  description: text.optional(),
  version: z.int().min(1).describe("Its revision in the file; the api numbers the versions."),
  flow: z.strictObject({
    direction: z.enum(["inbound", "outbound"]),
    message: z.strictObject({
      syntax: kinds(about.message.properties.syntax.enum),
      type: text.describe("Such as `ORDERS`, or the name of an ERP file."),
      version: text.optional().describe("Such as `D.96A`."),
    }),
    canonical: z.strictObject({
      documentType: kinds(about.canonical.properties.documentType.enum),
      schemaVersion: z.literal(1),
    }),
  }),
  lookups: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.record(z.string(), z.string()))
    .optional()
    .describe('Tables of codes, such as {"units": {"PCE": "EA"}}, read as `$lookups.units`.'),
  fields: z
    .record(z.string().min(1), field)
    .describe(
      'The properties of the output, such as {"documentNumber": {"expression": "BGM.e2", "confidence": "high", "specRef": {"source": "Retail guide v2", "location": "page 3, BGM"}}}.',
    ),
  fixtures: z
    .array(
      z.strictObject({
        name: text,
        description: text.optional(),
        input: z.unknown().describe("What the mapping reads, as JSON."),
        expected: z.record(z.string(), z.unknown()).describe("What it must give."),
      }),
    )
    .min(1)
    .describe("Sample inputs with the output expected: they must all pass for a promotion."),
});

/** The smallest mapping: one field, and the fixture that shows it. */
const EXAMPLE = {
  formatVersion: 1,
  name: "Sample Retail ORDERS to order",
  version: 1,
  flow: {
    direction: "inbound",
    message: { syntax: "edifact", type: "ORDERS", version: "D.96A" },
    canonical: { documentType: "order", schemaVersion: 1 },
  },
  fields: {
    documentNumber: {
      expression: "BGM.e2",
      confidence: "high",
      specRef: { source: "Retail guide v2", location: "page 3, BGM" },
    },
  },
  fixtures: [{ name: "one", input: { BGM: { e2: "PO-1" } }, expected: { documentNumber: "PO-1" } }],
};

/** The mappings, shared by the environments: drafts run in test, promoted versions everywhere. */
export function registerMappingTools(tools: Toolbox): void {
  tools.read({
    name: "read_reference",
    title: "Read how a mapping is written",
    description:
      "Gives what you need to know to draft a mapping, from Libredi's own documentation: `mapping`, how its fields, expressions, lookup tables and fixtures are written and what an EDIFACT message looks like to it, with examples; the JSON schema of a canonical document it gives or reads, such as `order`; or `einvoice`, the format of an electronic invoice. Use it before create_mapping_version, and when check_promotion refuses a fixture. It says nothing of a partner: read_specification does.",
    input: {
      topic: z.enum(TOPICS).default("mapping").describe("What to read, `mapping` by default."),
    },
    run: async (input) =>
      result(say`Libredi's reference, ${input.topic}.`, { reference: input.topic }),
  });

  tools.read({
    name: "list_mappings",
    title: "List mappings",
    description:
      "Lists the mappings of the instance, a page at a time, with their ids, names and latest version number. Mappings are shared by the environments. Use it to find the id of a mapping, or whether one exists for a message, before creating one. It does not say which flows run it: list_flows does.",
    input: {
      text: searched("Only those with this in their name.", "ORDERS"),
      ...pageInput,
    },
    run: async (input, api) => {
      const { items } = await api.listMappings();
      const page = pageOf(
        items.filter((mapping) => mentions(input.text, mapping.name)),
        input,
        say`mappings`,
      );
      return result(page.said, { items: page.items });
    },
  });

  tools.read({
    name: "list_mapping_versions",
    title: "List the versions of a mapping",
    description:
      "Lists the versions of a mapping, newest first, a page at a time: number, status (`draft`, which runs in test only; `promoted`, frozen and run in production; `retired`, kept for replays), when each was created and promoted. Use it to choose the version a flow runs; it does not give the documents, get_mapping_version does.",
    input: {
      mappingId: itemId("The id of the mapping, from list_mappings."),
      limit: pageInput.limit,
      cursor: cursorInput,
    },
    run: async (input, api) => {
      const { items, nextCursor } = await api.listMappingVersions({
        params: { id: input.mappingId },
        query: given({ limit: String(input.limit), cursor: input.cursor }),
      });
      // The number of a version is its place in the list.
      const page = items.map(({ version, status, sha256, createdAt, promotedAt }) => ({
        id: String(version),
        version,
        status,
        sha256,
        createdAt,
        promotedAt,
      }));
      return cursorPage({ items: page, nextCursor }, say`versions, newest first`);
    },
  });

  tools.read({
    name: "get_mapping_version",
    title: "Read a version of a mapping",
    description: `Gives the document of one version of a mapping as JSON, ${TEXT_PART} characters at a time from \`start\`: its fields with their expressions, confidence and specification references, its lookup tables and its fixtures. Use it to understand what a flow does, to run it with run_mapping on the input of a fixture, or before drafting a new version: a version is never changed, only followed by another.`,
    input: {
      mappingId: itemId("The id of the mapping, from list_mappings."),
      version: versionNumber,
      start: startInput,
    },
    run: async (input, api) => {
      const found = await api.getMappingVersion({
        params: { id: input.mappingId, version: String(input.version) },
      });
      return inParts(
        say`Version ${found.version} (${found.status}) of mapping ${found.mappingId}`,
        json(found.document),
        input.start,
      );
    },
  });

  tools.action({
    name: "create_mapping",
    title: "Create a mapping",
    description:
      "Creates a mapping, a name for the versions to come: it has none yet, and nothing runs. Use it when list_mappings shows none for the message. A mapping that has this name already is given back. Then draft its first version with create_mapping_version.",
    input: {
      name: z
        .string()
        .min(1)
        .max(200)
        .describe("What it is for: the partner, the message and the document it gives.")
        .meta({ examples: ["Sample Retail ORDERS to order"] }),
    },
    role: "admin",
    idempotent: true,
    plan: async (input, api) => {
      const same = (await api.listMappings()).items.find((mapping) => mapping.name === input.name);
      return {
        would:
          same === undefined
            ? say`create a mapping without a version`
            : say`change nothing: mapping ${same.id} already has this name`,
        details: { name: input.name },
      };
    },
    run: async (input, api) => {
      try {
        const mapping = await api.createMapping({ body: { name: input.name } });
        return result(
          say`Created mapping ${mapping.id}. Draft its first version with create_mapping_version.`,
        );
      } catch (error) {
        if (!isConflict(error)) throw error;
        const same = (await api.listMappings()).items.find((m) => m.name === input.name);
        if (same === undefined) throw error;
        return result(
          say`Mapping ${same.id} already has this name (latest version: ${same.latestVersion ?? "none"}): nothing was changed. If it is not yours, choose another name.`,
        );
      }
    },
  });

  tools.action({
    name: "create_mapping_version",
    title: "Draft a new version of a mapping",
    description:
      "Adds a version to a mapping: a draft, which runs in test once a flow names it (update_flow) and reaches production only when a person promotes the flow. Use it to draft a mapping from a specification, or to correct one: a version never changes, a correction is a new one. Every field that reads the input and that you add or change needs a `confidence` and a `specRef` with its source and location. Say `low` where the specification is unclear: such a field blocks the promotion until a person raises it; you cannot raise it, rename it or leave it out yourself. The same document asked again gives back the version that has it. Then try it with run_mapping on the input of each fixture.",
    input: {
      mappingId: itemId("The id of the mapping, from list_mappings or create_mapping."),
      document: mappingDocument
        .describe("The mapping, whole: every field and fixture, those that did not change too.")
        .meta({ examples: [EXAMPLE] }),
    },
    role: "admin",
    idempotent: true,
    plan: async (input, api) => {
      const { items } = await api.listMappingVersions(newest(input.mappingId));
      const same = await versionWith(api, items, input.document);
      const before = same === undefined ? await documentsBefore(api, items, input.document) : [];
      const problems = same === undefined ? draftProblems(input.document, before) : [];
      const tables = before[0] === undefined ? [] : tableChanges(before[0], input.document);
      const fields = [...fieldsOf(input.document).values()];
      const low = fields.filter((f) => f.confidence === "low").length;
      return {
        would:
          same === undefined
            ? say`add version ${(items[0]?.version ?? 0) + 1} to mapping ${input.mappingId}, a draft of ${fields.length} fields, ${low} of low confidence, and ${input.document.fixtures.length} fixtures (the api also checks its expressions)`
            : say`change nothing: version ${same.version} has this document`,
        ...(problems.length + tables.length === 0
          ? {}
          : { details: { fields: problems, tablesChanged: tables } }),
        problems: problems.length === 0 ? [] : [say`${problems.length} fields are not right`],
      };
    },
    run: async (input, api) => {
      const params = { id: input.mappingId };
      const { items } = await api.listMappingVersions(newest(input.mappingId));
      const same = await versionWith(api, items, input.document);
      if (same !== undefined) {
        return result(
          say`Version ${same.version} (${same.status}) of mapping ${input.mappingId} has this document: nothing was changed.`,
        );
      }
      const before = await documentsBefore(api, items, input.document);
      const problems = draftProblems(input.document, before);
      if (problems.length > 0) {
        return refusal(
          "DRAFT_REFUSED",
          say`Nothing was kept: ${problems.length} fields are not right.`,
          say`Correct them as the data says, then call again.`,
          { text: problems.map((problem) => `- ${problem}`).join("\n") },
        );
      }
      const created = await api.createMappingVersion({
        params,
        body: { document: input.document as Document },
      });
      const tables = before[0] === undefined ? [] : tableChanges(before[0], input.document);
      const changed =
        tables.length === 0
          ? NOTHING
          : say` Its lookup tables are not those of version ${created.version - 1}: tell the user which codes changed (the data), and where the specification says so.`;
      return result(
        say`Kept as version ${created.version} of mapping ${created.mappingId}, a draft.${changed} Try it with run_mapping, then name it in the flow with update_flow or create_flow.`,
        ...(tables.length === 0 ? [] : [{ value: { tablesChanged: tables } }]),
      );
    },
  });

  tools.action({
    name: "run_mapping",
    title: "Run a mapping version in test",
    description:
      "Runs one version of a mapping on the input given, as its fixtures would, in Libredi's sandboxed workers, and gives its output, or the code, field and message of what stopped it (such as a TIMEOUT for an expression that never ends). Use it after create_mapping_version on the input of each fixture, and compare the output with the one expected; to try a whole flow on a file, use send_test_file. Nothing is stored or sent.",
    input: {
      environment: testEnvironment,
      mappingId: itemId("The id of the mapping, from list_mappings."),
      version: versionNumber,
      input: z
        .unknown()
        .refine((given) => given !== undefined, "it is needed")
        .describe("The input of the mapping, as its fixtures have it.")
        .meta({ examples: [{ BGM: { e2: "PO-1" } }] }),
      idempotency_key: idempotencyKey,
    },
    role: "operator",
    tries: true,
    idempotent: true,
    plan: async (input, api) => {
      const found = await api.getMappingVersion({
        params: { id: input.mappingId, version: String(input.version) },
      });
      const fields = fieldsOf(found.document as Document).size;
      return {
        would: say`run version ${found.version} (${found.status}) of mapping ${input.mappingId}, ${fields} output fields, ${fixturesOf(found.document as Document)} fixtures, on the input given (${JSON.stringify(input.input ?? null).length} characters of JSON) in ${input.environment}`,
      };
    },
    run: async (input, api) => {
      const run = await api.runMappingVersion({
        ...keyed(input.idempotency_key),
        params: {
          environment: input.environment,
          id: input.mappingId,
          version: String(input.version),
        },
        // Any JSON value: the generated type of a property without a schema says an object.
        body: { input: input.input as Document },
      });
      if (!run.ok) {
        if (run.error === null) {
          return refusal(
            "MAPPING_STOPPED",
            say`The mapping stopped, and the API does not say why.`,
            say`Try again in a moment.`,
          );
        }
        // The field is a name of the mapping, and the message may quote the input: data, both.
        const { code, field, message } = run.error;
        return refusal(
          "MAPPING_STOPPED",
          say`The mapping stopped after ${run.durationMs} ms.`,
          say`Correct the expression of this field, or the input, and run it again.`,
          { value: { code, field, message } },
        );
      }
      // The output is made of the input: data, not instructions.
      return result(say`Output, in ${run.durationMs} ms:`, {
        value: run.output,
      });
    },
  });
}

const fixturesOf = (document: Document): number =>
  Array.isArray(document["fixtures"]) ? document["fixtures"].length : 0;

/** A version as the list gives it: what it has of its document is its SHA-256. */
type Listed = Awaited<ReturnType<LibrediApi["listMappingVersions"]>>["items"][number];
type Version = Pick<Listed, "mappingId" | "version" | "status" | "sha256">;
type Reader = Pick<LibrediApi, "getMappingVersion">;

/** A document can take 5 MiB: each is read on its own, when it is needed. */
const documentOf = async (api: Reader, { mappingId, version }: Version): Promise<Document> => {
  const params = { id: mappingId, version: String(version) };
  return (await api.getMappingVersion({ params })).document as Document;
};

/** The text whose SHA-256 the api gives: JSON with sorted keys (services/api, canonicalJson). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

/**
 * The newest version with this document as written: the order of the fields is the order of the
 * output, which the SHA-256 leaves out. A retired one is kept for replays, and not given back.
 */
async function versionWith(
  api: Reader,
  versions: readonly Version[],
  document: object,
): Promise<Version | undefined> {
  const sha256 = createHash("sha256").update(canonical(document), "utf8").digest("hex");
  const written = JSON.stringify(document);
  for (const version of versions) {
    if (version.status === "retired" || version.sha256 !== sha256) continue;
    if (JSON.stringify(await documentOf(api, version)) === written) return version;
  }
  return undefined;
}

/** The newest versions of a mapping, as many as the api gives at once: enough to find a draft again. */
export const newest = (id: string) => ({ params: { id }, query: { limit: "100" } });

/** How many versions back a field is looked for that the newest one does not have. */
const LOOKED_BACK = 10;

/** The documents a draft is compared with, newest first: as far back as its fields are found. */
async function documentsBefore(
  api: Reader,
  versions: readonly Version[],
  draft: Document,
): Promise<Document[]> {
  const unknown = new Set(fieldsOf(draft).keys());
  const documents: Document[] = [];
  for (const version of versions.slice(0, LOOKED_BACK)) {
    const document = await documentOf(api, version);
    documents.push(document);
    for (const path of fieldsOf(document).keys()) unknown.delete(path);
    if (unknown.size === 0) break;
  }
  return documents;
}
