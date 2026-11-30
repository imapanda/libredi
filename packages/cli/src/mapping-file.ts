import { checkMapping, InvalidMapping, type MappingDocument } from "@libredi/flows";
import { parse } from "yaml";
import { reason } from "./plain.ts";

export { type Fixture, InvalidMapping, type MappingDocument } from "@libredi/flows";

/** The YAML text as a mapping, checked against contracts/mapping/mapping.schema.json. */
export async function readMapping(text: string): Promise<MappingDocument> {
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    throw new InvalidMapping(`not valid YAML: ${reason(error)}`);
  }
  return checkMapping(document);
}
