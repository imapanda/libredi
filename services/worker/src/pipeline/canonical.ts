import {
  CANONICAL_INVALID,
  canonicalProblemText,
  inputProblem,
  withCanonicalType,
} from "@libredi/contracts/canonical-check";
import type { OutboundFlow } from "./ports.ts";

/** Which document of a file of several an error is about: a person looks for it in the file. */
export const whichDocument = (index: number, count: number): string =>
  count === 1 ? "" : ` (document ${index + 1} of ${count})`;

/**
 * What an ERP file gives to the first mapping of its flow. A flow without an ERP mapping reads the
 * canonical document from the file itself: each is named as the mapping names it, and checked here,
 * where it is produced, as the translator checks the one a mapping gives (#638). `error` is the
 * first thing wrong, and no document of the file goes on then: a file is processed whole.
 */
export function documentsOfErpFile(
  flow: OutboundFlow,
  read: readonly unknown[],
): { documents: unknown[]; error?: { code: string; message: string } } {
  const reader = flow.mappings[0] ?? {};
  const documents = read.map((document) => withCanonicalType(reader, document));
  for (const [index, document] of documents.entries()) {
    const problem = inputProblem(reader, document);
    if (problem === null) continue;
    const at = problem.path === "" ? "" : ` in ${problem.path}`;
    const which = whichDocument(index, documents.length);
    const message = `The ERP file does not give a valid canonical document${which}${at}: ${canonicalProblemText(problem)}`;
    return { documents, error: { code: CANONICAL_INVALID, message: message.slice(0, 2000) } };
  }
  return { documents };
}
