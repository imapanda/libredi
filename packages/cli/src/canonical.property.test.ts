import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalSide, inputProblem } from "@libredi/contracts/canonical-check";
import { canonicalDocuments } from "@libredi/contracts/testing/arbitrary";
import {
  buildInterchange,
  DocumentError,
  SerializeError,
  serializeData,
  validate,
} from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { EInvoiceError, writeEInvoice } from "@libredi/einvoice";
import {
  FormatError,
  loadJsonFormat,
  loadXmlFormat,
  renderFiles,
  renderJson,
  renderXml,
} from "@libredi/erp-formats";
import { compileMapping, MappingError } from "@libredi/mapping";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { type Flow, loadFlow } from "./flow.ts";

/*
 * The renderers' side of the contract (#638): a canonical document that the check takes can be
 * written, by the formats that write it as it is and through the mappings of the reference flows
 * that read it. The documents are random, built from the schemas.
 */

const folder = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const names = readdirSync(folder, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
type Json = Record<string, unknown>;

/** The mapping of a flow that reads the canonical document, and what it gives written out. */
function writer(flow: Flow): {
  documentType: string;
  outbound: boolean;
  write: (document: Json) => Promise<unknown>;
} {
  const mapping = flow.mappings.at(-1) as Flow["mappings"][number];
  const side = canonicalSide(mapping);
  const compiled = compileMapping(mapping);
  const mapped = async (document: Json) =>
    side?.side === "input" ? ((await compiled.run(document)) as Json) : document;
  const { format } = flow;
  return {
    documentType: side?.documentType as string,
    outbound: flow.direction === "outbound",
    write: async (document) => {
      const output = await mapped(document);
      if (flow.direction === "inbound") {
        if (format.format === "einvoice") return writeEInvoice(format, output);
        return renderFiles(format, [output], flow.outputName);
      }
      const bytes = serializeData(
        buildInterchange(
          {
            ...(flow.envelope as NonNullable<Flow["envelope"]>),
            reference: "IC1",
            preparedAt: "2030-10-30T10:00",
          },
          [{ ...flow.message, reference: "1", document: output }],
          corpusRegistries,
        ),
      );
      const { issues } = validate(bytes, { registries: [...corpusRegistries] });
      return issues.filter((issue) => issue.severity === "error").map((issue) => issue.message);
    },
  };
}

/**
 * An ordinary document with what its flow always asks for, where a random one has it once in
 * hundreds. Both flows of a transport instruction refuse a party with another number than its GLN,
 * and the ERP wants the number of packages, which is that of the lines.
 */
function asked(document: Json): Json {
  if (document["documentType"] !== "transportInstruction") return document;
  const parties = Object.entries(document["parties"] as Json).map(([role, party]) => {
    const { identifiers: _, ...rest } = party as Json;
    return [role, Object.keys(rest).length === 0 ? { name: "PARTY" } : rest];
  });
  const packages = (document["lines"] as { packageCount: number }[]).map((one) => one.packageCount);
  const packageCount = packages.reduce((sum, count) => sum + count, 0);
  return {
    ...document,
    parties: Object.fromEntries(parties),
    totals: { ...(document["totals"] as Json | undefined), packageCount },
  };
}

// 150 documents through a mapping and back: seconds on a busy machine.
describe.each(names)(
  "the flow %s, given random canonical documents",
  { timeout: 60_000 },
  (name) => {
    let subject: ReturnType<typeof writer>;
    beforeAll(async () => {
      subject = writer(await loadFlow(`${folder}${name}/flow.yaml`));
    });

    /*
     * A flow may ask for more than the canonical document does: a code it has no name for, a GLN its
     * ERP needs. It then refuses the document in words, which the operator reads. Anything else is a
     * bug: another exception, or an EDIFACT message that is not valid. Half the documents have only
     * what their schema requires, which some flows are made for.
     */
    // The law asks for more of an e-invoice than a random one has: packages/einvoice has its cases.
    const lawful = name.endsWith("-to-einvoice");
    it.skipIf(lawful)(
      "writes an ordinary document, or says what the flow lacks in it",
      async () => {
        let written = 0;
        await fc.assert(
          fc.asyncProperty(
            fc.oneof(
              canonicalDocuments(subject.documentType, { values: "ordinary" }),
              canonicalDocuments(subject.documentType, { values: "ordinary", optional: false }),
            ),
            async (document) => {
              try {
                const output = await subject.write(asked(document));
                // Outbound: the errors of the EDIFACT message it wrote.
                if (subject.outbound) expect(output).toEqual([]);
                written++;
              } catch (error) {
                if (error instanceof FormatError) {
                  // A date alone cannot say a moment written with its UTC offset: refused, not cut.
                  expect(error.message).toMatch(
                    /is required but missing|has a UTC offset, which .+ does not write/,
                  );
                } else {
                  expect(error).toMatchObject({ name: "MappingError", code: "EXPRESSION_FAILED" });
                }
              }
            },
          ),
          { numRuns: 200 },
        );
        // Not a test of refusals: the flow that asks for most writes one in fifteen, and most all.
        expect(written).toBeGreaterThan(0);
      },
    );

    it("writes any valid document or refuses it in words, never with another failure", async () => {
      await fc.assert(
        fc.asyncProperty(canonicalDocuments(subject.documentType), async (document) => {
          try {
            await subject.write(document);
          } catch (error) {
            const expected = [
              MappingError,
              FormatError,
              DocumentError,
              SerializeError,
              EInvoiceError,
            ];
            expect(
              expected.some((kind) => error instanceof kind),
              String(error),
            ).toBe(true);
          }
        }),
        { numRuns: 60 },
      );
    });
  },
);

describe("the formats that write a canonical document as it is", () => {
  const types = ["order", "orderResponse", "despatchAdvice", "invoice"];
  const jsonFormat = loadJsonFormat({ formatVersion: 1, format: "json" });
  const xmlFormat = loadXmlFormat({ formatVersion: 1, format: "xml", root: "Document" });

  it.each(types)("%s: JSON gives the same document back, and XML writes it", (type) => {
    fc.assert(
      fc.property(canonicalDocuments(type), (document) => {
        const json = JSON.parse(new TextDecoder().decode(renderJson(jsonFormat, [document])));
        expect(json).toEqual(document);
        expect(inputProblem(reads(type), json)).toBeNull();
        expect(renderXml(xmlFormat, [document]).length).toBeGreaterThan(0);
      }),
      { numRuns: 100 },
    );
  });
});

const reads = (documentType: string) => ({
  flow: { direction: "outbound", canonical: { documentType, schemaVersion: 1 } },
});
