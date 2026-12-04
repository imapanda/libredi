import type { Mapping } from "@libredi/mapping";
import { parse } from "yaml";
import { contractProblem } from "./contract.ts";
import { reason } from "./plain.ts";

/** A mapping file that cannot be used: not YAML, or not what contracts/mapping allows. */
export class InvalidMapping extends Error {}

export interface Fixture {
  readonly name: string;
  readonly input: unknown;
  readonly expected: unknown;
}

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

/** The YAML text as a mapping, checked against contracts/mapping/mapping.schema.json. */
export async function readMapping(text: string): Promise<MappingDocument> {
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    throw new InvalidMapping(`not valid YAML: ${reason(error)}`);
  }
  const problem = await contractProblem("mapping/mapping.schema.json", document);
  if (problem !== null) throw new InvalidMapping(`not a valid mapping: ${problem}`);
  return document as MappingDocument;
}
