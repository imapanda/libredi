import Ajv2020, { type ErrorObject } from "ajv/dist/2020.js";
import shape from "../../../contracts/x12-schema/x12-schema.schema.json" with { type: "json" };
import { METADATA } from "./document-names.ts";
import { checkValueOf } from "./elements.ts";
import { isIssueCode, shown } from "./issues.ts";
import {
  compileSchema,
  type ElementDocument,
  type NodeDocument,
  type RuleDocument,
  type SchemaDocument,
  type SegmentDocument,
  type TemplatePlace,
  type X12Schema,
} from "./schema.ts";
import { CODES_BY_LEVEL } from "./summary.ts";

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
  let problems: Problem[];
  try {
    problems = checkShape(document);
  } catch (error) {
    if (error instanceof RangeError) {
      return [{ path: "", message: "the document is nested too deeply" }];
    }
    throw error;
  }
  // The rest reads the document as what it should be, and needs it to have the right shape.
  return problems.length > 0 ? problems : checkMeaning(document as SchemaDocument);
}

// --- Shape ------------------------------------------------------------------------------------

let compiled: ReturnType<Ajv2020["compile"]> | undefined;

const FACT =
  "must be one of a fact (`from`, with a name of the table in contracts/x12-schema/README.md), a `text`, or `components`";

/**
 * What to say where the JSON Schema offers a choice, by the place in the document: ajv lists what is wrong
 * with every branch, which does not help anyone who meant one of them.
 */
const CHOICES: readonly (readonly [RegExp, string])[] = [
  [/\/(max|maxRepeat)$/, 'must be a whole number of at least 1, or "unlimited"'],
  [
    /\/codes$/,
    "must be a list of codes, or an object with a code and its meaning on each line: texts, of 1 to 80 characters, none twice (quote a code that YAML would read as a number or as true or false)",
  ],
  [
    /\/rules\/\d+$/,
    "must be one rule: `allOrNone`, `atLeastOne` or `atMostOne` with two positions or more, or `ifPresent` with `thenAll` or `thenAtLeastOne`",
  ],
  [
    /\/structure\/\d+$/,
    "must be either a `segment`, or a `loop` with its `structure` (the `when` of a loop goes to its first segment)",
  ],
  [/^\/acknowledgement\//, FACT],
  [/\/elements\/\d+$/, "must have either `element` or `composite`, and not both"],
];

function checkShape(document: unknown): Problem[] {
  // The schema asks for properties in its branches that it describes beside them, which is no mistake.
  compiled ??= new Ajv2020({
    strict: true,
    strictRequired: false,
    strictTypes: false,
    allErrors: true,
    verbose: true, // the value at fault, for the message of a list of codes
  }).compile(shape);
  if (compiled(document)) {
    return [];
  }
  const errors = compiled.errors ?? [];
  const choices = new Set(
    errors.filter((error) => error.keyword === "oneOf").map((error) => error.instancePath),
  );
  const problems = new Map<string, Problem>();
  for (const error of errors) {
    const { instancePath, schemaPath, keyword } = error;
    const isOfBranch =
      /\/(oneOf|then)\//.test(schemaPath) || parentsOf(instancePath).some((at) => choices.has(at));
    if (keyword === "propertyNames" || isOfBranch) {
      continue; // said by the error of the name itself, or of the choice
    }
    const problem = { path: instancePath, message: describe(error) };
    problems.set(JSON.stringify(problem), problem);
  }
  return [...problems.values()].slice(0, MAX_PROBLEMS);
}

/** For a list of codes, the first that YAML read as something else: "; the first one that is not: false". */
function notText(data: unknown): string {
  const at = Array.isArray(data) ? data.findIndex((one) => typeof one !== "string") : -1;
  return at < 0
    ? ""
    : `; number ${at + 1} of the list is ${shown(String((data as unknown[])[at]))}, not a text`;
}

/** `/a/b/c` is in `/a/b` and in `/a`. */
function parentsOf(path: string): string[] {
  const parents: string[] = [];
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
    parents.push(path.slice(0, at));
  }
  return parents;
}

function describe(error: ErrorObject): string {
  const { keyword, params, propertyName } = error;
  const name = propertyName === undefined ? "" : `"${shown(propertyName)}" `;
  switch (keyword) {
    case "additionalProperties":
      return `unknown property "${shown(String(params["additionalProperty"]))}"`;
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
      return `${
        CHOICES.find(([place]) => place.test(error.instancePath))?.[1] ??
        "must match exactly one of the choices"
      }${notText(error.data)}`;
    default:
      return `${name}${error.message ?? "is not valid"}`;
  }
}

// --- Meaning ----------------------------------------------------------------------------------

type Add = (path: string, message: string) => void;

/** The names of a document have neither "~" nor "/", so they are steps of a JSON Pointer as they are. */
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
  checkAcknowledgement(document, add);
  return problems;
}

const LENGTHS = { date: [6, 8], time: [4, 8] } as const;

function checkElement(path: string, element: ElementDocument, add: Add): void {
  const { type, minLength, maxLength, impliedDecimals = 0 } = element;
  if (minLength > maxLength) {
    add(path, `minLength (${minLength}) is more than maxLength (${maxLength})`);
    return;
  }
  if (impliedDecimals > maxLength) {
    add(path, `impliedDecimals (${impliedDecimals}) is more than maxLength (${maxLength})`);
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
    // The names in an object of a transaction set read as JSON: see NodeDef.
    const names = new Set(
      nodes.flatMap((node) => (node.segment === undefined ? [] : [node.segment])),
    );
    if (depth === 1) {
      for (const name of METADATA) {
        names.add(name);
      }
    }
    nodes.forEach((node, n) => {
      const here = `${at}/${n}`;
      count++;
      const opensLoop = inLoop && n === 0;
      // The segment that opens the loop is there once, and takes nothing else.
      const before = inLoop && n === 1 ? undefined : nodes[n - 1];
      if (before !== undefined && hides(before, node)) {
        add(
          here,
          `${openerOf(node)?.segment} can go to the place just before, which takes what is meant for this one: write them as one, or tell them apart with \`when\``,
        );
      }
      if (node.loop !== undefined) {
        if (loops.has(node.loop)) {
          add(`${here}/loop`, `there is another loop "${node.loop}" at this level`);
        }
        loops.add(node.loop);
        if (names.has(node.loop) || /^[A-Z][A-Z0-9]{1,2}_[0-9]+$/.test(node.loop)) {
          add(
            `${here}/loop`,
            `"${node.loop}" has another meaning in a transaction set read as JSON: give the loop another name`,
          );
        }
        if (opensLoop) {
          add(here, "a loop must start with a segment, which opens it, and not with another loop");
        }
        walk(`${here}/structure`, node.structure ?? [], depth + 1, true);
        return;
      }
      if (opensLoop && (node.required !== undefined || node.max !== undefined)) {
        add(
          here,
          "the first segment of a loop opens it, and is there once in each: say on the loop itself whether it is required and how often it occurs",
        );
      }
      checkSegmentUse(here, node, document, add);
    });
  };
  walk(path, structure, 1, false);
  if (count > MAX_NODES) {
    add(path, `the structure has more than ${MAX_NODES} segments and loops`);
  }
}

/** The segment by which a node is known: itself, or the one that opens the loop. */
const openerOf = (node: NodeDocument): NodeDocument | undefined =>
  node.loop === undefined ? node : node.structure?.[0];

/**
 * Whether a segment goes to `first` although it may be meant for `second`, which comes right after it with the
 * same tag: always when the first takes any number, and for a single one when only the second is required.
 */
function hides(first: NodeDocument, second: NodeDocument): boolean {
  const [one, other] = [openerOf(first), openerOf(second)];
  return (
    one?.segment !== undefined &&
    one.segment === other?.segment &&
    one.when === undefined &&
    (first.max === "unlimited" || (first.required !== true && second.required === true))
  );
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
  const element = Object.hasOwn(document.elements, position.element)
    ? document.elements[position.element]
    : undefined;
  if (element === undefined) {
    return; // reported with the segment
  }
  const { codes, type, minLength, maxLength } = element;
  if (codes === undefined) {
    for (const value of node.when.is) {
      const wrong = checkValueOf(value, { type, min: minLength, max: maxLength });
      if (wrong !== null) {
        add(`${path}/when/is`, `"${value}" is not a value of "${position.element}": ${wrong}`);
      }
    }
    return;
  }
  const known = new Set(Array.isArray(codes) ? (codes as readonly string[]) : Object.keys(codes));
  for (const value of node.when.is.filter((one) => !known.has(one))) {
    add(`${path}/when/is`, `"${value}" is not a code of "${position.element}"`);
  }
}

type Level = keyof typeof CODES_BY_LEVEL;

/** The codes that are no issues, by the level they are for. */
const SPECIAL: Readonly<Record<Level, readonly string[]>> = {
  group: ["default", "notTaken"],
  transactionSet: ["default", "withSegmentErrors"],
  segment: ["default", "withElementErrors"],
  element: ["default"],
};

/** What is known at each place beside the facts of the group: elsewhere a fact would always be empty. */
const FACTS: Readonly<Record<TemplatePlace, RegExp>> = {
  groupStart: /^group\./,
  transactionSetStart: /^(group|transactionSet)\./,
  segmentError: /^(group|transactionSet|segment)\./,
  elementError: /^(group|transactionSet|element)\.|^segment\.(tag|position|loop)$/,
  transactionSetEnd: /^(group|transactionSet)\./,
  groupEnd: /^group\./,
};

/** An acknowledgement in which something could never be written is a mistake that nobody would see. */
function checkAcknowledgement(document: SchemaDocument, add: Add): void {
  const { acknowledgement } = document;
  if (acknowledgement === undefined) {
    return;
  }
  const path = "/acknowledgement";
  for (const [type, set] of Object.entries(document.transactionSets)) {
    if (set.group === acknowledgement.group && type !== acknowledgement.transactionSet) {
      add(
        `${path}/group`,
        `"${set.group}" is the group of the transaction set ${type} too, which would then never be acknowledged`,
      );
    }
  }
  for (const [level, codes] of Object.entries(acknowledgement.errorCodes ?? {})) {
    for (const code of Object.keys(codes)) {
      const at = `${path}/errorCodes/${level}/${code}`;
      if (SPECIAL[level as Level].includes(code)) {
        continue;
      }
      if (!isIssueCode(code)) {
        add(at, `"${code}" is not a code of docs/x12-validation-errors.md`);
      } else if (!CODES_BY_LEVEL[level as Level].has(code)) {
        const levels = Object.entries(CODES_BY_LEVEL).filter(([, known]) => known.has(code));
        add(
          at,
          levels.length === 0
            ? `"${code}" is never told in an acknowledgement`
            : `"${code}" is never found at this level, but at: ${levels.map(([name]) => name).join(", ")}`,
        );
      }
    }
  }
  for (const [place, templates] of Object.entries(acknowledgement.segments)) {
    templates.forEach(({ elements }, t) => {
      elements.forEach((element, e) => {
        const at = `${path}/segments/${place}/${t}/elements/${e}`;
        const values = "components" in element ? element.components : [element];
        values.forEach((value, c) => {
          const here = "components" in element ? `${at}/components/${c}` : at;
          if (!("from" in value)) {
            return;
          }
          if (!FACTS[place as TemplatePlace].test(value.from)) {
            add(here, `"${value.from}" is not known in ${place}: it would always be empty`);
          } else if (
            value.number !== undefined &&
            !/^(group|transactionSet)\.error$/.test(value.from)
          ) {
            add(
              here,
              `"${value.from}" has one value: \`number\` is for group.error and transactionSet.error`,
            );
          }
        });
      });
    });
  }
}
