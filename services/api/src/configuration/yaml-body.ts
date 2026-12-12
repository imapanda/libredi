import { parse, YAMLParseError } from "yaml";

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

/** The value of a YAML body of one document, or a {@link YamlBodyError}. */
export function yamlBody(text: string): unknown {
  let value: unknown;
  try {
    value = parse(text, { maxAliasCount: MOST_ALIASES, uniqueKeys: true });
  } catch (error) {
    const at = error instanceof YAMLParseError ? error.linePos?.[0] : undefined;
    const code = error instanceof YAMLParseError ? ` (${error.code})` : "";
    throw new YamlBodyError(
      `The body is not a YAML document the api reads${code}${at === undefined ? "" : `, at line ${at.line}, column ${at.col}`}.`,
    );
  }
  if (forbidden(value)) {
    throw new YamlBodyError(
      "The body has a key that a request may not have: __proto__, or constructor with prototype.",
    );
  }
  return value;
}
