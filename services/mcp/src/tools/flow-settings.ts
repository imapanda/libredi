import { z } from "zod";

/*
 * The settings of a flow, as the worker reads them (contracts/flow/README.md, "In the database"):
 * the ERP format (contracts/erp-formats/v1) and the envelope (contracts/flow/flow.schema.json) have
 * a known shape, so an argument that does not have it is refused here, by name, rather than when
 * the first message of the flow fails. flow-settings.test.ts compares them with the contracts.
 */

const text = z.string().min(1).max(1000);
const label = z.string().min(1).max(200);
const path = z
  .string()
  .max(500)
  .regex(/^[^.]+(\.[^.]+)*$/);
const encoding = z.enum(["utf-8", "windows-1252", "iso-8859-1"]).optional();
const lineEnding = z.enum(["crlf", "lf"]).optional();
const decimalMark = z.enum([".", ","]).optional();
const common = {
  formatVersion: z.literal(1),
  name: label.optional(),
  description: z.string().optional(),
};

const column = {
  name: label,
  field: path.optional().describe("Path in the item of the record, such as `product.gtin`."),
  documentField: path.optional().describe("Path in the document, repeated on every record."),
  value: z.string().optional().describe("A constant, such as the code of the record type."),
  type: z.enum(["string", "decimal", "integer"]).optional(),
  groupBy: z.boolean().optional(),
  required: z.boolean().optional(),
  scale: z.int().min(0).max(18).optional(),
  decimalMark,
};
const record = <Columns extends z.ZodType>(columns: Columns) =>
  z.strictObject({
    name: label,
    source: path
      .optional()
      .describe("The array whose items give one record each, such as `lines`."),
    columns: z.array(columns).min(1),
  });

const csv = z.strictObject({
  ...common,
  format: z.literal("csv"),
  encoding,
  bom: z.boolean().optional(),
  lineEnding,
  separator: z.string().length(1).optional(),
  quote: z.string().length(1).optional(),
  quoting: z.enum(["minimal", "all", "none"]).optional(),
  decimalMark,
  formulaGuard: z.enum(["quote", "reject", "none"]).optional(),
  unquoteFormulaGuard: z.boolean().optional(),
  files: z
    .array(
      z.strictObject({
        name: label,
        header: z.boolean().optional(),
        records: z.array(record(z.strictObject(column))).min(1),
      }),
    )
    .min(1),
});

const fixedWidth = z.strictObject({
  ...common,
  format: z.literal("fixed-width"),
  encoding,
  bom: z.boolean().optional(),
  lineEnding,
  decimalMark,
  files: z
    .array(
      z.strictObject({
        name: label,
        records: z
          .array(
            record(
              z.strictObject({
                ...column,
                width: z.int().min(1).max(10_000),
                align: z.enum(["left", "right"]).optional(),
                pad: z.string().length(1).optional(),
                impliedDecimals: z.boolean().optional(),
                overflow: z.enum(["error", "truncate"]).optional(),
              }),
            ),
          )
          .min(1),
      }),
    )
    .min(1),
});

const jsonFormat = z.strictObject({
  ...common,
  format: z.literal("json"),
  layout: z.enum(["document", "array", "lines"]).optional(),
  indent: z.int().min(0).max(8).optional(),
  bom: z.boolean().optional(),
  lineEnding,
});

const elementName = z
  .string()
  .max(200)
  .regex(/^[A-Za-z_][A-Za-z0-9._-]*$/);

const xml = z.strictObject({
  ...common,
  format: z.literal("xml"),
  root: elementName,
  wrapper: elementName.optional(),
  namespace: text.optional(),
  encoding,
  bom: z.boolean().optional(),
  declaration: z.boolean().optional(),
  indent: z.int().min(0).max(8).optional(),
  lineEnding,
  names: z.record(z.string(), elementName).optional(),
  items: z.record(z.string(), elementName).optional(),
  attributes: z.array(z.string().min(1)).optional(),
});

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

/** The ERP file of a flow. */
export const erpFormat = z.discriminatedUnion("format", [csv, fixedWidth, jsonFormat, xml]);

const party = z.strictObject({
  id: z.string().min(1).max(35),
  qualifier: z.string().min(1).max(4).optional(),
  routingAddress: z.string().min(1).max(14).optional(),
});

/** UNB of the interchanges an outbound flow writes. */
export const envelope = z.strictObject({
  syntax: z.strictObject({
    identifier: z.enum(["UNOA", "UNOB", "UNOC", "UNOW"]),
    version: z.union([z.literal(3), z.literal(4)]),
  }),
  sender: party,
  recipient: party,
  applicationReference: z.string().min(1).max(14).optional(),
  acknowledgementRequest: z.boolean().optional().describe("Ask the recipient for a CONTRL."),
  test: z.boolean().optional().describe("A test interchange (UNB 0035)."),
  una: z.boolean().optional(),
  lineBreak: z.enum(["lf", "crlf"]).optional(),
});

/** A party each message must name in a NAD segment. */
export const expectedParty = z.strictObject({
  function: z
    .string()
    .regex(/^[A-Z0-9]{1,3}$/)
    .describe("NAD 3035, such as `BY` (buyer) or `SU` (supplier)."),
  identifiers: z.array(z.string().min(1).max(35)).min(1).max(100),
  agency: z
    .string()
    .regex(/^[A-Z0-9]{1,3}$/)
    .optional(),
  required: z.boolean().optional(),
});

export const flowSettings = z.strictObject({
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
    .strictObject({ endpoint: label.describe("The name of the endpoint, not its id.") })
    .optional()
    .describe("Inbound flows with `acknowledgement: contrl`: where the CONTRLs go."),
  parties: z
    .record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), z.array(expectedParty).min(1).max(20))
    .optional()
    .describe(
      "The parties each message must name, by environment: promotion carries production's list, so write it here too.",
    ),
});
