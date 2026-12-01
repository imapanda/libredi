import { readFile } from "node:fs/promises";
import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

/*
 * Checks documents against the JSON Schemas of contracts/, and says what is wrong in one line.
 * The schemas are read from the repository, as the command line runs inside it.
 */

const validators = new Map<string, Promise<ValidateFunction>>();

function validator(schema: string): Promise<ValidateFunction> {
  let compiled = validators.get(schema);
  if (compiled === undefined) {
    compiled = readFile(new URL(`../../../contracts/${schema}`, import.meta.url), "utf8").then(
      (text) => {
        const ajv = new Ajv2020({ strict: true, allErrors: true });
        addFormats(ajv);
        return ajv.compile(JSON.parse(text) as object);
      },
    );
    validators.set(schema, compiled);
  }
  return compiled;
}

/**
 * The error to show: the deepest, and there an unknown property before a missing one. A field of
 * a mapping is one of two shapes (`oneOf`), so a typo in `expression` also fails both shapes, which
 * says less.
 */
function mostUseful(errors: readonly ErrorObject[]): ErrorObject {
  const rank = (error: ErrorObject): number =>
    error.keyword === "additionalProperties" ? 0 : error.keyword === "required" ? 2 : 1;
  const depth = (error: ErrorObject): number => error.instancePath.split("/").length;
  const candidates = errors.filter((error) => error.keyword !== "oneOf");
  const sorted = [...(candidates.length > 0 ? candidates : errors)].sort(
    (a, b) => depth(b) - depth(a) || rank(a) - rank(b),
  );
  return sorted[0] as ErrorObject;
}

/**
 * Null when `document` follows the schema of contracts/`schema`, or what is wrong with it, such as
 * `fields.documentNumber must NOT have additional properties (formula)`.
 */
export async function contractProblem(schema: string, document: unknown): Promise<string | null> {
  const validate = await validator(schema);
  if (validate(document)) return null;
  const error = mostUseful(validate.errors ?? []);
  const where =
    error.instancePath
      .split("/")
      .slice(1)
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      .join(".") || "the document";
  const detail = error.params["additionalProperty"] ?? error.params["missingProperty"];
  return `${where} ${error.message ?? "is not valid"}${detail === undefined ? "" : ` (${String(detail)})`}`;
}
