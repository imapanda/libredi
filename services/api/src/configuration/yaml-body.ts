import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments, type YAMLError } from "yaml";

/*
 * A mapping version sent as the mapping file itself, in YAML (application/yaml): what a person has
 * on a machine without Node.js, sent with curl. It becomes the same value as the JSON body's
 * `document`, and is checked the same way after.
 */

/** A body refused: 400, with a message that quotes nothing of it (ADR 14), only where. */
class YamlBodyError extends Error {
  readonly statusCode = 400;
}

/** Most aliases a document may use: enough for a mapping, too few to blow it up in memory. */
const MOST_ALIASES = 100;

/**
 * Whether a value holds a key that the JSON bodies of the api refuse (Fastify's `protoAction` and
 * `constructorAction`): `__proto__`, or `constructor` holding `prototype`.
 */
function forbidden(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(forbidden);
  if (value === null || typeof value !== "object") return false;
  for (const [key, inner] of Object.entries(value)) {
    if (key === "__proto__") return true;
    if (
      key === "constructor" &&
      inner !== null &&
      typeof inner === "object" &&
      Object.hasOwn(inner, "prototype")
    ) {
      return true;
    }
    if (forbidden(inner)) return true;
  }
  return false;
}

/** A YAML error or warning, said by its code and where, never with the text it quotes. */
function refusal(problem: YAMLError): YamlBodyError {
  const at = problem.linePos?.[0];
  return new YamlBodyError(
    `The body is not a YAML document the api reads (${problem.code})${at === undefined ? "" : `, at line ${at.line}, column ${at.col}`}.`,
  );
}

/**
 * The value of a YAML body of one document, or a {@link YamlBodyError}. Only what JSON can hold:
 * a tag that makes another value (`!!binary`, `!!set`, `!!timestamp`, `.inf`) is refused, as an
 * unknown tag is, so that what is checked is what is stored. The library says nothing itself: its
 * warnings would quote the body (ADR 14).
 */
export function yamlBody(text: string): unknown {
  const parsed = parseAllDocuments(text, { uniqueKeys: true, logLevel: "silent" });
  const documents = Array.isArray(parsed) ? parsed : [];
  const [document, ...more] = documents;
  if (document === undefined) return null;
  if (more.length > 0) {
    throw new YamlBodyError("The body holds several YAML documents: send one mapping.");
  }
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem !== undefined) throw refusal(problem);
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: MOST_ALIASES });
  } catch {
    // Too many aliases, or a document too deep to read.
    throw new YamlBodyError("The body is not a YAML document the api reads (too many aliases).");
  }
  if (!isDeepStrictEqual(value, JSON.parse(JSON.stringify(value) ?? "null"))) {
    throw new YamlBodyError(
      "The body holds values that JSON cannot (a tag such as !!binary or !!set, .inf or .nan): send the mapping as plain YAML.",
    );
  }
  if (forbidden(value)) {
    throw new YamlBodyError(
      "The body has a key that a request may not have: __proto__, or constructor with prototype.",
    );
  }
  return value;
}
