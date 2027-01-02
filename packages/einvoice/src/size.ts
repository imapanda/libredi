import type { Invoice } from "@libredi/contracts/canonical/v1";
import type { Problems } from "./model.ts";

/*
 * How large an electronic invoice may be. Its XML is made whole in memory, and it goes where every
 * file goes (the archive, the connectors, the partners), which take 50 MiB. So a larger one is
 * refused before anything is written. EN 16931 gives no number: these are choices of this package.
 */

/** The most lines of an invoice. */
export const MOST_LINES = 10_000;

/** The most bytes of a file, as the intake and the connectors have them by default. */
export const MOST_BYTES = 50 * 1024 * 1024;

/** The most bytes that a character takes: a quote is written `&quot;`. */
const CHARACTER = 6;
/** More than the tags around a text, and around what holds texts, in either syntax. */
const TEXT = 150;
const GROUP = 250;
/** More than what every invoice has: its namespaces, its headers and its empty groups. */
const ENVELOPE = 20_000;

/** More bytes than `value` takes in the XML, whatever the syntax: found without writing it. */
function most(value: unknown): number {
  if (typeof value === "string") return TEXT + CHARACTER * value.length;
  if (typeof value !== "object" || value === null) return TEXT;
  let bytes = GROUP;
  for (const item of Object.values(value)) bytes += most(item);
  return bytes;
}

export const mostBytes = (invoice: Invoice): number => ENVELOPE + most(invoice);

/** Whether an invoice is small enough to be written; otherwise the problem goes to `problems`. */
export function checkSize(invoice: Invoice, problems: Problems): boolean {
  const lines = invoice.lines.length;
  if (lines > MOST_LINES) {
    problems.add(
      "INVOICE_TOO_LARGE",
      "lines",
      `the invoice has ${lines} lines, and an electronic invoice ${MOST_LINES} at most: split it in several`,
    );
    return false;
  }
  if (mostBytes(invoice) > MOST_BYTES) {
    problems.add(
      "INVOICE_TOO_LARGE",
      "lines",
      `the invoice could take more than ${MOST_BYTES / 1024 / 1024} MiB, the size of the largest file: split it in several, or shorten its texts`,
    );
    return false;
  }
  return true;
}
