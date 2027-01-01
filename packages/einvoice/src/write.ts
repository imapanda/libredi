import type { Invoice } from "@libredi/contracts/canonical/v1";
import { checkCii, checkEn16931 } from "./check.ts";
import { toCii } from "./cii.ts";
import { type Addition, completeInvoice } from "./complete.ts";
import { type EInvoiceFormat, invoiceSchemaProblem } from "./format.ts";
import { addFrenchMentions, checkFrance } from "./france.ts";
import { EInvoiceError, type EInvoiceProblem } from "./model.ts";
import { toUbl } from "./ubl.ts";

/** An electronic invoice, and what the format added to the message to write it. */
export interface WrittenEInvoice {
  /** UTF-8. */
  readonly bytes: Uint8Array;
  /** The invoice as written: completed, with its mentions. */
  readonly invoice: Invoice;
  readonly added: readonly Addition[];
}

/**
 * A canonical invoice as the electronic invoice of a format: completed with the format's data,
 * checked (`checkEn16931` and the requirements of the format), then written in its syntax. Throws an
 * {@link EInvoiceError} that lists every problem the checks find, and writes nothing then.
 */
export function writeEInvoice(format: EInvoiceFormat, document: unknown): WrittenEInvoice {
  const schema = invoiceSchemaProblem(document);
  if (schema !== undefined) throw new EInvoiceError([{ code: "NOT_AN_INVOICE", ...schema }]);
  const completed = completeInvoice(document as Invoice, format.data);
  const france = format.requirements === "france";
  const problems: EInvoiceProblem[] = [
    ...completed.problems,
    ...checkEn16931(completed.invoice).problems,
    ...(france ? checkFrance(completed.invoice) : []),
    ...(format.syntax === "cii" ? checkCii(completed.invoice) : []),
  ].map((problem) => {
    // The format has the address and it was not used: the operator looks there, not for a datum
    // that is missing.
    const other = completed.otherAddress.some((role) =>
      problem.path.startsWith(`parties.${role}.address`),
    );
    return other
      ? {
          ...problem,
          message: `${problem.message}; the data of the format has another address for this party, which was not used`,
        }
      : problem;
  });
  const codes = format.data.businessProcess;
  const { operationCategory: category } = completed.invoice;
  const businessProcess = category === undefined ? undefined : codes?.[category];
  if (codes !== undefined && businessProcess === undefined) {
    problems.push({
      code: "MISSING_BUSINESS_PROCESS",
      path: "operationCategory",
      message:
        category === undefined
          ? "the format gives a business process by what is invoiced, and the invoice does not say what that is"
          : `the format gives no business process for ${category}, and gives one for other invoices`,
    });
  }
  const [first, ...others] = problems;
  if (first !== undefined) throw new EInvoiceError([first, ...others]);
  const invoice = france ? addFrenchMentions(completed.invoice) : completed.invoice;
  const xml = (format.syntax === "ubl" ? toUbl : toCii)(invoice, { businessProcess });
  return { bytes: new TextEncoder().encode(xml), invoice, added: completed.added };
}

/** A file to deliver: one invoice each. */
export interface EInvoiceFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * The files of a message: one per invoice, `invoice.xml`, or `invoice-1.xml`, `invoice-2.xml`...
 * when it holds several (the name says nothing of the invoice). All or none: when one invoice
 * cannot be written the {@link EInvoiceError} lists the problems of every invoice, and the paths
 * say which one (`documents[1].parties.buyer.name`).
 */
export function renderEInvoices(
  format: EInvoiceFormat,
  documents: readonly unknown[],
): EInvoiceFile[] {
  if (documents.length === 0) {
    throw new EInvoiceError([
      { code: "NOT_AN_INVOICE", path: "documents", message: "the message holds no invoice" },
    ]);
  }
  const several = documents.length > 1;
  const problems: EInvoiceProblem[] = [];
  const files: EInvoiceFile[] = [];
  for (const [i, document] of documents.entries()) {
    try {
      const { bytes } = writeEInvoice(format, document);
      files.push({ name: several ? `invoice-${i + 1}.xml` : "invoice.xml", bytes });
    } catch (error) {
      if (!(error instanceof EInvoiceError)) throw error;
      for (const problem of error.problems) {
        problems.push(several ? { ...problem, path: `documents[${i}].${problem.path}` } : problem);
      }
    }
  }
  const [first, ...others] = problems;
  if (first !== undefined) throw new EInvoiceError([first, ...others]);
  return files;
}
