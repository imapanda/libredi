import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import {
  type Finding,
  lintMapping,
  type Mapping,
  MappingError,
  type Schema,
} from "@libredi/mapping";

/** The schema of a canonical document type, with the one it refers to. */
function canonical(documentType: string): readonly [Schema, Schema] | undefined {
  const documents = canonicalSchemas.documents as Readonly<Record<string, Schema>>;
  const schema = Object.hasOwn(documents, documentType) ? documents[documentType] : undefined;
  return schema === undefined ? undefined : [schema, canonicalSchemas.common as Schema];
}

/**
 * What is probably wrong in a mapping that parses, as `libredi lint` says it (#856). Nothing for one
 * that does not: the editor and the preview say why already.
 */
export async function findingsOf(mapping: Mapping): Promise<readonly Finding[]> {
  try {
    return await lintMapping(mapping, { canonical });
  } catch (error) {
    if (error instanceof MappingError) return [];
    throw error;
  }
}
