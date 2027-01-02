import { z } from "zod";
import canonical from "../../../../contracts/canonical/v1/common.schema.json" with { type: "json" };
import common from "../../../../contracts/erp-formats/v1/common.schema.json" with { type: "json" };
import csv from "../../../../contracts/erp-formats/v1/csv.schema.json" with { type: "json" };
import einvoice from "../../../../contracts/erp-formats/v1/einvoice.schema.json" with {
  type: "json",
};
import fixedWidth from "../../../../contracts/erp-formats/v1/fixed-width.schema.json" with {
  type: "json",
};
import json from "../../../../contracts/erp-formats/v1/json.schema.json" with { type: "json" };
import xml from "../../../../contracts/erp-formats/v1/xml.schema.json" with { type: "json" };
import flow from "../../../../contracts/flow/flow.schema.json" with { type: "json" };
import overrides from "../../../../contracts/overrides/overrides.schema.json" with { type: "json" };
import { Contract } from "./contract-shape.ts";

/*
 * The settings of a flow, as the worker reads them (contracts/flow/README.md, "In the database"):
 * the ERP format, the envelope and the parties have the shape their contracts give them, so an
 * argument that does not have it is refused here, by name, rather than when the first message of the
 * flow fails.
 */

const formats = new Contract({
  "common.schema.json": common,
  "csv.schema.json": csv,
  "einvoice.schema.json": einvoice,
  "fixed-width.schema.json": fixedWidth,
  "json.schema.json": json,
  "xml.schema.json": xml,
  // The parties of an e-invoice format are those of a canonical document, named by its address.
  [canonical.$id]: canonical,
});
const flows = new Contract({ "flow.schema.json": flow });
const rules = new Contract({ "overrides.schema.json": overrides });

/** A CSV file of one line per order line. */
export const FORMAT_EXAMPLE = {
  formatVersion: 1,
  format: "csv",
  separator: ";",
  files: [
    {
      name: "orders.csv",
      header: true,
      records: [
        {
          name: "line",
          source: "lines",
          columns: [
            { name: "ORDER_NO", documentField: "documentNumber" },
            { name: "QUANTITY", field: "quantity", type: "decimal" },
          ],
        },
      ],
    },
  ],
};

/**
 * A shape that says little to an assistant, which reads the schema of every tool, and is checked as the
 * whole one: what is wrong is named all the same.
 */
const checkedAs = <T extends z.ZodType>(said: T, whole: z.ZodType): T =>
  said.superRefine((value, context) => {
    for (const issue of whole.safeParse(value).error?.issues ?? []) {
      context.addIssue({ ...issue, code: "custom" });
    }
  });

/** The ERP file of a flow. */
export const erpFormat = z.discriminatedUnion("format", [
  ...(["csv", "fixed-width", "json", "xml"].map((name) =>
    formats.shape(`${name}.schema.json`),
  ) as unknown as [z.ZodObject<{ format: z.ZodLiteral<string> }>]),
  // Few flows write one, and it describes whole companies: read_reference gives its contract.
  checkedAs(
    z.looseObject({ format: z.literal("einvoice") }),
    formats.shape("einvoice.schema.json"),
  ).describe("read_reference describes it, topic `einvoice`."),
]);

/** UNB of the interchanges an outbound flow writes. */
export const envelope = flows.shape("flow.schema.json#/properties/envelope");

/** A party each message must name in a NAD segment. */
export const expectedParty = flows.shape("flow.schema.json#/$defs/expectedParty");

/**
 * The settings of a flow: one the server does not know passes, for the contract may have gained it
 * (contracts/flow/README.md).
 */
export const flowSettings = z.looseObject({
  format: erpFormat
    .optional()
    .describe("The file of the ERP: needed by the worker, which fails the messages without it."),
  envelope: envelope.optional().describe("Outbound flows: the envelope of their interchanges."),
  message: z
    .strictObject({
      agency: z
        .string()
        .regex(/^[A-Z0-9]{1,3}$/)
        .optional(),
    })
    .optional()
    .describe("The controlling agency of UNH, `UN` by default."),
  outputName: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The file name of a JSON or XML format, which names none."),
  fileNames: z
    .enum(["per-message", "as-configured"])
    .optional()
    .describe("`per-message`, the default, puts the message id in the name of each file."),
  acknowledgements: z
    .looseObject({
      endpoint: z.string().min(1).max(200).describe("The name of the endpoint, not its id."),
      fileNames: z
        .literal("per-message")
        .optional()
        .describe("Adds the message id to the names of the CONTRLs."),
    })
    .optional()
    .describe("Inbound flows with `acknowledgement: contrl`: where the CONTRLs go."),
  overrides: z
    .array(rules.shape("overrides.schema.json"))
    .max(8)
    .optional()
    .describe("What the partner changes in the directory, applied in order (contracts/overrides)."),
  parties: z
    .record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), z.array(expectedParty).min(1).max(20))
    .optional()
    .describe(
      "The parties each message must name, by environment: promotion carries production's list, so write it here too.",
    ),
});

/** The same settings, which another tool says already. */
export const sameSettings = checkedAs(z.looseObject({}), flowSettings);

/** The settings this server does not know: the contract may have gained them, or a name is wrong. */
export const unknownSettings = (settings: Readonly<Record<string, unknown>> = {}): string[] =>
  Object.keys(settings).filter((name) => !Object.hasOwn(flowSettings.shape, name));
