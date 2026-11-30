import { readFile } from "node:fs/promises";
import type { Mapping } from "@libredi/mapping";
import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";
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

const schemaUrl = new URL("../../../contracts/mapping/mapping.schema.json", import.meta.url);

let validateMapping: ValidateFunction | undefined;

async function loadValidator(): Promise<ValidateFunction> {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  return ajv.compile(JSON.parse(await readFile(schemaUrl, "utf8")) as object);
}

/**
 * The error to show: the deepest, and there an unknown property before a missing one. A field
 * is one of two shapes (`oneOf`), so a typo in `expression` also fails both shapes, which says
 * less.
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

/** The YAML text as a mapping, checked against contracts/mapping/mapping.schema.json. */
export async function readMapping(text: string): Promise<MappingDocument> {
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    throw new InvalidMapping(`not valid YAML: ${reason(error)}`);
  }
  validateMapping ??= await loadValidator();
  if (!validateMapping(document)) {
    const error = mostUseful(validateMapping.errors ?? []);
    const where =
      error.instancePath
        .split("/")
        .slice(1)
        .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
        .join(".") || "the document";
    const detail = error.params["additionalProperty"] ?? error.params["missingProperty"];
    throw new InvalidMapping(
      `not a valid mapping: ${where} ${error.message ?? "is not valid"}${detail === undefined ? "" : ` (${String(detail)})`}`,
    );
  }
  return document as MappingDocument;
}
