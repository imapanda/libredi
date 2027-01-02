import type { Invoice, Party } from "@libredi/contracts/canonical/v1";
import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import canonicalCommon from "../../../contracts/canonical/v1/common.schema.json" with {
  type: "json",
};
import canonicalInvoice from "../../../contracts/canonical/v1/invoice.schema.json" with {
  type: "json",
};
import common from "../../../contracts/erp-formats/v1/common.schema.json" with { type: "json" };
import einvoice from "../../../contracts/erp-formats/v1/einvoice.schema.json" with { type: "json" };

/*
 * The e-invoice format of a flow (contracts/erp-formats/v1/einvoice.schema.json): the syntax, what
 * an invoice must hold, and the data its messages lack.
 */

/** What is invoiced. */
export type OperationCategory = NonNullable<Invoice["operationCategory"]>;

/** The data the messages lack, as the company knows it. */
export interface EInvoiceData {
  readonly operationCategory?: OperationCategory;
  readonly vatOnDebits?: boolean;
  readonly deliveredToBuyer?: boolean;
  /** Which party of the message is the customer, when it names a buyer and an invoicee. */
  readonly customer?: "buyer" | "invoicee";
  /** The business process type (BT-23) to write, by what is invoiced. */
  readonly businessProcess?: Readonly<Partial<Record<OperationCategory, string>>>;
  /** Why no VAT is charged, by category, when the message does not say. */
  readonly exemptionReasons?: Readonly<
    Partial<Record<"exempt" | "intraCommunity" | "export" | "notSubject", string>>
  >;
  /** The code of UN/ECE Recommendation 20 or 21 to write for a unit of the messages. */
  readonly units?: Readonly<Record<string, string>>;
  readonly notes?: readonly string[];
  readonly parties?: readonly Party[];
}

/** An e-invoice format, checked and with its defaults filled in. */
export interface EInvoiceFormat {
  readonly format: "einvoice";
  readonly name?: string;
  readonly syntax: "ubl" | "cii";
  readonly requirements: "en16931" | "france";
  readonly data: EInvoiceData;
}

/** A format that cannot be used: `problem` says where, as a JSON Pointer, and why. */
export class EInvoiceFormatError extends Error {
  override readonly name = "EInvoiceFormatError";
}

let validators: { format: ValidateFunction; invoice: ValidateFunction } | undefined;

/** The schemas are imported, not read from disk, so that a bundled service carries them. */
function schemas() {
  if (validators === undefined) {
    // The first error only: one is enough to refuse, and a document of thousands of wrong lines
    // makes no thousands of errors.
    const ajv = new Ajv2020({ strict: true, allErrors: false });
    addFormats(ajv);
    for (const schema of [canonicalCommon, common]) ajv.addSchema(schema);
    validators = { format: ajv.compile(einvoice), invoice: ajv.compile(canonicalInvoice) };
  }
  return validators;
}

const sentence = (error: ErrorObject | undefined): string => {
  const extra = (error?.params as { additionalProperty?: unknown } | undefined)?.additionalProperty;
  return `${error?.message ?? "is not valid"}${extra === undefined ? "" : ` (${String(extra).slice(0, 100)})`}`;
};

/** Checks an e-invoice format and fills in its defaults. Throws an {@link EInvoiceFormatError}. */
export function loadEInvoiceFormat(config: unknown): EInvoiceFormat {
  const { format: validate } = schemas();
  if (!validate(config)) {
    const [error] = validate.errors ?? [];
    throw new EInvoiceFormatError(`${error?.instancePath || "/"} ${sentence(error)}`);
  }
  const raw = config as Partial<EInvoiceFormat> & Pick<EInvoiceFormat, "syntax">;
  const data = raw.data ?? {};
  const glns = new Set<string>();
  for (const [i, { gln }] of (data.parties ?? []).entries()) {
    if (gln === undefined) continue;
    if (glns.has(gln)) {
      throw new EInvoiceFormatError(
        `/data/parties/${i} has the GLN of an earlier party: a party is described once`,
      );
    }
    glns.add(gln);
  }
  return {
    format: "einvoice",
    ...(raw.name === undefined ? {} : { name: raw.name }),
    syntax: raw.syntax,
    requirements: raw.requirements ?? "en16931",
    data,
  };
}

/** What keeps a document from being a canonical invoice, as a path and a sentence, or undefined. */
export function invoiceSchemaProblem(
  document: unknown,
): { path: string; message: string } | undefined {
  const { invoice: validate } = schemas();
  if (validate(document)) return undefined;
  const [error] = validate.errors ?? [];
  // The path as the other problems give it: /lines/2/tax is lines[2].tax.
  const path = (error?.instancePath ?? "")
    .slice(1)
    .replace(/\/(\d+)(?=\/|$)/g, "[$1]")
    .replaceAll("/", ".");
  return { path: path || "the document", message: sentence(error) };
}
