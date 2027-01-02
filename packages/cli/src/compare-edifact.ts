import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Message, parseInterchanges, type ValidationIssue, validate } from "@libredi/edifact";
import { type CliContext, EXIT } from "./context.ts";
import {
  compareMessages,
  type EdifactDifference,
  type EdifactOptions,
  fingerprint,
  type MessageComparison,
  type MessageSide,
  parseTarget,
  type Target,
  TargetError,
} from "./edifact-compare.ts";
import { isRule, RULE_NAMES, RULES, type RuleName, rulesWith } from "./edifact-rules.ts";
import { plain, reason } from "./plain.ts";

/*
 * `libredi compare-edifact`: the interchanges two tools wrote for the same documents, such as
 * Libredi and the provider it replaces: despatch advices, invoices, order responses, CONTRLs. The
 * messages are paired one by one, whatever the files and the interchanges they are in.
 */

const ruleLines = (on: boolean) =>
  RULE_NAMES.filter((name) => RULES[name].on === on)
    .map((name) => wrap(`  ${name}`.padEnd(26), RULES[name].text))
    .join("\n");

/** A line of help whose text goes on below itself. */
function wrap(head: string, text: string): string {
  const lines: string[] = [];
  let line = head;
  for (const word of text.split(" ")) {
    if (line.length + word.length + 1 > 99) {
      lines.push(line);
      line = " ".repeat(26);
    }
    line += line.length === 26 ? word : ` ${word}`;
  }
  return [...lines, line].join("\n");
}

export const COMPARE_EDIFACT_USAGE = `Usage: libredi compare-edifact <ours> <theirs> [options]

Compares the EDIFACT messages that two tools wrote for the same documents, such as Libredi and the
EDI provider it replaces: segment by segment and element by element, the envelope included.

The messages are paired by their type and the number of their document (BGM; for a CONTRL, the
interchange it answers), whatever the files and the interchanges they are in. What legitimately
differs between two tools is taken as equal by the rules below, and by nothing else; the report
says which rules were on, and every pair of values they took as equal (all of them with --json).

Arguments:
  <ours> <theirs>         Two files, or two folders of files. A link to a file is read as the
                          file; subfolders, hidden entries and links to anything else are not
                          read, and are listed.

Options:
  --type <type>           Compare the messages of this type only, such as INVOIC; the others are
                          counted. Repeat for several.
  --pair-by <place>       Pair by this value instead of the number of BGM: TAG[+qualifier].element
                          [.component], such as RFF+DQ.1.2, in the first segment that is one.
  --rule <name>           Turn on a rule that is off. Repeat for several.
  --no-rule <name>        Turn off a rule that is on. Repeat for several.
  --ignore <place>        Leave a place out: a segment (FTX, FTX+AAI), an element (UNB.7) or a
                          component (DTM+2.1.2). Repeat for several.
  --allow-empty           Two folders without a message to compare are a success.
  --json                  Write the report as JSON.
  --limit <n>             In the text, the most differences shown for each message (default 50; 0
                          for all). The JSON has them all.
  -h, --help              Show this help.

Rules that are on:
${ruleLines(true)}

Rules that are off:
${ruleLines(false)}

Exit status:
  0  the messages are the same, but for what the rules take as equal
  1  they differ, one side only has a message, a file is not EDIFACT, or, without --allow-empty,
      nothing was compared
  2  the command line is wrong
  3  a file or a folder cannot be read
  4  something else went wrong
`;

class UsageError extends Error {}

/** What is compared, and how. */
export interface Scope {
  /** The types of messages compared; all of them when there is none. */
  readonly types: readonly string[];
  /** The place of the value that pairs the messages; the number of the document without one. */
  readonly pairBy?: Target | undefined;
  readonly options: EdifactOptions;
}

interface Arguments extends Scope {
  readonly ours: string;
  readonly theirs: string;
  readonly allowEmpty: boolean;
  readonly json: boolean;
  readonly limit: number;
}

function parseArguments(argv: readonly string[]): Arguments | "help" {
  const several = { type: "string", multiple: true } as const;
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      type: several,
      "pair-by": { type: "string" },
      rule: several,
      "no-rule": several,
      ignore: several,
      "allow-empty": { type: "boolean" },
      json: { type: "boolean" },
      limit: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (positionals.length !== 2) {
    throw new UsageError("compare-edifact needs two files or two folders: ours, then theirs");
  }
  const named = (names: readonly string[], option: string): RuleName[] =>
    names.map((name) => {
      if (!isRule(name)) {
        throw new UsageError(`${option}: no rule is named ${name}: ${RULE_NAMES.join(", ")}`);
      }
      return name;
    });
  const on = named(values.rule ?? [], "--rule");
  const off = named(values["no-rule"] ?? [], "--no-rule");
  const both = on.find((name) => off.includes(name));
  if (both !== undefined) throw new UsageError(`the rule ${both} is turned on and off`);
  for (const type of values.type ?? []) {
    if (!/^[A-Z]{6}$/.test(type)) {
      throw new UsageError(`--type expects a message type such as INVOIC, not ${type}`);
    }
  }
  const pairBy = values["pair-by"] === undefined ? undefined : parseTarget(values["pair-by"]);
  if (pairBy !== undefined && pairBy.element === undefined) {
    throw new UsageError(`--pair-by expects an element, such as RFF+DQ.1.2, not ${pairBy.text}`);
  }
  if (values.limit !== undefined && !/^[0-9]{1,9}$/.test(values.limit)) {
    throw new UsageError("--limit expects a number");
  }
  return {
    ours: positionals[0] as string,
    theirs: positionals[1] as string,
    types: values.type ?? [],
    pairBy,
    options: { rules: rulesWith(on, off), ignore: (values.ignore ?? []).map(parseTarget) },
    allowEmpty: values["allow-empty"] ?? false,
    json: values.json ?? false,
    limit: Number(values.limit ?? 50),
  };
}

type SideName = "ours" | "theirs";

/** A message of a file, and what it is paired by. */
interface Found extends MessageSide {
  readonly problems: { code: string; message: string }[];
  /** The errors that are no difference by themselves, by code: see ENVELOPE. */
  readonly otherErrors: Record<string, number>;
  /** Whether it is of a type that is compared. */
  compared?: boolean;
  readonly file: string;
  readonly type: string;
  readonly document: string;
  readonly parties: string;
}

interface Unreadable {
  readonly side: SideName;
  readonly file: string;
  readonly message: string;
}

interface Skipped {
  readonly side: SideName;
  readonly path: string;
  readonly reason: string;
}

/** Counts by a text of a file: without a prototype, so that `constructor` is a key as another. */
const counts = (): Record<string, number> => Object.create(null);

/** What a side holds. */
interface Side {
  readonly messages: Found[];
  readonly unreadable: Unreadable[];
  /** The messages of the types that were not asked for, by type. */
  readonly others: Record<string, number>;
}

/** The files to read of a path: itself, or those of the folder, and what is left out of it. */
async function filesOf(path: string, shown: string, side: SideName) {
  if (!(await stat(path)).isDirectory()) return { files: [{ path, shown }], skipped: [] };
  const files: { path: string; shown: string }[] = [];
  const skipped: Skipped[] = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const [full, display] = [join(path, entry.name), join(shown, entry.name)];
    const skip = (why: string) => skipped.push({ side, path: display, reason: why });
    if (entry.name.startsWith(".")) skip("hidden");
    else if (entry.isDirectory()) skip("a subfolder, whose files are not compared");
    else if (entry.isFile()) files.push({ path: full, shown: display });
    else if (!entry.isSymbolicLink()) skip("not a file");
    else {
      const target = await stat(full).catch(() => undefined);
      if (target?.isFile()) files.push({ path: full, shown: display });
      else skip(target === undefined ? "a link to nothing" : "a link to what is not a file");
    }
  }
  const byPath = (a: { shown: string }, b: { shown: string }) => (a.shown < b.shown ? -1 : 1);
  return { files: files.sort(byPath), skipped };
}

/**
 * What makes an envelope wrong, which is a difference. The other errors are in the values, which the
 * comparison sees (a character that UNOA does not have), or are of the syntax both may share: they
 * are listed with their message, and judged by nobody here.
 */
const ENVELOPE = /_(COUNT|REFERENCE)_MISMATCH$|^MISSING_|^UNEXPECTED_|^EMPTY_|^INVALID_DATA_TYPE$/;

/** The first value at a place of a message. */
function valueAt(message: Message, target: Target): string | undefined {
  const segment = message.segments.find(
    (candidate) =>
      candidate.tag === target.tag &&
      (target.qualifier === undefined || candidate.text(1, 1) === target.qualifier),
  );
  return segment?.text(target.element as number, target.component ?? 1);
}

const DOCUMENT_NUMBER = parseTarget("BGM.2.1");
const ANSWERED_INTERCHANGE = parseTarget("UCI.1.1");

/** How a message is written, in all that changes no value: what the rule `separators` takes as equal. */
function writtenOf(bytes: Uint8Array, message: Message): Record<string, string> {
  const { una, unb, separators } = message.interchange;
  const gaps = new Set<string>();
  let before = unb?.end ?? message.start;
  for (const { start, end } of message.segments) {
    // Of the group or the other messages before it, only what touches this one.
    const from = Math.max(before, start - 8);
    const gap = Buffer.from(bytes.subarray(from, start)).toString("latin1");
    gaps.add(/[\r\n \t]*$/.exec(gap)?.[0] ?? "");
    before = end;
  }
  const service = new Set([
    ...[separators.component, separators.element, separators.terminator, separators.release],
    separators.repetition ?? separators.release,
  ]);
  let needless = 0;
  // Null when the UNA string says that there is no release character.
  for (let i = message.start; separators.release !== null && i < message.end; i++) {
    if (bytes[i] !== separators.release) continue;
    i++;
    if (!service.has(bytes[i] as number)) needless++;
  }
  return {
    "between segments": [...gaps]
      .map((gap) => (gap === "" ? "nothing" : JSON.stringify(gap)))
      .join(" and "),
    "service string advice (UNA)": una === null ? "absent" : "present",
    "byte order mark":
      bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "present" : "absent",
    "release characters that nothing needs": String(needless),
  };
}

/** Most errors read of a file. One with more says so: what comes after them is not known. */
const MAX_ERRORS = 10_000;

/** The errors of a file, and its messages, each with its interchange; or why it cannot be read. */
function messagesOf(
  bytes: Uint8Array,
  file: string,
  pairBy: Target | undefined,
): { found: Found[]; errors: ValidationIssue[]; more: number } | string {
  const report = validate(bytes, { maxIssues: MAX_ERRORS });
  const errors = report.issues.filter((issue) => issue.severity === "error");
  const [fatal] = errors;
  if (!report.complete) return fatal?.message ?? "cannot be read to its end";
  const { interchanges } = parseInterchanges(bytes);
  const found: Found[] = [];
  for (const interchange of interchanges) {
    const messages = interchange.items.flatMap((item) =>
      item.kind === "message"
        ? [{ message: item, une: null }]
        : item.kind === "group"
          ? item.items
              .filter((inner) => inner.kind === "message")
              .map((message) => ({ message, une: item.une }))
          : [],
    );
    const unb = interchange.unb;
    const party = (element: number) =>
      [1, 2].map((component) => unb?.text(element, component) ?? "").join(":");
    for (const { message, une } of messages) {
      const type = message.unh.text(2, 1) ?? "";
      const place = pairBy ?? (type === "CONTRL" ? ANSWERED_INTERCHANGE : DOCUMENT_NUMBER);
      found.push({
        message,
        file,
        type,
        document: valueAt(message, place) ?? "",
        parties: `${party(2)} ${party(3)}`,
        messagesInInterchange: messages.length,
        written: writtenOf(bytes, message),
        trailers: [une, interchange.unz].filter((segment) => segment !== null),
        problems: [],
        otherErrors: counts(),
      });
    }
  }
  if (found.length === 0) return fatal?.message ?? "holds no message";
  return { found, errors, more: report.issueCount - report.issues.length };
}

/**
 * Gives each error of a file to the message it is in. One between two messages (the count of UNZ)
 * goes to the last one before it among those compared, or to the first: a file whose last message
 * is of another type still says that its envelope is wrong.
 */
function giveErrors(
  { found, errors, more }: { found: Found[]; errors: ValidationIssue[]; more: number },
  compared: readonly Found[],
): void {
  const [first] = compared;
  if (first === undefined) return;
  if (more > 0) {
    const message = `the file has ${more} more errors than the ${MAX_ERRORS} that are read`;
    first.problems.push({ code: "TOO_MANY_ERRORS", message });
  }
  // Both are in the order of the file: one pass.
  let next = 0;
  let inside: Found | undefined;
  let last = first;
  for (const { offset, code, message } of errors.toSorted(
    (a, b) => (a.offset ?? 0) - (b.offset ?? 0),
  )) {
    const at = offset ?? 0;
    for (; next < found.length && (found[next] as Found).message.start <= at; next++) {
      inside = found[next] as Found;
      if (inside.compared) last = inside;
    }
    const within = inside !== undefined && at < inside.message.end;
    // In a message of a type that is not compared: for the flow that compares it.
    if (within && !inside?.compared) continue;
    const of = within ? (inside as Found) : last;
    if (ENVELOPE.test(code)) of.problems.push({ code, message });
    else of.otherErrors[code] = (of.otherErrors[code] ?? 0) + 1;
  }
}

/** A file of a side, by the name the report gives it. */
export interface NamedFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * The references that one side gives twice: of its interchanges to one recipient, and of the
 * messages of one interchange. Each side numbers its own way, which the rules take as equal; a
 * partner takes the second one for a duplicate, and drops it.
 */
function repeatedReferences(all: readonly Found[]): void {
  const interchanges = new Map<string, Found>();
  const messages = new Map<string, Found>();
  let current: Found | undefined;
  let interchange = 0;
  for (const found of all) {
    const { message, file, parties } = found;
    const { unb } = message.interchange;
    if (message.interchange !== current?.message.interchange) {
      interchange++;
      const reference = unb?.text(5, 1) ?? "";
      const key = JSON.stringify([parties, reference]);
      const first = interchanges.get(key);
      if (reference !== "" && first !== undefined) {
        // Said once, with the first message of it that is compared.
        const told = all.find(
          (other) => other.compared && other.message.interchange === message.interchange,
        );
        told?.problems.push({
          code: "INTERCHANGE_REFERENCE_REPEATED",
          message: `another interchange to the same recipient has its reference, ${reference} (${first.file}): a partner takes the second for a duplicate`,
        });
      } else interchanges.set(key, found);
    }
    current = found;
    const reference = message.unh.text(1, 1) ?? "";
    const key = JSON.stringify([interchange, message.ung?.text(5, 1) ?? "", reference]);
    if (reference !== "" && messages.has(key)) {
      found.problems.push({
        code: "MESSAGE_REFERENCE_REPEATED",
        message: `another message of the interchange has its reference, ${reference} (${file})`,
      });
    } else messages.set(key, found);
  }
}

function sideOf(files: readonly NamedFile[], name: SideName, scope: Scope): Side {
  const side: Side = { messages: [], unreadable: [], others: counts() };
  const all: Found[] = [];
  for (const file of files) {
    const read = messagesOf(file.bytes, file.name, scope.pairBy);
    if (typeof read === "string") {
      side.unreadable.push({ side: name, file: file.name, message: read });
      continue;
    }
    const compared: Found[] = [];
    for (const message of read.found) {
      message.compared = scope.types.length === 0 || scope.types.includes(message.type);
      if (message.compared) compared.push(message);
      else side.others[message.type] = (side.others[message.type] ?? 0) + 1;
    }
    giveErrors(read, compared);
    side.messages.push(...compared);
    all.push(...read.found);
  }
  repeatedReferences(all);
  return side;
}

/** A document, and what was found of it on each side. */
interface Entry {
  readonly type: string;
  readonly document: string;
  readonly ours?: Found;
  readonly theirs?: Found;
  readonly comparison?: MessageComparison;
  readonly problem?: string;
}

const groupBy = <T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group === undefined) groups.set(key(item), [item]);
    else group.push(item);
  }
  return groups;
};

/**
 * The messages of one document: one on each side, usually. When a side has more (two partners that
 * number alike, a CONTRL that receives then accepts, a document sent twice), first those of the
 * same parties together, then those that are the same, then in their order; what is left is on one
 * side only.
 */
function pairDocument(ours: Found[], theirs: Found[], options: EdifactOptions): Entry[] {
  const { type, document } = (ours[0] ?? theirs[0]) as Found;
  const entry = (a: Found | undefined, b: Found | undefined): Entry => ({
    type,
    document,
    ...(a === undefined ? {} : { ours: a }),
    ...(b === undefined ? {} : { theirs: b }),
    ...(a === undefined || b === undefined ? {} : { comparison: compareMessages(a, b, options) }),
  });
  if (ours.length <= 1 && theirs.length <= 1) return [entry(ours[0], theirs[0])];
  const entries: Entry[] = [];
  const left = groupBy(ours, (message) => message.parties);
  const right = groupBy(theirs, (message) => message.parties);
  const aloneOurs: Found[] = [];
  const aloneTheirs: Found[] = [];
  for (const parties of new Set([...left.keys(), ...right.keys()])) {
    const same = groupBy(right.get(parties) ?? [], (message) => fingerprint(message, options));
    const waiting: Found[] = [];
    for (const message of left.get(parties) ?? []) {
      const other = same.get(fingerprint(message, options))?.shift();
      if (other === undefined) waiting.push(message);
      else entries.push(entry(message, other));
    }
    const remaining = new Set([...same.values()].flat());
    const others = (right.get(parties) ?? []).filter((message) => remaining.has(message));
    for (const message of waiting) {
      const other = others.shift();
      if (other === undefined) aloneOurs.push(message);
      else entries.push(entry(message, other));
    }
    aloneTheirs.push(...others);
  }
  // Left on both sides, under other parties: the difference is in the parties, and is shown.
  for (const message of aloneOurs) entries.push(entry(message, aloneTheirs.shift()));
  for (const message of aloneTheirs) entries.push(entry(undefined, message));
  return entries;
}

function pairAll(ours: Side, theirs: Side, scope: Scope): Entry[] {
  const key = ({ type, document }: Found) => `${type} ${document}`;
  const numbered = (side: Side) => side.messages.filter((message) => message.document !== "");
  const entries: Entry[] = [];
  for (const [name, side] of [
    ["ours", ours],
    ["theirs", theirs],
  ] as const) {
    for (const message of side.messages) {
      if (message.document !== "") continue;
      const place =
        scope.pairBy ?? (message.type === "CONTRL" ? ANSWERED_INTERCHANGE : DOCUMENT_NUMBER);
      entries.push({
        type: message.type,
        document: "",
        [name]: message,
        problem: `has no value at ${place.text} to pair it by`,
      });
    }
  }
  const left = groupBy(numbered(ours), key);
  const right = groupBy(numbered(theirs), key);
  for (const document of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    entries.push(
      ...pairDocument(left.get(document) ?? [], right.get(document) ?? [], scope.options),
    );
  }
  return entries;
}

type Result = "identical" | "different" | "onlyOurs" | "onlyTheirs" | "unreadable";

const resultOf = (entry: Entry): Result =>
  entry.problem !== undefined
    ? "unreadable"
    : entry.comparison !== undefined
      ? entry.comparison.result
      : entry.ours === undefined
        ? "onlyTheirs"
        : "onlyOurs";

/** The rules of a comparison as its report gives them, with how often each was used. */
function rulesOf(entries: readonly Entry[], options: EdifactOptions) {
  const applied = new Map<string, number>();
  for (const { comparison } of entries) {
    for (const { rule } of comparison?.absorbed ?? []) {
      applied.set(rule, (applied.get(rule) ?? 0) + 1);
    }
  }
  return {
    rules: RULE_NAMES.map((name) => ({
      rule: name,
      on: options.rules[name],
      applied: applied.get(name) ?? 0,
      text: RULES[name].text,
    })),
    ignore: options.ignore.map(({ text }) => ({
      place: text,
      applied: applied.get(`ignore ${text}`) ?? 0,
    })),
  };
}

const where = (found: Found | undefined) =>
  found === undefined
    ? null
    : { file: found.file, message: found.message.unh.text(1, 1) ?? "", parties: found.parties };

/** The errors of a document that are no difference by themselves, when there are some. */
function errorsOf({ ours, theirs }: Entry) {
  const errors = { ours: ours?.otherErrors ?? {}, theirs: theirs?.otherErrors ?? {} };
  const none = Object.keys(errors.ours).length + Object.keys(errors.theirs).length === 0;
  return none ? {} : { otherErrors: errors };
}

/** Compares the messages of two sets of files: the report of the command, as JSON. */
export function compareInterchanges(
  files: Readonly<Record<SideName, readonly NamedFile[]>>,
  scope: Scope,
  skipped: readonly Skipped[] = [],
) {
  const ours = sideOf(files.ours, "ours", scope);
  const theirs = sideOf(files.theirs, "theirs", scope);
  const entries = pairAll(ours, theirs, scope);
  const summary = { identical: 0, different: 0, onlyOurs: 0, onlyTheirs: 0, unreadable: 0 };
  const messages = entries.map((entry) => {
    const result = resultOf(entry);
    summary[result]++;
    const { result: _, ...comparison } = entry.comparison ?? { result: undefined };
    return {
      result,
      type: entry.type,
      document: entry.document,
      ours: where(entry.ours),
      theirs: where(entry.theirs),
      ...errorsOf(entry),
      ...(entry.problem === undefined ? {} : { problem: entry.problem }),
      ...comparison,
    };
  });
  const unreadable = [...ours.unreadable, ...theirs.unreadable];
  summary.unreadable += unreadable.length;
  const empty = messages.length + unreadable.length === 0;
  const same = summary.identical === messages.length && unreadable.length === 0;
  return {
    result: empty ? "empty" : same ? "identical" : "different",
    summary: { ...summary, skipped: skipped.length },
    ...rulesOf(entries, scope.options),
    messages,
    unreadable,
    /** Messages of the types not asked for: not compared, and counted. */
    otherTypes: { ours: ours.others, theirs: theirs.others },
    skipped,
  };
}
export type EdifactReport = ReturnType<typeof compareInterchanges>;

const quote = (value: string) => JSON.stringify(plain(value));

/** `QTY+47, under LIN 2`. */
const named = (place: { segment: string; qualifier?: string; within?: string }) =>
  plain(
    `${place.segment}${place.qualifier === undefined ? "" : `+${place.qualifier}`}${place.within === undefined ? "" : `, under ${place.within}`}`,
  );

export function differenceText(difference: EdifactDifference): string {
  switch (difference.kind) {
    case "element": {
      const { ours, theirs } = difference;
      const segments =
        ours.number === theirs.number
          ? `segment ${ours.number}`
          : `segment ${ours.number} of ours, ${theirs.number} of theirs`;
      const repetition =
        difference.repetition === undefined ? "" : `, repetition ${difference.repetition}`;
      const why = difference.reason === undefined ? "" : ` (${difference.reason})`;
      return `${segments}, ${named(difference)}, element ${difference.element}.${difference.component}${repetition}: ours ${quote(ours.value)}, theirs ${quote(theirs.value)}${why}`;
    }
    case "moved":
      return `segment ${difference.ours.number} of ours is segment ${difference.theirs.number} of theirs, at another place: ${plain(difference.text)}`;
    case "onlyOurs":
    case "onlyTheirs": {
      const side = difference.kind === "onlyOurs" ? "ours" : "theirs";
      const under = difference.within === undefined ? "" : `, under ${plain(difference.within)}`;
      return `segment ${difference.number} of ${side}${under}, only in ${side}: ${plain(difference.text)}`;
    }
    case "envelope":
      return `${difference.side}: ${plain(difference.message)} (${difference.code})`;
    case "writing":
      return `${difference.what}: ours ${quote(difference.ours)}, theirs ${quote(difference.theirs)}`;
  }
}

function* textReport(report: EdifactReport, limit: number): Generator<string> {
  for (const message of report.messages) {
    const files = [message.ours?.file, message.theirs?.file]
      .filter((file) => file !== undefined)
      .map((file) => basename(file))
      .filter((name, i, all) => all.indexOf(name) === i);
    const label = plain(`${message.type} ${message.document} (${files.join(" / ")})`);
    if (message.problem !== undefined) yield `${label}: ${plain(message.problem)}\n`;
    else if (message.result === "onlyOurs") yield `${label}: only in ours\n`;
    else if (message.result === "onlyTheirs") yield `${label}: only in theirs\n`;
    else {
      const { differences = [], segments } = message;
      const errors = Object.entries(message.otherErrors ?? {}).flatMap(([side, codes]) =>
        Object.entries(codes).map(([code, count]) => `${side} ${code} (${count})`),
      );
      const judged = errors.length === 0 ? "" : `  not judged here: ${errors.join(", ")}\n`;
      if (differences.length === 0) {
        yield `${label}: identical (${segments?.ours} segments)\n${judged}`;
        continue;
      }
      yield `${label}: ${differences.length} difference${differences.length === 1 ? "" : "s"}\n`;
      const shown = limit === 0 ? differences : differences.slice(0, limit);
      for (const difference of shown) yield `  ${differenceText(difference)}\n`;
      if (shown.length < differences.length) {
        yield `  and ${differences.length - shown.length} more (--limit 0, or --json)\n`;
      }
      if (judged !== "") yield judged;
    }
  }
  for (const { file, message } of report.unreadable) {
    yield `${plain(basename(file))}: cannot be read as EDIFACT: ${plain(message)}\n`;
  }
  for (const { path, reason: why } of report.skipped)
    yield `${plain(path)}: not compared: ${why}\n`;
  for (const [side, types] of Object.entries(report.otherTypes)) {
    const counts = Object.entries(types).map(([type, n]) => `${plain(type)} ${n}`);
    if (counts.length > 0) yield `Other messages of ${side}, not compared: ${counts.join(", ")}\n`;
  }
  const rule = ({ rule: name, applied }: { rule: string; applied: number }) =>
    `${name} (${applied})`;
  yield `Rules on, and how often each took two values as equal: ${report.rules
    .filter(({ on }) => on)
    .map(rule)
    .join(", ")}.\n`;
  const off = report.rules.filter(({ rule: name, on }) => !on && RULES[name].on);
  if (off.length > 0) yield `Turned off: ${off.map(({ rule: name }) => name).join(", ")}.\n`;
  if (report.ignore.length > 0) {
    yield `Left out: ${report.ignore.map(({ place, applied }) => `${plain(place)} (${applied})`).join(", ")}.\n`;
  }
  const { identical, different, onlyOurs, onlyTheirs, unreadable } = report.summary;
  yield `Identical: ${identical}, different: ${different}, only in ours: ${onlyOurs}, only in theirs: ${onlyTheirs}, not readable: ${unreadable}.\n`;
  if (report.result === "empty") yield "Nothing was compared: neither side holds a message.\n";
}

/** `libredi compare-edifact`. The arguments are those after the command. Returns the exit status. */
export async function compareEdifact(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  let args: Arguments | "help";
  try {
    args = parseArguments(argv);
  } catch (error) {
    if (
      error instanceof UsageError ||
      error instanceof TargetError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      context.stderr(`libredi: ${plain((error as Error).message)}\n\n${COMPARE_EDIFACT_USAGE}`);
      return EXIT.usage;
    }
    throw error;
  }
  if (args === "help") {
    await context.stdout(COMPARE_EDIFACT_USAGE);
    return EXIT.ok;
  }
  const cwd = context.cwd ?? process.cwd();
  const files: Record<SideName, NamedFile[]> = { ours: [], theirs: [] };
  const skipped: Skipped[] = [];
  try {
    for (const side of ["ours", "theirs"] as const) {
      const listed = await filesOf(resolve(cwd, args[side]), args[side], side);
      skipped.push(...listed.skipped);
      for (const { path, shown } of listed.files) {
        files[side].push({ name: shown, bytes: await readFile(path) });
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    context.stderr(`libredi: cannot read ${plain(reason(error))}\n`);
    return EXIT.unreadable;
  }
  const report = compareInterchanges(files, args, skipped);
  if (args.json) await context.stdout(`${JSON.stringify(report, null, 2)}\n`);
  else for (const line of textReport(report, args.limit)) await context.stdout(line);
  if (report.result === "empty") return args.allowEmpty ? EXIT.ok : EXIT.invalid;
  return report.result === "identical" ? EXIT.ok : EXIT.invalid;
}
