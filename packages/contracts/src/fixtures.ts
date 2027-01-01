import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { canonicalSchemas } from "./generated/canonical-schemas.ts";

/*
 * What running the fixtures of a mapping cannot show (contracts/mapping, "Fixtures", #537): a
 * fixture passes when the mapping gives its `expected`, even when the two sides say nothing true
 * of real messages. Two checks of the fixtures themselves:
 *
 * - the canonical side (`expected` of an inbound mapping, `input` of an outbound one) is a valid
 *   canonical document of the type the mapping names;
 * - the input of an inbound EDIFACT mapping is something the reader can give: text only, since
 *   `readMessage` gives every value as a string. A fixture that compares with the number 21 passes,
 *   and never matches a message.
 *
 * `libredi test` and the promotion gate of the api report these as failing fixtures.
 */

/** What the checks read of a mapping document (contracts/mapping). */
export interface MappingFixtures {
  readonly flow?: {
    readonly direction?: unknown;
    readonly message?: { readonly syntax?: unknown };
    readonly canonical?: { readonly documentType?: unknown; readonly schemaVersion?: unknown };
  };
  readonly fixtures?: readonly {
    readonly name: string;
    readonly input?: unknown;
    readonly expected?: unknown;
  }[];
}

/** The code a runner shows before the problem of a fixture. */
export const FIXTURE_INVALID = "FIXTURE_INVALID";

let validators: ReadonlyMap<string, ValidateFunction> | undefined;

/** The validator of a canonical document type of version 1, compiled on first use. */
function validatorFor(documentType: string): ValidateFunction | undefined {
  if (validators === undefined) {
    // The first error only: a fixture of millions of wrong lines must not make millions of errors
    // in the api, which checks fixtures at the promotion gate.
    const ajv = new Ajv2020({ strict: true, allErrors: false });
    addFormats(ajv);
    ajv.addSchema(canonicalSchemas.common);
    validators = new Map(
      Object.entries(canonicalSchemas.documents).map(([type, schema]) => [
        type,
        ajv.compile(schema),
      ]),
    );
  }
  return validators.get(documentType);
}

/** A part of a document shown in a message, cut: names and paths come from the fixture. */
const cut = (text: string): string => (text.length > 200 ? `${text.slice(0, 200)}...` : text);

function describeError(side: string, error: ErrorObject | undefined): string {
  if (error === undefined) return `${side} is invalid`;
  const extra =
    error.keyword === "additionalProperties"
      ? ` (${cut(String((error.params as { additionalProperty?: unknown }).additionalProperty))})`
      : "";
  return `${side}${cut(error.instancePath)} ${error.message ?? "is invalid"}${extra}`;
}

/** The first value of a document that is not text, with its path, or undefined. */
function firstNotText(value: unknown, path: string): { path: string; value: unknown } | undefined {
  const stack: [unknown, string][] = [[value, path]];
  while (stack.length > 0) {
    const [item, at] = stack.pop() as [unknown, string];
    if (typeof item === "string") continue;
    if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) stack.push([item[i], `${at}/${i}`]);
    } else if (typeof item === "object" && item !== null) {
      const entries = Object.entries(item);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, child] = entries[i] as [string, unknown];
        stack.push([child, `${at}/${key}`]);
      }
    } else {
      return { path: at, value: item };
    }
  }
  return undefined;
}

/**
 * The problem of each fixture of a mapping that its run cannot show, by fixture name; a fixture
 * with none is not in the map. A mapping without a known canonical document type is left to the
 * schema of mappings, which refuses it.
 */
export function fixtureProblems(mapping: MappingFixtures): Map<string, string> {
  const problems = new Map<string, string>();
  const direction = mapping.flow?.direction;
  const documentType = mapping.flow?.canonical?.documentType;
  const validate =
    typeof documentType === "string" && mapping.flow?.canonical?.schemaVersion === 1
      ? validatorFor(documentType)
      : undefined;
  const readsEdifact = direction === "inbound" && mapping.flow?.message?.syntax === "edifact";
  const names = new Set<string>();
  for (const fixture of mapping.fixtures ?? []) {
    // The names are unique (contracts/mapping): the results and the problems go by name, so a
    // second fixture of a name would share the first one's.
    if (names.has(fixture.name)) {
      problems.set(
        fixture.name,
        `another fixture is named "${cut(fixture.name)}": give each its own name.`,
      );
      continue;
    }
    names.add(fixture.name);
    if (readsEdifact) {
      const found = firstNotText(fixture.input, "input");
      if (found !== undefined) {
        problems.set(
          fixture.name,
          `${cut(found.path)} is ${JSON.stringify(found.value) ?? String(found.value)}, not text: a message read from EDIFACT gives every value as a string, so write it in quotes ("${String(found.value)}").`,
        );
        continue;
      }
    }
    if (validate === undefined || (direction !== "inbound" && direction !== "outbound")) continue;
    const [side, document] =
      direction === "inbound" ? ["expected", fixture.expected] : ["input", fixture.input];
    if (!validate(document)) {
      problems.set(
        fixture.name,
        `${describeError(side, validate.errors?.[0])}: the ${side} of the fixture is not a valid canonical ${String(documentType)} (contracts/canonical/v1).`,
      );
    }
  }
  return problems;
}
