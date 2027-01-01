import Ajv2020, { type ErrorObject } from "ajv/dist/2020.js";
import shape from "../../../contracts/x12-schema/x12-schema.schema.json" with { type: "json" };
import { checkValueOf } from "./elements.ts";
import { isIssueCode } from "./issues.ts";
import {
  compileSchema,
  type ElementDocument,
  type NodeDocument,
  type RuleDocument,
  type SchemaDocument,
  type SegmentDocument,
  type X12Schema,
} from "./schema.ts";

/*
 * Loading a schema the user wrote: the shape of the document against contracts/x12-schema, then what a
 * JSON Schema cannot say. Everything wrong is reported at once, each with its place in the document.
 *
 * This module is an entry point of its own (`@libredi/x12/schema`), so that the engine without it has no
 * dependency.
 */

/** Something wrong in a document: where, as a JSON Pointer, and what. */
export interface Problem {
  readonly path: string;
  readonly message: string;
}

/** A document that is not a schema. `problems` says why, all of it. */
export class X12SchemaError extends Error {
  readonly problems: readonly Problem[];

  constructor(problems: readonly Problem[]) {
    const shown = problems.slice(0, 5).map(({ path, message }) => `${path || "/"}: ${message}`);
    const more =
      problems.length > shown.length ? ` (and ${problems.length - shown.length} more)` : "";
    super(`The X12 schema cannot be used: ${shown.join("; ")}${more}`);
    this.name = "X12SchemaError";
    this.problems = problems;
  }
}

/** Limits that a JSON Schema cannot set: they bound the time a check takes, whoever wrote the schema. */
const MAX_DEPTH = 20;
const MAX_NODES = 10_000;
/** Most problems of the shape to report: a document of another kind has one for every line. */
const MAX_PROBLEMS = 100;

/**
 * Checks a document and makes of it a schema for `validate` and the functions that read and build
 * transaction sets. The document is a parsed YAML or JSON file, and is not changed; it must not change
 * afterwards either. Throws an {@link X12SchemaError} that lists everything wrong with it.
 */
export function loadSchema(document: unknown): X12Schema {
  const problems = checkSchema(document);
  if (problems.length > 0) {
    throw new X12SchemaError(problems);
  }
  return compileSchema(document as SchemaDocument);
}

/** What is wrong with a document, or an empty list. */
export function checkSchema(document: unknown): Problem[] {
  const problems = checkShape(document);
  // The rest reads the document as what it should be, and needs it to have the right shape.
  return problems.length > 0 ? problems : checkMeaning(document as SchemaDocument);
}

// --- Shape ------------------------------------------------------------------------------------

let compiled: ReturnType<Ajv2020["compile"]> | undefined;

/** What to say where the JSON Schema offers a choice: ajv lists what is wrong with every branch. */
const CHOICES: Readonly<Record<string, string>> = {
  "#/$defs/max/oneOf": 'must be a whole number of at least 1, or "unlimited"',
  "#/$defs/element/properties/codes/oneOf":
    "must be a list of codes, or an object with a code and its meaning on each line: texts, of 1 to 80 characters, none twice (quote a code that YAML would read as a number or as true or false)",
  "#/$defs/segment/properties/elements/items/oneOf":
    "must have either `element` or `composite`, and not both",
  "#/$defs/rules/items/oneOf":
    "must be one rule: `allOrNone`, `atLeastOne` or `atMostOne` with two positions or more, or `ifPresent` with `thenAll` or `thenAtLeastOne`",
  "#/$defs/structure/items/oneOf":
    "must be either a `segment`, or a `loop` with its `structure` (the `when` of a loop goes to its first segment)",
  "#/$defs/templates/items/properties/elements/items/oneOf":
    "must be a fact (`from`, one of those in the README), a `text`, or `components`",
  "#/$defs/templateValue/oneOf": "must be a fact (`from`, one of those in the README) or a `text`",
};

function checkShape(document: unknown): Problem[] {
  compiled ??= new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true }).compile(shape);
  if (compiled(document)) {
    return [];
  }
  const errors = compiled.errors ?? [];
  const choices = errors.filter((error) => error.keyword === "oneOf" || error.keyword === "if");
  const inside = (error: ErrorObject): boolean =>
    choices.some(
      (choice) =>
        choice !== error &&
        error.instancePath.startsWith(choice.instancePath) &&
        (choice.keyword === "if"
          ? error.schemaPath.includes("/then/")
          : // The branch of a choice can be a $ref, whose errors have a path of their own.
            error.instancePath !== choice.instancePath || error.schemaPath !== choice.schemaPath) &&
        !isOutside(error, choice),
    );
  const problems = new Map<string, Problem>();
  for (const error of errors) {
    if (error.keyword === "propertyNames" || inside(error)) {
      continue; // said by the error of the name itself, or of the choice
    }
    const problem = { path: error.instancePath, message: describe(error) };
    problems.set(JSON.stringify(problem), problem);
  }
  return [...problems.values()].slice(0, MAX_PROBLEMS);
}

/** Whether an error at the place of a choice is about something next to the choice, and not in it. */
function isOutside(error: ErrorObject, choice: ErrorObject): boolean {
  return (
    error.instancePath === choice.instancePath &&
    !error.schemaPath.startsWith(`${choice.schemaPath}/`) &&
    error.schemaPath.startsWith(choice.schemaPath.replace(/\/oneOf$/, "/"))
  );
}

function describe(error: ErrorObject): string {
  const { keyword, params, propertyName } = error;
  const name = propertyName === undefined ? "" : `"${propertyName}" `;
  switch (keyword) {
    case "additionalProperties":
      return `unknown property "${String(params["additionalProperty"])}"`;
    case "required":
      return `missing property "${String(params["missingProperty"])}"`;
    case "enum":
      return `${name}must be one of ${(params["allowedValues"] as unknown[]).join(", ")}`;
    case "const":
      return `must be ${JSON.stringify(params["allowedValue"])}`;
    case "if":
      return "impliedDecimals is for an element of type integer only";
    case "not":
      return `${name}is a segment of the envelope, which a schema does not describe`;
    case "pattern":
      return `${name}does not match ${String(params["pattern"])}`;
    case "oneOf":
      return CHOICES[error.schemaPath] ?? "must match exactly one of the choices";
    default:
      return `${name}${error.message ?? "is not valid"}`;
  }
}

// --- Meaning ----------------------------------------------------------------------------------

type Add = (path: string, message: string) => void;

/** A name as a step of a JSON Pointer. The names of a document have neither "~" nor "/". */
function checkMeaning(document: SchemaDocument): Problem[] {
  const problems: Problem[] = [];
  const add: Add = (path, message) => {
    problems.push({ path, message });
  };
  for (const [id, element] of Object.entries(document.elements)) {
    checkElement(`/elements/${id}`, element, add);
  }
  const composites = document.composites ?? {};
  for (const [id, composite] of Object.entries(composites)) {
    const path = `/composites/${id}`;
    if (Object.hasOwn(document.elements, id)) {
      add(path, `"${id}" is the name of a simple element too`);
    }
    composite.components.forEach(({ element }, c) => {
      if (!Object.hasOwn(document.elements, element)) {
        add(`${path}/components/${c}/element`, `there is no element "${element}"`);
      }
    });
    checkRulePositions(`${path}/rules`, composite.rules, composite.components.length, add);
  }
  for (const [tag, segment] of Object.entries(document.segments)) {
    const path = `/segments/${tag}`;
    segment.elements.forEach(({ element, composite }, e) => {
      if (element !== undefined && !Object.hasOwn(document.elements, element)) {
        add(`${path}/elements/${e}/element`, `there is no element "${element}"`);
      }
      if (composite !== undefined && !Object.hasOwn(composites, composite)) {
        add(`${path}/elements/${e}/composite`, `there is no composite "${composite}"`);
      }
    });
    checkRulePositions(`${path}/rules`, segment.rules, segment.elements.length, add);
  }
  for (const [type, set] of Object.entries(document.transactionSets)) {
    checkStructure(`/transactionSets/${type}/structure`, set.structure, document, add);
  }
  checkErrorCodes(document, add);
  return problems;
}

const LENGTHS = { date: [6, 8], time: [4, 8] } as const;

function checkElement(path: string, element: ElementDocument, add: Add): void {
  const { type, minLength, maxLength } = element;
  if (minLength > maxLength) {
    add(path, `minLength (${minLength}) is more than maxLength (${maxLength})`);
    return;
  }
  if (type === "date" || type === "time") {
    const [least, most] = LENGTHS[type];
    if (minLength < least || maxLength > most) {
      add(
        path,
        `a ${type} has ${least} to ${most} digits: set minLength and maxLength within that`,
      );
    }
  }
  if (element.codes !== undefined) {
    const codes = Array.isArray(element.codes)
      ? (element.codes as readonly string[])
      : Object.keys(element.codes);
    for (const code of codes) {
      const wrong = checkValueOf(code, {
        type,
        min: minLength,
        max: maxLength,
      });
      if (wrong !== null) {
        add(`${path}/codes`, `the code "${code}" is not a value of the element: ${wrong}`);
      }
    }
  }
}

function checkRulePositions(
  path: string,
  rules: readonly RuleDocument[] | undefined,
  count: number,
  add: Add,
): void {
  rules?.forEach((rule, r) => {
    const positions = Object.values(rule).flat() as number[];
    for (const position of positions.filter((one) => one > count)) {
      add(`${path}/${r}`, `there is no position ${position}: there are ${count}`);
    }
    if ("ifPresent" in rule) {
      const others = "thenAll" in rule ? rule.thenAll : rule.thenAtLeastOne;
      if (others.includes(rule.ifPresent)) {
        add(`${path}/${r}`, `position ${rule.ifPresent} is on both sides of the rule`);
      }
    }
  });
}

function checkStructure(
  path: string,
  structure: readonly NodeDocument[],
  document: SchemaDocument,
  add: Add,
): void {
  let count = 0;
  const walk = (
    at: string,
    nodes: readonly NodeDocument[],
    depth: number,
    inLoop: boolean,
  ): void => {
    if (depth > MAX_DEPTH) {
      add(at, `loops are nested more than ${MAX_DEPTH} deep`);
      return;
    }
    const loops = new Set<string>();
    nodes.forEach((node, n) => {
      const here = `${at}/${n}`;
      count++;
      const opensLoop = inLoop && n === 0;
      if (node.loop !== undefined) {
        if (loops.has(node.loop)) {
          add(`${here}/loop`, `there is another loop "${node.loop}" at this level`);
        }
        loops.add(node.loop);
        if (opensLoop) {
          add(here, "a loop must start with a segment, which opens it, and not with another loop");
        }
        walk(`${here}/structure`, node.structure ?? [], depth + 1, true);
        return;
      }
      if (opensLoop && (node.required === false || (node.max ?? 1) !== 1)) {
        add(
          here,
          "the first segment of a loop opens it, and is there once in each: say how often the loop occurs on the loop itself",
        );
      }
      checkSegmentUse(here, node, document, add);
    });
  };
  walk(path, structure, 1, false);
  if (count > MAX_NODES) {
    add(path, `the structure has ${count} segments and loops, more than ${MAX_NODES}`);
  }
}

function checkSegmentUse(
  path: string,
  node: NodeDocument,
  document: SchemaDocument,
  add: Add,
): void {
  const tag = node.segment as string;
  const segment: SegmentDocument | undefined = Object.hasOwn(document.segments, tag)
    ? document.segments[tag]
    : undefined;
  if (segment === undefined) {
    add(`${path}/segment`, `there is no segment "${tag}"`);
    return;
  }
  if (node.when === undefined) {
    return;
  }
  const position = segment.elements[node.when.element - 1];
  if (position?.element === undefined) {
    add(
      `${path}/when/element`,
      position === undefined
        ? `${tag} has no element ${node.when.element}: it has ${segment.elements.length}`
        : `element ${node.when.element} of ${tag} is a composite, and \`when\` looks at a simple element`,
    );
    return;
  }
  const codes = document.elements[position.element]?.codes;
  if (codes === undefined) {
    return;
  }
  const known = new Set(Array.isArray(codes) ? (codes as readonly string[]) : Object.keys(codes));
  for (const value of node.when.is.filter((one) => !known.has(one))) {
    add(`${path}/when/is`, `"${value}" is not a code of "${position.element}"`);
  }
}

function checkErrorCodes(document: SchemaDocument, add: Add): void {
  for (const [level, codes] of Object.entries(document.acknowledgement?.errorCodes ?? {})) {
    for (const code of Object.keys(codes)) {
      const special =
        code === "default" ||
        (code === "withElementErrors" && level === "segment") ||
        (code === "withSegmentErrors" && level === "transactionSet");
      if (!special && !isIssueCode(code)) {
        add(
          `/acknowledgement/errorCodes/${level}/${code}`,
          `"${code}" is not a code of docs/x12-validation-errors.md`,
        );
      }
    }
  }
}
