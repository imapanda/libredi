import { isDeepStrictEqual } from "node:util";
import {
  isMap,
  isPair,
  isScalar,
  LineCounter,
  parseAllDocuments,
  visit,
  type YAMLError,
} from "yaml";
import { MAPPING_VERSION_BYTES } from "../limits.ts";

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

/** Whether a value holds more than `most` values, counted until then, each alias as its copy. */
function largerThan(value: unknown, most: number): boolean {
  let left = most;
  const open = [value];
  while (open.length > 0) {
    const next = open.pop();
    if (next === null || typeof next !== "object") continue;
    for (const item of Array.isArray(next) ? next : Object.values(next)) {
      if (--left < 0) return true;
      if (item !== null && typeof item === "object") open.push(item);
    }
  }
  return false;
}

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
function refusal({ code, linePos }: Pick<YAMLError, "code" | "linePos">): YamlBodyError {
  const at = linePos?.[0];
  return new YamlBodyError(
    `The body is not a YAML document the api reads (${code})${at === undefined ? "" : `, at line ${at.line}, column ${at.col}`}.`,
  );
}

/**
 * Where a map of the document repeats a key, in one pass. The library's own check (`uniqueKeys`)
 * compares each key with all those before it, which a long lookup table makes slow. Keys are
 * compared as they end up in the value, as text: `1` and `"1"` are one key, and the second would
 * replace the first without a word.
 */
function repeatedKey(document: Parameters<typeof visit>[0]): number | undefined {
  let offset: number | undefined;
  visit(document, {
    Map(_key, map) {
      const seen = new Set<string>();
      for (const item of isMap(map) ? map.items : []) {
        if (!isPair(item) || !isScalar(item.key)) continue;
        const key = String(item.key.value);
        if (seen.has(key)) {
          offset = item.key.range?.[0] ?? 0;
          return visit.BREAK;
        }
        seen.add(key);
      }
      return undefined;
    },
  });
  return offset;
}

/**
 * The value of a YAML body of one document, or a {@link YamlBodyError}. Only what JSON can hold:
 * a tag that makes another value (`!!binary`, `!!set`, `!!timestamp`, `.inf`) is refused, as an
 * unknown tag is, so that what is checked is what is stored. The library says nothing itself: its
 * warnings would quote the body (ADR 14).
 */
export function yamlBody(text: string): unknown {
  const lineCounter = new LineCounter();
  const parsed = parseAllDocuments(text, { uniqueKeys: false, logLevel: "silent", lineCounter });
  const documents = Array.isArray(parsed) ? parsed : [];
  const [document, ...more] = documents;
  if (document === undefined) return null;
  if (more.length > 0) {
    throw new YamlBodyError("The body holds several YAML documents: send one mapping.");
  }
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem !== undefined) throw refusal(problem);
  const repeated = repeatedKey(document);
  if (repeated !== undefined) {
    const at = lineCounter.linePos(repeated);
    throw refusal({ code: "DUPLICATE_KEY", linePos: [at] });
  }
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: MOST_ALIASES });
  } catch {
    // Too many aliases, or a document too deep to read.
    throw new YamlBodyError("The body is not a YAML document the api reads (too many aliases).");
  }
  // An alias is written out in JSON, which is how the version is stored and read.
  // Counted first: a hundred aliases of one large list would take minutes to write, and each value
  // takes two bytes at least.
  const json = largerThan(value, MAPPING_VERSION_BYTES / 2)
    ? undefined
    : (JSON.stringify(value) ?? "null");
  if (json === undefined || Buffer.byteLength(json) > MAPPING_VERSION_BYTES) {
    throw new YamlBodyError(
      "The body is more than 5 MiB once its aliases are written out, the most that a mapping takes as JSON.",
    );
  }
  if (!isDeepStrictEqual(value, JSON.parse(json))) {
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
