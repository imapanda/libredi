import type { Invoice } from "@libredi/contracts/canonical/v1";
import { checkEn16931 } from "./check.ts";
import { writeCii } from "./cii.ts";
import { type Addition, completeInvoice } from "./complete.ts";
import { type EInvoiceFormat, invoiceSchemaProblem } from "./format.ts";
import { addFrenchMentions, checkFrance } from "./france.ts";
import { Problems } from "./model.ts";
import { writeUbl } from "./ubl.ts";

/** An electronic invoice, and what the format added to the message to write it. */
export interface WrittenEInvoice {
  /** UTF-8. */
  readonly bytes: Uint8Array;
  /** The invoice as written: completed, with its mentions. */
  readonly invoice: Invoice;
  readonly added: readonly Addition[];
}

/** Completes, checks and writes one invoice; undefined, and nothing written, once there is a problem. */
function write(
  format: EInvoiceFormat,
  document: unknown,
  problems: Problems,
): WrittenEInvoice | undefined {
  const schema = invoiceSchemaProblem(document);
  if (schema !== undefined) {
    problems.add("NOT_AN_INVOICE", schema.path, schema.message);
    return undefined;
  }
  const completed = completeInvoice(document as Invoice, format.data);
  for (const { code, path, message } of completed.problems) problems.add(code, path, message);
  const before = problems.kept.length;
  const totals = checkEn16931(completed.invoice, problems);
  if (format.requirements === "france") checkFrance(completed.invoice, problems);
  // The format has the address of a party and it was not used, because the invoice gives another:
  // the operator looks there, not for a datum that is missing.
  const other = completed.otherAddress.map((role) => `${problems.prefix}parties.${role}.address`);
  for (let i = before; i < problems.kept.length; i++) {
    const problem = problems.kept[i];
    if (problem === undefined || !other.some((path) => problem.path.startsWith(path))) continue;
    problems.kept[i] = {
      ...problem,
      message: `${problem.message}; the data of the format has another address for this party, which was not used`,
    };
  }
  const codes = format.data.businessProcess;
  const { operationCategory: category } = completed.invoice;
  const businessProcess = category === undefined ? undefined : codes?.[category];
  if (codes !== undefined && businessProcess === undefined) {
    problems.add(
      "MISSING_BUSINESS_PROCESS",
      "operationCategory",
      category === undefined
        ? "the format gives a business process by what is invoiced, and the invoice does not say what that is"
        : `the format gives no business process for ${category}, and gives one for other invoices`,
    );
  }
  if (problems.count > 0 || totals === undefined) return undefined;
  const invoice =
    format.requirements === "france" ? addFrenchMentions(completed.invoice) : completed.invoice;
  const xml = (format.syntax === "ubl" ? writeUbl : writeCii)(invoice, totals, { businessProcess });
  return { bytes: new TextEncoder().encode(xml), invoice, added: completed.added };
}

/**
 * A canonical invoice as the electronic invoice of a format: completed with the format's data,
 * checked (`checkEn16931` and the requirements of the format), then written in its syntax. Throws an
 * {@link EInvoiceError} that lists what the checks found, and writes nothing then.
 */
export function writeEInvoice(format: EInvoiceFormat, document: unknown): WrittenEInvoice {
  const problems = new Problems();
  const written = write(format, document, problems);
  problems.refuse();
  return written as WrittenEInvoice;
}

/** A file to deliver: one invoice each. */
export interface EInvoiceFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * The files of a message, one per invoice, each given as soon as it is written: whoever takes them
 * one by one holds one invoice at a time, whatever their number. `count` is that of the documents:
 * a file is named `invoice.xml`, or `invoice-1.xml`, `invoice-2.xml`... when there are several (the
 * name says nothing of the invoice).
 *
 * All or none: once an invoice cannot be written no other file is given, the rest is only checked,
 * and the end is an {@link EInvoiceError} with the problems of every invoice, whose paths say which
 * one (`documents[1].parties.buyer.name`). The files given before are not to be sent then.
 */
export async function* writeEInvoices(
  format: EInvoiceFormat,
  documents: Iterable<unknown> | AsyncIterable<unknown>,
  count: number,
): AsyncGenerator<EInvoiceFile, void, void> {
  const problems = new Problems();
  let position = 0;
  for await (const document of documents) {
    if (count > 1) problems.prefix = `documents[${position}].`;
    position++;
    const written = write(format, document, problems);
    if (written === undefined) continue;
    yield {
      name: count > 1 ? `invoice-${position}.xml` : "invoice.xml",
      bytes: written.bytes,
    };
  }
  if (position === 0) {
    problems.add("NOT_AN_INVOICE", "documents", "the message holds no invoice");
  }
  problems.refuse();
}
