import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadSchema } from "../load-schema.ts";
import type { SchemaDocument, X12Schema } from "../schema.ts";

/** The invented schema of the contract: the only one the repository has (ADR 7). */
export function fictitiousDocument(): SchemaDocument {
  const path = fileURLToPath(
    new URL(
      "../../../../contracts/x12-schema/examples/fictitious-orders.x12-schema.yaml",
      import.meta.url,
    ),
  );
  return parse(readFileSync(path, "utf8")) as SchemaDocument;
}

export const fictitious: X12Schema = loadSchema(fictitiousDocument());

/** A schema of one transaction set, `Q1`, whose structure and segments a test gives. */
export function schemaOf(part: Partial<SchemaDocument>): X12Schema {
  return loadSchema({
    formatVersion: 1,
    versions: ["Q00100"],
    elements: { any: { type: "text", minLength: 1, maxLength: 20 } },
    segments: { QA: { elements: [{ element: "any" }] } },
    transactionSets: { Q1: { structure: [{ segment: "QA" }] } },
    ...part,
  } satisfies SchemaDocument);
}
