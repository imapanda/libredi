import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import despatchAdvice from "../../../contracts/canonical/v1/despatch-advice.schema.json" with {
  type: "json",
};
import invoice from "../../../contracts/canonical/v1/invoice.schema.json" with { type: "json" };
import order from "../../../contracts/canonical/v1/order.schema.json" with { type: "json" };
import orderResponse from "../../../contracts/canonical/v1/order-response.schema.json" with {
  type: "json",
};
import flowSchema from "../../../contracts/flow/flow.schema.json" with { type: "json" };
import mappingSchema from "../../../contracts/mapping/mapping.schema.json" with { type: "json" };

/*
 * The schemas of contracts/ that a flow is checked against. They are imported, not read from disk,
 * so that a bundled service carries them.
 */

const SCHEMAS = { mapping: mappingSchema, flow: flowSchema } as const;

const validators = new Map<keyof typeof SCHEMAS, ValidateFunction>();

function validator(name: keyof typeof SCHEMAS): ValidateFunction {
  let compiled = validators.get(name);
  if (compiled === undefined) {
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    compiled = ajv.compile(SCHEMAS[name]);
    validators.set(name, compiled);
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
 * Null when `document` follows the schema of a mapping or of a flow file, or what is wrong with it,
 * such as `fields.documentNumber must NOT have additional properties (formula)`.
 */
export function schemaProblem(name: keyof typeof SCHEMAS, document: unknown): string | null {
  const validate = validator(name);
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

const CANONICAL: Readonly<Record<string, { properties?: Record<string, unknown> }>> = {
  order,
  orderResponse,
  despatchAdvice,
  invoice,
};

/** The top-level properties of a canonical document type of version 1. */
export function canonicalProperties(documentType: string): Set<string> {
  const schema = Object.hasOwn(CANONICAL, documentType) ? CANONICAL[documentType] : undefined;
  return new Set(Object.keys(schema?.properties ?? {}));
}
