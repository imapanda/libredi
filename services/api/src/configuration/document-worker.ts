import { checkMappingDocument } from "./mappings.ts";
import { yamlBody } from "./yaml-body.ts";

/*
 * The process that reads and checks the mapping documents the api is given (`MappingChecker`): what
 * runs here is the work of libraries on a text of someone else, and takes the time and the memory
 * it takes, away from the event loop and the heap of the api.
 */

/** What to check: a mapping file in YAML, to read first, or the document of a JSON body. */
export type DocumentJob =
  | { readonly id: number; readonly yaml: string }
  | { readonly id: number; readonly document: Readonly<Record<string, unknown>> };

export type DocumentReply =
  /** The value of the YAML text, or nothing for a document, which the api has. */
  | { readonly id: number; readonly ok: true; readonly value?: unknown }
  /** What is wrong with the text or the document, as the caller is told. */
  | { readonly id: number; readonly ok: false; readonly refused: string }
  /** A bug: its kind only, the text of an error can quote the document (ADR 14). */
  | { readonly id: number; readonly ok: false; readonly failed: string };

function answer(job: DocumentJob): DocumentReply {
  try {
    if ("yaml" in job) return { id: job.id, ok: true, value: yamlBody(job.yaml) };
    checkMappingDocument(job.document);
    return { id: job.id, ok: true };
  } catch (error) {
    const { statusCode, message, name } = error as Error & { statusCode?: unknown };
    return statusCode === 400
      ? { id: job.id, ok: false, refused: message }
      : { id: job.id, ok: false, failed: String(name) };
  }
}

process.on("message", (job: DocumentJob) => {
  process.send?.(answer(job));
});
process.send?.("ready");
