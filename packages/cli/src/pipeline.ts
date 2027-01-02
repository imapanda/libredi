import {
  CANONICAL_INVALID,
  canonicalProblemText,
  inputProblem,
  outputProblem,
  withCanonicalType,
} from "@libredi/contracts/canonical-check";
import {
  buildInterchange,
  DocumentError,
  formatIssue,
  type Message,
  parseInterchanges,
  type RegistryView,
  readingRegistry,
  readMessage,
  SerializeError,
  serializeData,
  validate,
} from "@libredi/edifact";
import { EInvoiceError, problemText, writeEInvoices } from "@libredi/einvoice";
import {
  FormatError,
  readCsv,
  readFixedWidth,
  renderCsv,
  renderFixedWidth,
  renderJson,
  renderXml,
} from "@libredi/erp-formats";
import { MappingError } from "@libredi/mapping";
import { type MappingPool, mappingSource, timeFor } from "@libredi/mapping/pool";
import type { Flow } from "./flow.ts";

/*
 * The conversions of a flow, bytes in and bytes out, with nothing read or written on disk:
 *
 *   inbound:  EDIFACT -> validate -> readMessage -> mapping (sandbox) -> ERP format
 *   outbound: ERP files -> read -> mapping (sandbox) -> buildInterchange -> validate -> EDIFACT
 *
 * The EDIFACT side is validated against the registries in both directions: an inbound file
 * with errors is not converted, and an outbound file with errors is not written. The canonical
 * document between the two mappings is checked against its schema where it is produced, as in the
 * translator and the worker (#638): by the mapping that gives it, or by the ERP format when no
 * mapping stands between the file and it.
 */

/** Issues listed in the message of a validation failure; the others are counted. */
const SHOWN_ISSUES = 10;

/** Why a conversion stopped, as a message for a person. */
export class ConvertError extends Error {
  /** `input`: what was given is wrong; `mapping`: the mapping failed; `output`: what was built is not valid. */
  readonly stage: "input" | "mapping" | "output";

  constructor(stage: ConvertError["stage"], message: string) {
    super(message);
    this.name = "ConvertError";
    this.stage = stage;
  }
}

export interface ConvertedFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface OutboundOptions {
  /** The interchange control reference: numbering a flow is not done here (M3). */
  readonly reference: string;
  /** When the interchange is prepared, as `2030-10-15T08:30`. */
  readonly preparedAt: string;
}

const overridesOf = (flow: Flow) => flow.overrides.map(({ overrides }) => overrides);

/** The registries the messages of a flow are read and built with, the partner's rules included. */
const readingWith = (flow: Flow, registries: readonly RegistryView[]): RegistryView[] =>
  registries.map((registry) => readingRegistry(registry, overridesOf(flow)));

function checked(
  bytes: Uint8Array,
  flow: Flow,
  registries: readonly RegistryView[],
  stage: "input" | "output",
) {
  const report = validate(bytes, { registries: [...registries], overrides: overridesOf(flow) });
  if (report.valid) return;
  const errors = report.issues.filter((issue) => issue.severity === "error");
  const listed = errors.slice(0, SHOWN_ISSUES).map((issue) => formatIssue(issue));
  const more = report.errorCount - listed.length;
  const what =
    stage === "input" ? "The EDIFACT file is not valid" : "The EDIFACT file built is not valid";
  throw new ConvertError(
    stage,
    `${what} (${report.errorCount} ${report.errorCount === 1 ? "error" : "errors"}):\n${listed.join("\n")}${more > 0 ? `\n... and ${more} more` : ""}`,
  );
}

/** Each document through the mappings of the flow, one after the other, in the sandbox. */
async function mapped(flow: Flow, pool: MappingPool, documents: readonly unknown[]) {
  const outputs: Record<string, unknown>[] = [];
  for (const [i, document] of documents.entries()) {
    const which = documents.length === 1 ? "" : ` (document ${i + 1})`;
    let current = document;
    for (const mapping of flow.mappings) {
      try {
        // As the translator does: a file, which has the time that its size asks for.
        const file = new TextEncoder().encode(JSON.stringify(current));
        const time = { timeoutMs: timeFor(file.length) };
        const output = await pool.runJson(mappingSource(mapping), file, time);
        current = JSON.parse(new TextDecoder().decode(output));
        const invalid = outputProblem(mapping, current);
        if (invalid !== null) {
          const field = invalid.path === "" ? "" : ` in ${invalid.path}`;
          throw new ConvertError(
            "mapping",
            `The mapping "${mapping.name}" failed${which}: ${CANONICAL_INVALID}${field}: ${canonicalProblemText(invalid)}`,
          );
        }
      } catch (error) {
        if (!(error instanceof MappingError)) throw error;
        const field = error.field === null ? "" : ` in ${error.field}`;
        throw new ConvertError(
          "mapping",
          `The mapping "${mapping.name}" failed${which}: ${error.code}${field}: ${error.message}`,
        );
      }
    }
    outputs.push(current as Record<string, unknown>);
  }
  return outputs;
}

/** The messages of a file, those in groups (UNG to UNE) included. */
function messagesOf(bytes: Uint8Array): Message[] {
  return parseInterchanges(bytes).interchanges.flatMap((interchange) =>
    interchange.items.flatMap((item) =>
      item.kind === "message"
        ? [item]
        : item.kind === "group"
          ? item.items.filter((inner): inner is Message => inner.kind === "message")
          : [],
    ),
  );
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const list: T[] = [];
  for await (const item of items) list.push(item);
  return list;
}

/** An EDIFACT file to the files of the ERP format: one document for each message of the file. */
export async function convertInbound(
  flow: Flow,
  bytes: Uint8Array,
  registries: readonly RegistryView[],
  pool: MappingPool,
): Promise<ConvertedFile[]> {
  checked(bytes, flow, registries, "input");
  const reading = readingWith(flow, registries);
  const messages = messagesOf(bytes);
  if (messages.length === 0) throw new ConvertError("input", "The EDIFACT file holds no message.");
  const { type, version, release, agency } = flow.message;
  const expected = `${type} ${version}.${release} (${agency})`;
  const documents = messages.map((message) => {
    const id = [1, 2, 3, 4].map((c) => message.unh.text(2, c) ?? "");
    const found = `${id[0]} ${id[1]}.${id[2]} (${id[3]})`;
    if (found !== expected) {
      throw new ConvertError(
        "input",
        `Message ${message.unh.text(1) ?? "?"} is ${found}; this flow reads ${expected}.`,
      );
    }
    try {
      return readMessage(message, reading);
    } catch (error) {
      if (error instanceof DocumentError) throw new ConvertError("input", error.message);
      throw error;
    }
  });
  const outputs = await mapped(flow, pool, documents);
  try {
    switch (flow.format.format) {
      case "csv":
        return renderCsv(flow.format, outputs);
      case "fixed-width":
        return renderFixedWidth(flow.format, outputs);
      case "json":
        return [{ name: flow.outputName, bytes: renderJson(flow.format, outputs) }];
      case "xml":
        return [{ name: flow.outputName, bytes: renderXml(flow.format, outputs) }];
      case "einvoice":
        return await all(writeEInvoices(flow.format, () => outputs, outputs.length));
    }
  } catch (error) {
    if (error instanceof EInvoiceError) {
      const listed = error.problems.map((problem) => `${problem.code} at ${problemText(problem)}`);
      const more = error.count - listed.length;
      throw new ConvertError(
        "output",
        `The electronic invoice is not written (${error.count} ${error.count === 1 ? "problem" : "problems"}):\n${listed.join("\n")}${more > 0 ? `\n... and ${more} more` : ""}`,
      );
    }
    if (error instanceof FormatError) {
      throw new ConvertError("output", `The ERP file cannot be written: ${error.message}`);
    }
    throw error;
  }
}

/** The files of the ERP format to one EDIFACT interchange: one message for each document. */
export async function convertOutbound(
  flow: Flow,
  files: Readonly<Record<string, Uint8Array>>,
  registries: readonly RegistryView[],
  pool: MappingPool,
  options: OutboundOptions,
): Promise<Uint8Array> {
  let documents: unknown[];
  try {
    if (flow.format.format === "csv") documents = readCsv(flow.format, files);
    else if (flow.format.format === "fixed-width") documents = readFixedWidth(flow.format, files);
    else throw new ConvertError("input", `A ${flow.format.format} format cannot be read.`);
  } catch (error) {
    if (error instanceof FormatError) {
      throw new ConvertError("input", `The ERP file cannot be read: ${error.message}`);
    }
    throw error;
  }
  if (documents.length === 0) throw new ConvertError("input", "The ERP file holds no document.");
  // Without an ERP mapping, the format gives the canonical document itself.
  const [reader] = flow.mappings;
  if (reader !== undefined) {
    documents = documents.map((document) => withCanonicalType(reader, document));
    for (const [i, document] of documents.entries()) {
      const invalid = inputProblem(reader, document);
      if (invalid === null) continue;
      const which = documents.length === 1 ? "" : ` (document ${i + 1})`;
      const field = invalid.path === "" ? "" : ` in ${invalid.path}`;
      throw new ConvertError(
        "input",
        `The ERP file does not give a valid canonical document${which}: ${CANONICAL_INVALID}${field}: ${canonicalProblemText(invalid)}`,
      );
    }
  }
  const outputs = await mapped(flow, pool, documents);
  let bytes: Uint8Array;
  try {
    const data = buildInterchange(
      { ...(flow.envelope as NonNullable<Flow["envelope"]>), ...options },
      outputs.map((document, i) => ({ ...flow.message, reference: String(i + 1), document })),
      readingWith(flow, registries),
    );
    bytes = serializeData(data);
  } catch (error) {
    if (error instanceof DocumentError) {
      throw new ConvertError(
        "output",
        `The mapping gives what cannot be an EDIFACT message: ${error.message}`,
      );
    }
    if (error instanceof SerializeError) {
      throw new ConvertError("output", `The EDIFACT file cannot be written: ${error.message}`);
    }
    throw error;
  }
  checked(bytes, flow, registries, "output");
  return bytes;
}
