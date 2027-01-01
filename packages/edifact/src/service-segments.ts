import type { IssueSink } from "./envelope.ts";
import { type IssueDraft, shown } from "./issues.ts";
import type { LineColumn } from "./line-index.ts";
import type { Element, Segment } from "./tree.ts";

/*
 * The data of the segments that wrap the messages: UNB, UNG, UNH, UNT, UNE and UNZ. ISO 9735 itself
 * defines them, so they are checked without a registry, against the table below: what is mandatory,
 * how long a value may be, and that nothing is written where the segment has no place for it. A
 * value in a place that does not exist would otherwise be left out without a word: a sender that
 * holds a separator nobody released is read as its first half.
 *
 * The table is written by hand from the syntax rules, as the rest of the engine is; it holds nothing
 * of the UN/EDIFACT directories (ADR 7), which describe the messages and not their envelope.
 * Versions 3 and 4 differ in a few lengths and in what version 4 added at the end. The table has
 * the longer of the two, since a value that the other version allows does no harm; only what is
 * written differently (the date) and what version 4 made optional (most of UNG) follow the version
 * that UNB names.
 */

/**
 * A value: `an14` is up to 14 characters, `n1` a digit, `a1` a letter. Without a number, its length
 * is the matter of another check, which says more: a count that is compared with what was counted, a
 * reference with the one it repeats, the name of a character set, a date.
 */
interface ValueRule {
  readonly name: string;
  readonly type: "a" | "an" | "n";
  readonly max: number;
  readonly mandatory: boolean;
  /**
   * The value names something: the interchange, a party, the message or its type. One that is too
   * long is an error (`an14!`): another system cuts it, and two names become one. A partner's rule on
   * the code does not change that: it is written for the long texts of its messages. The others are
   * read as they are, and too long is a warning.
   */
  readonly key: boolean;
}

interface ElementRule {
  readonly name: string;
  /** Always, or only before syntax version 4. */
  readonly mandatory: boolean | "before 4";
  /** One value for a simple data element, which has no components. */
  readonly values: readonly ValueRule[];
  readonly composite: boolean;
}

const value = (name: string, format: string, mandatory = false): ValueRule => {
  const [, type, digits, mark] = /^(an|a|n)(\d*)(!?)$/.exec(format) as unknown as string[];
  const max = digits === "" ? Number.POSITIVE_INFINITY : Number(digits);
  return { name, type: type as ValueRule["type"], max, mandatory, key: mark === "!" };
};
const simple = (
  name: string,
  format: string,
  mandatory: ElementRule["mandatory"] = false,
): ElementRule => ({ name, mandatory, composite: false, values: [value(name, format, true)] });
const composite = (
  name: string,
  mandatory: ElementRule["mandatory"],
  ...values: ValueRule[]
): ElementRule => ({ name, mandatory, composite: true, values });

const party = (who: string): ElementRule =>
  composite(
    who,
    true,
    value(`${who} identification`, "an35!", true),
    value(`${who} qualifier`, "an4!"),
    value(`${who} internal address`, "an35"),
    value(`${who} internal sub-address`, "an35"),
  );
const application = (who: string): ElementRule =>
  composite(
    who,
    "before 4",
    value(`${who} identification`, "an35!", true),
    value(`${who} qualifier`, "an4!"),
  );
/** The one composite whose values mean something here: see `#prepared`. */
const PREPARED = "date and time of preparation";
const prepared = (mandatory: ElementRule["mandatory"]): ElementRule =>
  composite(
    PREPARED,
    mandatory,
    value("date of preparation", "n", true),
    value("time of preparation", "n", true),
  );
const subset = (what: string): ElementRule =>
  composite(
    what,
    false,
    value(`${what} identification`, "an14", true),
    value(`${what} version number`, "an3"),
    value(`${what} release number`, "an3"),
    value(`${what} agency`, "an3"),
  );

const SERVICE_SEGMENTS: Readonly<Record<string, readonly ElementRule[]>> = {
  UNB: [
    composite(
      "syntax identifier",
      true,
      value("syntax identifier", "an", true),
      value("syntax version", "an", true),
      value("service code list directory version", "an6"),
      value("character encoding", "an"),
      value("syntax release number", "an2"),
    ),
    party("sender"),
    party("recipient"),
    prepared(true),
    simple("interchange control reference", "an14!", true),
    composite(
      "recipient reference or password",
      false,
      value("recipient reference or password", "an14", true),
      value("recipient reference or password qualifier", "an2"),
    ),
    simple("application reference", "an14"),
    simple("processing priority", "a1"),
    simple("acknowledgement request", "n1"),
    simple("interchange agreement identifier", "an35"),
    simple("test indicator", "n1"),
  ],
  UNZ: [
    simple("interchange control count", "n", true),
    simple("interchange control reference", "an", true),
  ],
  UNG: [
    simple("functional group identification", "an6", "before 4"),
    application("sender"),
    application("recipient"),
    prepared("before 4"),
    simple("group reference number", "an14!", true),
    simple("controlling agency", "an3", "before 4"),
    composite(
      "message version",
      "before 4",
      value("message version number", "an3", true),
      value("message release number", "an3", true),
      value("association assigned code", "an6"),
    ),
    simple("application password", "an14"),
  ],
  UNE: [simple("group message count", "n", true), simple("group reference number", "an", true)],
  UNH: [
    simple("message reference number", "an14!", true),
    composite(
      "message identifier",
      true,
      value("message type", "an6!", true),
      value("message version number", "an3!", true),
      value("message release number", "an3!", true),
      value("controlling agency", "an3!", true),
      value("association assigned code", "an6"),
      value("code list directory version number", "an6"),
      value("message type sub-function", "an6"),
    ),
    simple("common access reference", "an35"),
    composite(
      "status of the transfer",
      false,
      value("sequence of transfers", "n2", true),
      value("first and last transfer", "a1"),
    ),
    subset("message subset"),
    subset("implementation guideline"),
    subset("scenario"),
  ],
  UNT: [simple("segment count", "n", true), simple("message reference number", "an", true)],
};

/** Whether an element of one of these segments is a simple data element, which has no components. */
export const isSimpleElement = (tag: string, element: number): boolean =>
  SERVICE_SEGMENTS[tag]?.[element - 1]?.composite === false;

/** The name of the first element of a closing segment: its count. */
export const countName = (tag: string): string => SERVICE_SEGMENTS[tag]?.[0]?.name ?? "the count";

const DIGITS = /^[0-9]+$/;
const LETTERS = /^[A-Za-z]+$/;

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Characters, and not the units of UTF-16 that JavaScript counts. */
function lengthOf(text: string): number {
  let length = 0;
  for (const _char of text) {
    length++;
  }
  return length;
}

/** The checker of one segment: the table, and where what it finds goes. */
class ServiceSegmentCheck {
  readonly #segment: Segment;
  readonly #version: string | null;
  readonly #version4: boolean | null;
  readonly #sink: IssueSink;
  readonly #locate: (offset: number) => LineColumn;

  constructor(
    segment: Segment,
    version: string | null,
    sink: IssueSink,
    locate: (offset: number) => LineColumn,
  ) {
    this.#segment = segment;
    this.#version = version;
    // Null when the version is not known, or is none that exists: what depends on it is let be.
    this.#version4 = version === "4" ? true : /^[123]$/.test(version ?? "") ? false : null;
    this.#sink = sink;
    this.#locate = locate;
  }

  run(rules: readonly ElementRule[]): void {
    const segment = this.#segment;
    for (let e = 1; e <= rules.length; e++) {
      const rule = rules[e - 1] as ElementRule;
      const element = segment.element(e);
      if (element === undefined && rule.mandatory === false) {
        continue;
      }
      const components = element?.components ?? [];
      if (!components.some((component) => !component.empty)) {
        // A composite that is absent or empty is one problem, not one for each of its components.
        if (
          rule.mandatory === true ||
          (rule.mandatory === "before 4" && this.#version4 === false)
        ) {
          this.#missing(e, null, rule.name, element?.start ?? segment.end - 1);
        }
      } else {
        this.#values(e, rule, element as Element);
      }
      if (element?.repeated === true) {
        this.#repeated(e, element);
      }
    }
    this.#extraElements(rules.length);
  }

  #add(draft: Omit<IssueDraft, "segment" | "tag" | "layer">): void {
    const { number: segment, tag } = this.#segment;
    this.#sink.add({ ...draft, segment, tag, layer: "envelope" }, this.#locate);
  }

  #missing(element: number, component: number | null, expected: string, offset: number): void {
    this.#add({
      code: "MISSING_MANDATORY_ELEMENT",
      element,
      component,
      expected,
      found: "nothing",
      offset,
    });
  }

  #values(e: number, rule: ElementRule, element: Element): void {
    const components = element.components;
    for (let c = 1; c <= rule.values.length; c++) {
      const { name, type, max, mandatory, key } = rule.values[c - 1] as ValueRule;
      const component = components[c - 1];
      if (component === undefined || component.empty) {
        if (mandatory) {
          this.#missing(e, c, name, component?.start ?? element.end);
        }
        continue;
      }
      if (type === "an" && component.end - component.start <= max) {
        continue; // as many bytes as it may have characters: nothing to decode
      }
      if (e === 1 && /^UN[TEZ]$/.test(this.#segment.tag)) {
        continue; // a count: whoever counts says what is wrong with it
      }
      const at = { element: e, component: rule.composite ? c : null, offset: component.start };
      const text = component.text();
      if ((type === "n" && !DIGITS.test(text)) || (type === "a" && !LETTERS.test(text))) {
        this.#add({
          ...at,
          code: "INVALID_DATA_TYPE",
          severity: "warning",
          name: `the ${name}`,
          expected: type === "n" ? "a number of digits only" : "a letter",
          found: shown(text),
        });
      } else if (text.length > max && lengthOf(text) > max) {
        this.#add({
          ...at,
          code: "VALUE_TOO_LONG",
          ...(key ? { fixed: true } : { severity: "warning" as const }),
          name: `the ${name}`,
          expected: plural(max, "character"),
          found: plural(lengthOf(text), "character"),
        });
      }
    }
    const extra = components.findIndex((one, i) => i >= rule.values.length && !one.empty);
    if (extra >= 0) {
      this.#add({
        code: "UNEXPECTED_COMPONENT",
        element: e,
        component: extra + 1,
        expected: rule.composite
          ? `at most ${plural(rule.values.length, "component")}`
          : "no components",
        found: plural(components.length, "component"),
        offset: components[extra]?.start ?? element.start,
      });
    }
    if (rule.name === PREPARED) {
      this.#prepared(e, element);
    }
  }

  /** No data element of these segments repeats, in any version: the second value would be lost. */
  #repeated(e: number, element: Element): void {
    const second = element.repetitions[1]?.[0]?.start ?? element.start;
    this.#add(
      this.#version4 === false
        ? {
            code: "REPETITION_NOT_ALLOWED",
            element: e,
            repetition: 2,
            found: this.#version,
            offset: second,
          }
        : {
            code: "ELEMENT_REPEATED_TOO_OFTEN",
            element: e,
            repetition: 2,
            expected: "at most once",
            found: `${element.repetitions.length} times`,
            offset: second,
          },
    );
  }

  #extraElements(known: number): void {
    if (this.#segment.element(known + 1) === undefined) {
      return;
    }
    const elements = this.#segment.elements;
    const extra = elements.findIndex(
      (element, i) => i >= known && element.components.some((component) => !component.empty),
    );
    if (extra >= 0) {
      this.#add({
        code: "UNEXPECTED_ELEMENT",
        element: extra + 1,
        expected: `at most ${plural(known, "element")}`,
        found: plural(elements.length, "element"),
        offset: elements[extra]?.start ?? this.#segment.start,
      });
    }
  }

  /**
   * The date and time of preparation. Nothing of a message depends on it, so one that is wrong, or
   * written as another version writes it, is a warning.
   */
  #prepared(e: number, element: Element): void {
    const [date, time] = element.components;
    const wanted = this.#version4 === true ? "CCYYMMDD" : "YYMMDD";
    if (date !== undefined && !date.empty && this.#version4 !== null) {
      const text = date.text();
      if (DIGITS.test(text) && !(text.length === wanted.length && isDate(text))) {
        this.#notDate(e, 1, "date", wanted, text, date.start);
      }
    }
    if (time !== undefined && !time.empty) {
      const text = time.text();
      if (DIGITS.test(text) && !/^([01][0-9]|2[0-3])[0-5][0-9]$/.test(text)) {
        this.#notDate(e, 2, "time", "HHMM", text, time.start);
      }
    }
  }

  #notDate(
    element: number,
    component: number,
    what: string,
    wanted: string,
    text: string,
    offset: number,
  ): void {
    this.#add({
      code: "INVALID_DATE_TIME",
      element,
      component,
      name: what,
      expected: wanted,
      found: shown(text),
      offset,
    });
  }
}

/** Whether YYMMDD or CCYYMMDD is a day of the calendar. */
function isDate(text: string): boolean {
  const year = Number(text.length === 8 ? text.slice(0, 4) : `20${text.slice(0, 2)}`);
  const month = Number(text.slice(-4, -2));
  const day = Number(text.slice(-2));
  const at = new Date(Date.UTC(year, month - 1, day));
  return at.getUTCMonth() === month - 1 && at.getUTCDate() === day;
}

/**
 * Checks the data of an envelope segment against what ISO 9735 says of it. `version` is the one that
 * UNB names, null without a UNB.
 */
export function checkServiceSegment(
  segment: Segment,
  version: string | null,
  sink: IssueSink,
  locate: (offset: number) => LineColumn,
): void {
  const rules = SERVICE_SEGMENTS[segment.tag];
  if (rules !== undefined) {
    new ServiceSegmentCheck(segment, version, sink, locate).run(rules);
  }
}
