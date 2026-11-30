import type { Mapping } from "@libredi/mapping";
import { schemaProblem } from "./schemas.ts";

/** A mapping that cannot be used: not what contracts/mapping allows. */
export class InvalidMapping extends Error {}

export interface Fixture {
  readonly name: string;
  readonly input: unknown;
  readonly expected: unknown;
}

/** A mapping document of contracts/mapping, as far as the code reads it. */
export interface MappingDocument extends Mapping {
  readonly flow: {
    readonly direction: "inbound" | "outbound";
    readonly message: { readonly syntax: string; readonly type: string; readonly version: string };
    readonly canonical: { readonly documentType: string; readonly schemaVersion: number };
  };
  readonly name: string;
  readonly version: number;
  readonly fixtures: readonly Fixture[];
}

/** The document, checked against contracts/mapping/mapping.schema.json. */
export function checkMapping(document: unknown): MappingDocument {
  const problem = schemaProblem("mapping", document);
  if (problem !== null) throw new InvalidMapping(`not a valid mapping: ${problem}`);
  return document as MappingDocument;
}
