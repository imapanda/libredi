import type { Message, Segment, Separators } from "@libredi/edifact";
import { alignSequences } from "@libredi/erp-formats";
import {
  canonicalNumber,
  isDay,
  isDayFormat,
  isPreparationTime,
  isReference,
  NUMBERS,
  ORDERED_BY_QUALIFIER,
  QUALIFIED,
  type RuleName,
  type Rules,
  STARTS_ANOTHER,
} from "./edifact-rules.ts";

/*
 * Compares an EDIFACT message that Libredi wrote with the one another tool wrote for the same
 * document: segment by segment, element by element, the envelope included. What legitimately
 * differs between two tools is not a difference, by rules that each have a name, a reason and a
 * switch (edifact-rules.ts), and never in silence: every pair of values that a rule takes as equal
 * is in `absorbed`, with the name of the rule, so that a person can check what was let through.
 */

/** An `ignore` of the comparison, as written after the name of the rule. */
type IgnoreName = `ignore ${string}`;

/** A value of a segment: its place, as written, and as compared. */
interface Cell {
  readonly element: number;
  readonly repetition: number;
  readonly component: number;
  readonly raw: string;
  /**
   * What is compared: two cells are equal when their values are. Its first character says what it
   * is (see VALUE), so that no text of a file is ever taken for what a rule makes of another one.
   * Empty for a cell that is left out, as for one that is not there.
   */
  readonly value: string;
  /** The rule that made `value` something else than `raw`. */
  readonly rule?: RuleName | IgnoreName;
  /** Why the value was not read as a number, when it looks like one. */
  readonly reason?: string;
}

interface Line {
  readonly tag: string;
  readonly qualifier: string | undefined;
  /** The place of the segment in its message, UNH being 1; 0 for UNB and UNG. */
  readonly number: number;
  /** The line of the document the segment is under, such as `LIN 3`. */
  readonly within: string | undefined;
  readonly cells: ReadonlyMap<string, Cell>;
  /** The whole segment is left out of the comparison, by this rule. */
  readonly ignored: IgnoreName | undefined;
  readonly signature: string;
  readonly text: string;
  /** How many separators it has for what is empty at its end, or at the end of a composite. */
  readonly trailing: number;
}

/** What to leave out: a segment, one of its elements or one component, as `DTM+137.1.2`. */
export interface Target {
  readonly text: string;
  readonly tag: string;
  readonly qualifier: string | undefined;
  readonly element: number | undefined;
  readonly component: number | undefined;
}

export class TargetError extends Error {}

/** Reads `TAG[+qualifier][.element[.component]]`. */
export function parseTarget(text: string): Target {
  const match = /^([A-Z]{3})(?:\+([^.+]{1,35}))?(?:\.([1-9][0-9]?)(?:\.([1-9][0-9]?))?)?$/.exec(
    text,
  );
  if (!match) {
    throw new TargetError(
      `${text} is not a segment, an element or a component, such as FTX, UNB.7 or DTM+137.1.2`,
    );
  }
  const number = (part: string | undefined) => (part === undefined ? undefined : Number(part));
  return {
    text,
    tag: match[1] as string,
    qualifier: match[2],
    element: number(match[3]),
    component: number(match[4]),
  };
}

/** Where a segment is, for a person and for a report. */
interface Place {
  readonly segment: string;
  readonly qualifier?: string;
  readonly within?: string;
}

/** A value and the segment it is in, by its place in the message (UNH is 1, UNB is 0). */
interface Found {
  readonly number: number;
  readonly value: string;
}

export type EdifactDifference =
  | (Place & {
      readonly kind: "element";
      readonly element: number;
      readonly component: number;
      /** From 2: the repetition of the element, in syntax 4. */
      readonly repetition?: number;
      readonly ours: Found;
      readonly theirs: Found;
      readonly reason?: string;
    })
  | (Place & {
      readonly kind: "onlyOurs" | "onlyTheirs";
      readonly number: number;
      readonly text: string;
    })
  /** The same segment in both, at places that are not the same. */
  | (Place & {
      readonly kind: "moved";
      readonly ours: { readonly number: number };
      readonly theirs: { readonly number: number };
      readonly text: string;
    })
  /** The file of one side does not hold together: a wrong count, a reference that does not match. */
  | {
      readonly kind: "envelope";
      readonly side: "ours" | "theirs";
      readonly code: string;
      readonly message: string;
    }
  /** How it is written, with the rule that takes it as equal turned off. */
  | {
      readonly kind: "writing";
      readonly what: string;
      readonly ours: string;
      readonly theirs: string;
    };

/** Two values, places or ways of writing that a rule took as equal. */
export interface Absorbed extends Partial<Place> {
  readonly rule: RuleName | IgnoreName;
  /** What they are, when they are not the values of an element. */
  readonly what?: string;
  readonly element?: number;
  readonly component?: number;
  readonly ours: string;
  readonly theirs: string;
}

export interface EdifactOptions {
  readonly rules: Rules;
  readonly ignore: readonly Target[];
}

/** A message, and what is compared around it. */
export interface MessageSide {
  readonly message: Message;
  /** How many messages its interchange holds. */
  readonly messagesInInterchange: number;
  /** How it is written, by what: the line breaks, UNA, and what else changes no value. */
  readonly written: Readonly<Record<string, string>>;
  /** UNE and UNZ of the group and of the interchange it is in, as far as the file has them. */
  readonly trailers: readonly Segment[];
  /** What is wrong with its envelope. */
  readonly problems: readonly { readonly code: string; readonly message: string }[];
}

export interface MessageComparison {
  readonly result: "identical" | "different";
  /** The segments of each message, UNH and UNT included. */
  readonly segments: { readonly ours: number; readonly theirs: number };
  readonly differences: readonly EdifactDifference[];
  readonly absorbed: readonly Absorbed[];
  /** False when the messages differ too much to be aligned: paired by what the segments are. */
  readonly aligned: boolean;
}

/** The kinds of values, by their first character. */
const VALUE = {
  /** The text, as the file has it. */
  text: "=",
  /** The text and the bytes, where some are no character of the character set. */
  bytes: "!",
  /** A number, canonical. */
  number: "#",
  /** A day. */
  day: "@",
  /** Anything that a rule takes as equal to anything else of its kind. */
  any: "~",
} as const;

const matches = (target: Target, tag: string, qualifier: string | undefined) =>
  target.tag === tag && (target.qualifier === undefined || target.qualifier === qualifier);

/**
 * A segment as a person writes it, with the default service characters, without the separators of
 * what is empty at the end of it and of its composites; and how many of those the file has.
 */
function textOf(segment: Segment): { text: string; trailing: number } {
  let trailing = 0;
  const join = (parts: string[], separator: string) => {
    let count = parts.length;
    while (count > 0 && parts[count - 1] === "") count--;
    // One part, empty, is a value that is not there: no separator was written for it.
    trailing += Math.min(parts.length - count, Math.max(0, parts.length - 1));
    return parts.slice(0, count).join(separator);
  };
  const elements = segment.elements.map(({ repetitions }) =>
    join(
      repetitions.map((repetition) =>
        join(
          repetition.map((component) => component.text().replaceAll(/[?'+:]/g, "?$&")),
          ":",
        ),
      ),
      "*",
    ),
  );
  return { text: join([segment.tag, ...elements], "+"), trailing };
}

/** What the rules need to know of a cell besides its text. */
interface Context {
  readonly tag: string;
  readonly qualifier: string | undefined;
  readonly decimalMark: string;
  /** The format of the date, of a DTM. */
  readonly dateFormat: string | undefined;
}

/**
 * A text as it is. What could not be decoded shows as U+FFFD, whatever its bytes were: they are
 * then part of the value, or two different texts would be equal.
 */
function textValue(raw: string, bytes: () => Uint8Array): Pick<Cell, "value" | "reason"> {
  if (!raw.includes("\ufffd")) return { value: `${VALUE.text}${raw}` };
  const hex = Buffer.from(bytes()).toString("hex");
  return {
    value: `${VALUE.bytes}${hex}`,
    reason: `holds bytes that are no character of its character set: ${hex} in hexadecimal`,
  };
}

const INTERCHANGE_REFERENCES = new Set(["UNB.5.1", "UNG.5.1", "UNE.2.1", "UNZ.2.1"]);
/** The segments that end a message, a group or an interchange: their first value is a count. */
const COUNTED: ReadonlySet<string> = new Set(["UNT", "UNE", "UNZ"]);

/** The value of a cell under the rules; undefined when none has a say, and the text counts. */
function byRule(
  { tag, qualifier, decimalMark, dateFormat }: Context,
  element: number,
  component: number,
  raw: string,
  { rules, ignore }: EdifactOptions,
): Pick<Cell, "value" | "rule" | "reason"> | undefined {
  const ignored = ignore.find(
    (target) =>
      target.element === element &&
      (target.component === undefined || target.component === component) &&
      matches(target, tag, qualifier),
  );
  if (ignored !== undefined) return { value: "", rule: `ignore ${ignored.text}` };
  const place = `${tag}.${element}.${component}`;
  // What each side gives on its own is taken as equal only where it is what it must be: a
  // reference that is too long, or a time that is none, still shows. So does one that is missing.
  if (INTERCHANGE_REFERENCES.has(place)) {
    return rules["interchange-reference"] && isReference(raw)
      ? { value: `${VALUE.any}reference`, rule: "interchange-reference" }
      : undefined;
  }
  if (place === "UNH.1.1" || place === "UNT.2.1") {
    return rules["message-reference"] && isReference(raw)
      ? { value: `${VALUE.any}reference`, rule: "message-reference" }
      : undefined;
  }
  if ((tag === "UNB" || tag === "UNG") && element === 4) {
    return rules["preparation-time"] && isPreparationTime(component, raw)
      ? { value: `${VALUE.any}time`, rule: "preparation-time" }
      : undefined;
  }
  if (rules["document-time"] && tag === "DTM" && qualifier === "137" && element === 1) {
    if (component === 2 && isDay(raw, dateFormat)) {
      return { value: `${VALUE.day}${raw.slice(0, 8)}`, rule: "document-time" };
    }
    if (component === 3 && isDayFormat(raw)) {
      return { value: `${VALUE.any}day`, rule: "document-time" };
    }
  }
  if (rules.numbers && NUMBERS.has(place)) {
    const number = canonicalNumber(raw, decimalMark);
    if (number === undefined) return undefined;
    if ("reason" in number) return { value: `${VALUE.text}${raw}`, reason: number.reason };
    return { value: `${VALUE.number}${number.value}`, rule: "numbers" };
  }
  return undefined;
}

/** The segments of a message with its envelope, as compared. */
function linesOf({ message, trailers }: MessageSide, options: EdifactOptions): Line[] {
  const { interchange, ung } = message;
  const decimalMark = String.fromCharCode(interchange.separators.decimalMark);
  let within: string | undefined;
  const line = (segment: Segment, number: number): Line => {
    const { tag } = segment;
    const qualifier = QUALIFIED.has(tag) ? segment.text(1, 1) || undefined : undefined;
    const opens = tag === "LIN" || tag === "UCM";
    if (opens) within = `${tag} ${segment.text(1, 1) ?? ""}`.trim();
    else if (tag === "UNS" || tag === "UNT") within = undefined;
    const context = {
      tag,
      qualifier,
      decimalMark,
      dateFormat: tag === "DTM" ? segment.text(1, 3) : undefined,
    };
    const cells = new Map<string, Cell>();
    for (const [e, { repetitions }] of segment.elements.entries()) {
      for (const [r, repetition] of repetitions.entries()) {
        for (const [c, component] of repetition.entries()) {
          const raw = component.text();
          // A count is checked with what it counts on its own side (MessageSide.problems): a
          // segment more or less is a difference already. How it is written: see compareMessages.
          if (raw === "" || (COUNTED.has(tag) && e === 0 && r === 0 && c === 0)) continue;
          const place = { element: e + 1, repetition: r + 1, component: c + 1 };
          cells.set(`${e + 1}.${r + 1}.${c + 1}`, {
            ...place,
            raw,
            ...(byRule(context, place.element, place.component, raw, options) ??
              textValue(raw, () => component.bytes())),
          });
        }
      }
    }
    const ignored = options.ignore.find(
      (target) => target.element === undefined && matches(target, tag, qualifier),
    );
    return {
      tag,
      qualifier,
      number,
      within: opens ? undefined : within,
      cells,
      ignored: ignored === undefined ? undefined : `ignore ${ignored.text}`,
      signature: JSON.stringify([
        tag,
        ...[...cells]
          .filter(([, cell]) => cell.value !== "")
          .map(([key, cell]) => [key, cell.value]),
      ]),
      ...textOf(segment),
    };
  };
  return [
    ...(interchange.unb === null ? [] : [line(interchange.unb, 0)]),
    ...(ung === null ? [] : [line(ung, 0)]),
    ...message.segments.map((segment, i) => line(segment, i + 1)),
    ...trailers.map((segment, i) => line(segment, message.segments.length + i + 1)),
  ];
}

/** Segments of one tag that follow each other directly, sorted by their qualifier. */
interface Run {
  readonly tag: string;
  readonly within: string | undefined;
  /** Their qualifiers, as the file has them and sorted. */
  readonly written: string;
  readonly sorted: string;
}

/**
 * With the rule `qualified-order`: sorts the segments of one tag that follow each other directly by
 * their qualifier, keeping those of one qualifier in their order. Never across another segment: a
 * date moved to another line stays moved. Nor is the last of them moved when the segment after may
 * be about it, as the date of a reference.
 */
function sortRuns(lines: Line[], on: boolean): { lines: Line[]; runs: Run[] } {
  const runs: Run[] = [];
  if (!on) return { lines, runs };
  const result: Line[] = [];
  for (let start = 0; start < lines.length; ) {
    const first = lines[start] as Line;
    let end = start + 1;
    while (end < lines.length && (lines[end] as Line).tag === first.tag) end++;
    const run = lines.slice(start, end);
    start = end;
    if (run.length > 1 && ORDERED_BY_QUALIFIER.has(first.tag)) {
      const names = () => run.map((line) => line.qualifier ?? "").join(", ");
      const written = names();
      const after = lines[end];
      const last = after === undefined || STARTS_ANOTHER.has(after.tag) ? [] : [run.pop() as Line];
      run.sort((a, b) => {
        const [x, y] = [a.qualifier ?? "", b.qualifier ?? ""];
        return x < y ? -1 : x > y ? 1 : 0;
      });
      run.push(...last);
      runs.push({ tag: first.tag, within: first.within, written, sorted: names() });
    }
    result.push(...run);
  }
  return { lines: result, runs };
}

const placeOf = (line: Pick<Line, "tag" | "within"> & { qualifier?: string | undefined }) => ({
  segment: line.tag,
  ...(line.qualifier === undefined ? {} : { qualifier: line.qualifier }),
  ...(line.within === undefined ? {} : { within: line.within }),
});

const moved = (ours: Line, theirs: Line): EdifactDifference => ({
  kind: "moved",
  ...placeOf(ours),
  ours: { number: ours.number },
  theirs: { number: theirs.number },
  text: ours.text,
});

/** The indexes of a longest run of these numbers that only goes up, whatever is between them. */
function increasing(numbers: readonly number[]): Set<number> {
  // For each length, the index of the smallest number that ends such a run (patience sorting).
  const ends: number[] = [];
  const before: number[] = [];
  for (const [i, number] of numbers.entries()) {
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((numbers[ends[middle] as number] as number) < number) low = middle + 1;
      else high = middle;
    }
    before[i] = low === 0 ? -1 : (ends[low - 1] as number);
    ends[low] = i;
  }
  const result = new Set<number>();
  for (let i = ends.at(-1) ?? -1; i >= 0; i = before[i] as number) result.add(i);
  return result;
}

/**
 * Between two segments that both messages have: pairs those that stand for each other, so that a
 * changed value shows as one element and not as a segment removed and another added. First the
 * same tag, qualifier and line of the document, then the same tag and line.
 */
function pairUp(ours: Line[], theirs: Line[]) {
  const pairs: [Line, Line][] = [];
  let left = ours;
  let right = theirs;
  for (const key of [
    (line: Line) =>
      JSON.stringify([
        line.tag,
        line.tag === "LIN" ? line.cells.get("1.1.1")?.raw : line.qualifier,
        line.within,
      ]),
    (line: Line) => JSON.stringify([line.tag, line.within]),
  ]) {
    const waiting = new Map<string, Line[]>();
    for (const line of right) {
      const of = key(line);
      const queue = waiting.get(of);
      if (queue === undefined) waiting.set(of, [line]);
      else queue.push(line);
    }
    const alone: Line[] = [];
    const taken = new Set<Line>();
    for (const line of left) {
      const other = waiting.get(key(line))?.shift();
      if (other === undefined) alone.push(line);
      else {
        pairs.push([line, other]);
        taken.add(other);
      }
    }
    left = alone;
    right = right.filter((line) => !taken.has(line));
  }
  return { pairs, ours: left, theirs: right };
}

/** What the rules see of a message: the same for two that they take as equal. */
export const fingerprint = (side: MessageSide, options: EdifactOptions): string =>
  JSON.stringify(
    sortRuns(linesOf(side, options), options.rules["qualified-order"])
      .lines.filter((line) => line.ignored === undefined)
      .map((line) => line.signature),
  );

const serviceCharacters = (separators: Separators) =>
  [
    separators.component,
    separators.element,
    separators.decimalMark,
    separators.release ?? 0x20,
    separators.repetition ?? 0x20,
    separators.terminator,
  ]
    .map((code) => String.fromCharCode(code))
    .join("");

/** Compares two messages that stand for the same document. */
export function compareMessages(
  ours: MessageSide,
  theirs: MessageSide,
  options: EdifactOptions,
): MessageComparison {
  const { rules } = options;
  const around: EdifactDifference[] = [];
  const inside: EdifactDifference[] = [];
  const absorbed: Absorbed[] = [];

  for (const [side, problems] of [
    ["ours", ours.problems],
    ["theirs", theirs.problems],
  ] as const) {
    for (const problem of problems) around.push({ kind: "envelope", side, ...problem });
  }
  /** Two ways of writing the same, which a rule takes as equal unless it is off. */
  const writing = (rule: RuleName, what: string, a: string, b: string, place: object = {}) => {
    if (a === b) return;
    if (rules[rule]) absorbed.push({ rule, ...place, what, ours: a, theirs: b });
    else around.push({ kind: "writing", what, ours: a, theirs: b });
  };
  writing(
    "separators",
    "service characters",
    serviceCharacters(ours.message.interchange.separators),
    serviceCharacters(theirs.message.interchange.separators),
  );
  for (const [what, mine] of Object.entries(ours.written)) {
    writing("separators", what, mine, theirs.written[what] ?? "");
  }
  writing(
    "batching",
    "messages in the interchange",
    String(ours.messagesInInterchange),
    String(theirs.messagesInInterchange),
  );

  // Each count is right for its own side, or a problem of its envelope: what is left is how the
  // same number is written, as 0009 and 9.
  const countOf = ({ message, trailers }: MessageSide, tag: string) =>
    (tag === "UNT" ? message.unt : trailers.find((segment) => segment.tag === tag))?.text(1, 1);
  for (const tag of COUNTED) {
    const [mine, other] = [countOf(ours, tag), countOf(theirs, tag)];
    if (mine === undefined || other === undefined || Number(mine) !== Number(other)) continue;
    writing("numbers", `count of ${tag}`, mine, other, { segment: tag });
  }

  const a = sortRuns(linesOf(ours, options), rules["qualified-order"]);
  const b = sortRuns(linesOf(theirs, options), rules["qualified-order"]);
  const compareLines = (lines: Line[], side: "ours" | "theirs") =>
    lines.filter((line) => {
      if (line.ignored === undefined) return true;
      const text = { ours: "", theirs: "", [side]: line.text };
      absorbed.push({ rule: line.ignored, ...placeOf(line), what: "segment", ...text });
      return false;
    });
  const left = compareLines(a.lines, "ours");
  const right = compareLines(b.lines, "theirs");

  /** Two segments that stand for each other: what differs, and what a rule took as equal. */
  const pair = (x: Line, y: Line) => {
    const cells = new Map<string, Cell>([...y.cells, ...x.cells]);
    const inOrder = [...cells].sort(
      ([, p], [, q]) =>
        p.element - q.element || p.repetition - q.repetition || p.component - q.component,
    );
    for (const [key, at] of inOrder) {
      const [mine, other] = [x.cells.get(key), y.cells.get(key)];
      const [raw, otherRaw] = [mine?.raw ?? "", other?.raw ?? ""];
      if (raw === otherRaw && mine?.value === other?.value) continue;
      const where = { ...placeOf(x), element: at.element, component: at.component };
      const rule = mine?.rule ?? other?.rule;
      // Equal and not the same text: only when a rule made it so.
      if ((mine?.value ?? "") === (other?.value ?? "") && rule !== undefined) {
        absorbed.push({ rule, ...where, ours: raw, theirs: otherRaw });
        continue;
      }
      const reason = mine?.reason ?? other?.reason;
      inside.push({
        kind: "element",
        ...where,
        ...(at.repetition === 1 ? {} : { repetition: at.repetition }),
        ours: { number: x.number, value: raw },
        theirs: { number: y.number, value: otherRaw },
        ...(reason === undefined ? {} : { reason }),
      });
    }
    writing(
      "trailing-separators",
      `separators for what is empty at the end of segment ${x.number} of ours, ${x.tag}`,
      String(x.trailing),
      String(y.trailing),
      placeOf(x),
    );
  };

  const script = alignSequences(
    left.map((line) => line.signature),
    right.map((line) => line.signature),
  );
  const orderOf = new Map([...left.entries(), ...right.entries()].map(([i, line]) => [line, i]));
  let gap: { ours: Line[]; theirs: Line[] } = { ours: [], theirs: [] };
  const alone: { ours: Line[]; theirs: Line[] } = { ours: [], theirs: [] };
  const flush = () => {
    const found = pairUp(gap.ours, gap.theirs);
    const at = (line: Line) => orderOf.get(line) as number;
    // pairUp gives them key by key: in the order of ours, so that theirs can be compared to it.
    const pairs = found.pairs.sort(([x], [y]) => at(x) - at(y));
    for (const [x, y] of pairs) pair(x, y);
    // They are paired by what they are, not by where: the order is a difference of its own.
    const inOrder = increasing(pairs.map(([, y]) => at(y)));
    for (const [i, [x, y]] of pairs.entries()) {
      if (!inOrder.has(i)) inside.push(moved(x, y));
    }
    alone.ours.push(...found.ours);
    alone.theirs.push(...found.theirs);
    gap = { ours: [], theirs: [] };
  };
  if (script === undefined) gap = { ours: left, theirs: right };
  for (const step of script ?? []) {
    if (step.kind === "same") {
      flush();
      pair(left[step.ours] as Line, right[step.theirs] as Line);
    } else if (step.kind === "ours") gap.ours.push(left[step.index] as Line);
    else if (step.kind === "theirs") gap.theirs.push(right[step.index] as Line);
    else throw new Error(`a step of the alignment that is not handled: ${step.kind}`);
  }
  flush();
  // The same segment alone on both sides is one that moved, not one lost and another made up.
  for (const line of alone.ours) {
    const at = alone.theirs.findIndex((other) => other.signature === line.signature);
    if (at < 0) {
      inside.push({ kind: "onlyOurs", ...placeOf(line), number: line.number, text: line.text });
      continue;
    }
    const [other] = alone.theirs.splice(at, 1) as [Line];
    inside.push(moved(line, other));
  }
  for (const line of alone.theirs) {
    inside.push({ kind: "onlyTheirs", ...placeOf(line), number: line.number, text: line.text });
  }

  const others = [...b.runs];
  for (const run of a.runs) {
    const at = others.findIndex((other) => other.tag === run.tag && other.sorted === run.sorted);
    const [other] = at < 0 ? [] : others.splice(at, 1);
    if (other !== undefined && other.written !== run.written) {
      const place = placeOf({ tag: run.tag, within: run.within });
      const order = { what: "order", ours: run.written, theirs: other.written };
      absorbed.push({ rule: "qualified-order", ...place, ...order });
    }
  }
  const numberOf = (difference: EdifactDifference) =>
    "number" in difference
      ? difference.number
      : difference.kind === "element" || difference.kind === "moved"
        ? difference.ours.number
        : 0;
  const differences = [...around, ...inside.sort((x, y) => numberOf(x) - numberOf(y))];
  return {
    result: differences.length === 0 ? "identical" : "different",
    segments: {
      ours: ours.message.segments.length,
      theirs: theirs.message.segments.length,
    },
    differences,
    absorbed,
    aligned: script !== undefined,
  };
}
