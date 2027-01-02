import { elementName } from "./delimiters.ts";
import { type IssueCode, type IssueDraft, shown } from "./issues.ts";
import type { CompositeDef, ElementDef, RuleDocument, SegmentDef } from "./schema.ts";
import type { Component, Element, Segment } from "./segments.ts";

/*
 * The elements of a segment against their definitions: which must have a value, how often each may be
 * repeated, the type and the length of each value, its code, and the rules between elements.
 *
 * One value gives one issue: a value that is not of its type is not measured as well, and a code that is
 * not in its list is that and nothing else.
 */

export type ElementReport = (draft: Omit<IssueDraft, "segment" | "tag">) => void;

/** Blank counts as absent: a value made of spaces says nothing, wherever it is. */
export const isBlank = (text: string): boolean => /^ *$/.test(text);
export const hasText = (component: Component): boolean =>
  component.start < component.end && !isBlank(component.text());

/** "item (QLN04)", "size (component 3 of QLN04)". */
const label = (name: string, tag: string, element: number, component: number | null): string =>
  component === null
    ? `${name} (${elementName(tag, element)})`
    : `${name} (component ${component} of ${elementName(tag, element)})`;

export function checkElements(
  segment: Segment,
  definition: SegmentDef,
  report: ElementReport,
): void {
  const { tag } = segment;
  const elements = segment.elements;
  const present: boolean[] = [];
  definition.positions.forEach((position, i) => {
    const number = i + 1;
    const element = elements[i];
    const name = (position.element ?? position.composite).label;
    const repetitions = element === undefined ? [] : element.repetitions;
    let hasValue = false;
    repetitions.forEach((components, r) => {
      const place = { element: number, repetition: r === 0 ? null : r + 1 };
      const found =
        position.element === null
          ? checkComposite(components, position.composite, tag, place, report)
          : checkSimple(components, position.element, tag, place, report);
      hasValue = found || hasValue;
    });
    present.push(hasValue);
    if (!hasValue && position.required) {
      report({
        code: "MISSING_MANDATORY_ELEMENT",
        element: number,
        name: label(name, tag, number, null),
        expected: name,
        found: "nothing",
        id: (position.element ?? position.composite).id,
        offset: element?.start ?? segment.end - 1,
      });
    }
    // Like the separators at the end of a segment, those at the end of an element are harmless.
    const count = repetitions.findLastIndex((components) => components.some(hasText)) + 1;
    if (count > position.maxRepeat) {
      const first = repetitions[position.maxRepeat]?.[0];
      report({
        code: "ELEMENT_REPEATED_TOO_OFTEN",
        element: number,
        repetition: position.maxRepeat + 1,
        name: label(name, tag, number, null),
        expected: times(position.maxRepeat),
        found: times(count),
        id: (position.element ?? position.composite).id,
        offset: first?.start ?? (element as Element).start,
      });
    }
  });
  // Separators at the end that separate nothing are harmless; a value there has no definition.
  const extra = elements
    .slice(definition.positions.length)
    .find((element) => !element.empty && element.repetitions.some((one) => one.some(hasText)));
  if (extra !== undefined) {
    report({
      code: "UNEXPECTED_ELEMENT",
      element: extra.number,
      expected: counted(definition.positions.length, "element"),
      found: counted(elements.length, "element"),
      offset: extra.start,
    });
  }
  checkRules(definition.rules, present, (position, expected) => {
    const at = definition.positions[position - 1];
    const definedBy = at?.element ?? at?.composite;
    report({
      code: "ELEMENT_RULE_BROKEN",
      element: position,
      name: elementName(tag, position),
      expected: expected((n) => elementName(tag, n)),
      found: listed(present, (n) => elementName(tag, n)),
      ...(definedBy === undefined ? {} : { id: definedBy.id }),
      offset: elements[position - 1]?.start ?? segment.end - 1,
    });
  });
}

interface Place {
  readonly element: number;
  readonly repetition: number | null;
}

/** True when it has a value. */
function checkSimple(
  components: readonly Component[],
  definition: ElementDef,
  tag: string,
  place: Place,
  report: ElementReport,
): boolean {
  const [first, ...others] = components;
  const extra = others.find(hasText);
  if (extra !== undefined) {
    report({
      code: "UNEXPECTED_COMPONENT",
      ...place,
      component: components.indexOf(extra) + 1,
      name: label(definition.label, tag, place.element, null),
      expected: "a simple value",
      found: counted(components.length, "component"),
      id: definition.id,
      offset: extra.start,
    });
  }
  const text = first?.text() ?? "";
  if (first === undefined || isBlank(text)) {
    return extra !== undefined;
  }
  checkValue(text, first, definition, tag, { ...place, component: null }, report);
  return true;
}

/** True when one of its components has a value. */
function checkComposite(
  components: readonly Component[],
  definition: CompositeDef,
  tag: string,
  place: Place,
  report: ElementReport,
): boolean {
  const texts = components.map((component) => component.text());
  const present = definition.components.map((_component, c) => !isBlank(texts[c] ?? ""));
  const extra = components.findIndex(
    (component, c) => c >= definition.components.length && hasText(component),
  );
  if (extra < 0 && !present.includes(true)) {
    return false;
  }
  const end = components[components.length - 1]?.end ?? 0;
  definition.components.forEach(({ element, required }, c) => {
    const component = components[c];
    const at = { ...place, component: c + 1 };
    if (component !== undefined && present[c] === true) {
      checkValue(texts[c] as string, component, element, tag, at, report);
    } else if (required) {
      report({
        code: "MISSING_MANDATORY_ELEMENT",
        ...at,
        name: label(element.label, tag, place.element, c + 1),
        expected: element.label,
        found: "nothing",
        id: element.id,
        offset: component?.start ?? end,
      });
    }
  });
  if (extra >= 0) {
    report({
      code: "UNEXPECTED_COMPONENT",
      ...place,
      component: extra + 1,
      name: label(definition.label, tag, place.element, null),
      expected: counted(definition.components.length, "component"),
      found: counted(components.length, "component"),
      id: definition.id,
      offset: (components[extra] as Component).start,
    });
  }
  checkRules(definition.rules, present, (position, expected) => {
    const name = (n: number): string => `component ${n} of ${elementName(tag, place.element)}`;
    report({
      code: "ELEMENT_RULE_BROKEN",
      ...place,
      component: position,
      name: name(position),
      expected: expected(name),
      found: listed(present, name),
      id: definition.components[position - 1]?.element.id ?? definition.id,
      offset: components[position - 1]?.start ?? end,
    });
  });
  return true;
}

// --- One value ------------------------------------------------------------------------------

function checkValue(
  text: string,
  at: Component,
  definition: ElementDef,
  tag: string,
  place: Place & { readonly component: number | null },
  report: ElementReport,
): void {
  const common = {
    ...place,
    name: label(definition.label, tag, place.element, place.component),
    id: definition.id,
    offset: at.start,
  };
  if (definition.codes !== null) {
    if (!definition.codes.has(text)) {
      report({
        ...common,
        code: "UNKNOWN_CODE",
        expected: "a code of its list",
        found: shown(text),
      });
    }
    return; // the length and the type of a code are those of its list
  }
  const wrong = misfit(text, definition);
  if (wrong !== null) {
    report({ ...common, ...wrong });
  }
}

/** What is wrong with the type or the length of a value, or null. */
function misfit(
  text: string,
  { type, min, max }: Pick<ElementDef, "type" | "min" | "max">,
): { code: IssueCode; expected: string; found: string } | null {
  const expected = TYPES[type](text);
  if (expected !== null) {
    return { code: "INVALID_DATA_TYPE", expected, found: shown(text) };
  }
  const isNumber = type === "integer" || type === "decimal";
  const length = isNumber ? digitsIn(text) : charactersIn(text);
  if (length >= min && length <= max) {
    return null;
  }
  const isLong = length > max;
  const unit = isNumber ? "digit" : "character";
  return {
    code: isLong ? "VALUE_TOO_LONG" : "VALUE_TOO_SHORT",
    expected: counted(isLong ? max : min, unit),
    found: counted(length, unit),
  };
}

/** For a schema: why a code could not be a value of its element, in words, or null. */
export function checkValueOf(
  text: string,
  definition: Pick<ElementDef, "type" | "min" | "max">,
): string | null {
  const wrong = misfit(text, definition);
  if (wrong === null) {
    return null;
  }
  switch (wrong.code) {
    case "VALUE_TOO_LONG":
      return `it has ${wrong.found}, and at most ${wrong.expected} are allowed`;
    case "VALUE_TOO_SHORT":
      return `it has ${wrong.found}, and at least ${wrong.expected} are needed`;
    default:
      return `it must be ${wrong.expected}`;
  }
}

/** For each type, what the value should have been, or null when it is right. */
const TYPES: Readonly<Record<ElementDef["type"], (text: string) => string | null>> = {
  text: () => null,
  integer: (text) => (/^-?[0-9]+$/.test(text) ? null : "a whole number"),
  // A point needs a digit on one side of it at least: "12.", ".5".
  decimal: (text) =>
    // Written so that a digit can be matched in one way only: a value can have 250,000 of them.
    /^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(text) ? null : "a number, with a point if need be",
  date: (text) => (isDate(text) ? null : "a date as CCYYMMDD or YYMMDD"),
  time: (text) => (isTime(text) ? null : "a time as HHMM, HHMMSS or with decimals of a second"),
};

function isDate(text: string): boolean {
  const match = /^([0-9]{2})?([0-9]{2})([0-9]{2})([0-9]{2})$/.exec(text);
  if (match === null) {
    return false;
  }
  // Without a century, 00 is 2000, a leap year: 29 February 1900 is never refused, nor was it a day.
  const year = Number(`${match[1] ?? "20"}${match[2]}`);
  const month = Number(match[3]);
  const day = Number(match[4]);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

const isTime = (text: string): boolean =>
  /^(?:[01][0-9]|2[0-3])[0-5][0-9](?:[0-5][0-9][0-9]{0,2})?$/.test(text);

function digitsIn(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    count += code >= 0x30 && code <= 0x39 ? 1 : 0;
  }
  return count;
}

/** Characters as people count them, more or less: one outside the first 65,536 is one, not two. */
function charactersIn(text: string): number {
  let count = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    count -= code >= 0xdc00 && code <= 0xdfff ? 1 : 0;
  }
  return count;
}

// --- Rules between elements -----------------------------------------------------------------

type Name = (position: number) => string;

/**
 * Checks each rule against which positions have a value, and reports a broken one at the first position
 * that is missing, or the second that is there when only one may be.
 */
function checkRules(
  rules: readonly RuleDocument[],
  present: readonly boolean[],
  broken: (position: number, expected: (name: Name) => string) => void,
): void {
  const has = (position: number): boolean => present[position - 1] === true;
  for (const rule of rules) {
    if ("allOrNone" in rule) {
      const missing = rule.allOrNone.find((position) => !has(position));
      if (missing !== undefined && rule.allOrNone.some(has)) {
        broken(missing, (name) => `${all(rule.allOrNone, name, "and")} together, or none of them`);
      }
    } else if ("atLeastOne" in rule) {
      if (!rule.atLeastOne.some(has)) {
        broken(rule.atLeastOne[0] as number, (name) => all(rule.atLeastOne, name, "or"));
      }
    } else if ("atMostOne" in rule) {
      const second = rule.atMostOne.filter(has)[1];
      if (second !== undefined) {
        broken(second, (name) => `only one of ${all(rule.atMostOne, name, "and")}`);
      }
    } else if (!has(rule.ifPresent)) {
      // Nothing is asked for.
    } else if ("thenAll" in rule) {
      const missing = rule.thenAll.find((position) => !has(position));
      if (missing !== undefined) {
        broken(missing, (name) => `${all(rule.thenAll, name, "and")} with ${name(rule.ifPresent)}`);
      }
    } else if (!rule.thenAtLeastOne.some(has)) {
      broken(
        rule.thenAtLeastOne[0] as number,
        (name) => `${all(rule.thenAtLeastOne, name, "or")} with ${name(rule.ifPresent)}`,
      );
    }
  }
}

/** "QLN02, QLN03 and QLN05". */
function all(positions: readonly number[], name: Name, word: "and" | "or"): string {
  const names = positions.map(name);
  const last = names.pop() as string;
  return names.length === 0 ? last : `${names.join(", ")} ${word} ${last}`;
}

/** The positions that have a value, for "found". */
function listed(present: readonly boolean[], name: Name): string {
  const positions = present.flatMap((has, i) => (has ? [i + 1] : []));
  return positions.length === 0 ? "none of them" : all(positions, name, "and");
}

const counted = (count: number, unit: string): string =>
  `${count} ${unit}${count === 1 ? "" : "s"}`;

const times = (count: number): string => (count === 1 ? "once" : `${count} times`);
