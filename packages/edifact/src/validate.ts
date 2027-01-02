import { type CodeListCheck, checkSegment } from "./elements.ts";
import { EnvelopeChecker, type IssueSink } from "./envelope.ts";
import { ParseError, ParseErrorCode, TokenizeError, type TokenizeErrorPosition } from "./errors.ts";
import {
  ISSUE_CATALOGUE,
  type IssueCode,
  type IssueDraft,
  isIssueCode,
  makeIssue,
  shown,
  type ValidationIssue,
} from "./issues.ts";
import { MAX_ISSUES, MAX_RECORDS, MAX_UNITS } from "./limits.ts";
import type { LineColumn } from "./line-index.ts";
import {
  applyOverrides,
  type OverridesView,
  type SeverityRule,
  severityRules,
} from "./overrides.ts";
import { type ParseOptions, parseMessages } from "./parser.ts";
import { findRegistry, type RegistryView } from "./registry.ts";
import { StructureChecker } from "./structure.ts";
import { type InterchangeSummary, Summaries } from "./summary.ts";
import type { Envelope, Message, Segment } from "./tree.ts";
import type { ParseIssue } from "./types.ts";

export interface ValidateOptions {
  /**
   * Most issues to keep (all are counted). Default 1000. The errors come first: warnings are kept
   * as far as the errors leave room.
   */
  readonly maxIssues?: number;
  /** Most memory, in bytes, for the arrays of one message; see {@link ParseOptions}. */
  readonly memoryBudget?: number;
  /**
   * Registries (contracts/registry) to check the structure and the data of the messages against.
   * The one that matches the message identifier of UNH (agency, version, release) is used; a
   * message that none matches is not checked and gets a warning. Without registries, only the
   * file and its envelopes are checked.
   */
  readonly registries?: readonly RegistryView[];
  /**
   * Partner overrides (contracts/overrides) for the flow being validated, applied in order, the
   * last one winning. The rules about elements, codes and structure change the registry of their
   * directory for this call (see {@link applyOverrides}); a document for a directory that none of
   * the registries is of changes nothing. The severities are the call's, whatever directory a
   * message is of: `off` drops the issue, which then is not counted, kept or summarised. Issues of a
   * file that cannot be read are not affected.
   */
  readonly overrides?: readonly OverridesView[];
  /**
   * Which code lists are enforced: `closed` (default) the lists that hold every valid value,
   * `all` also the open lists, which are only what the directory knows, as warnings, `off` none.
   */
  readonly codeLists?: CodeListCheck;
  /**
   * Keep, for each interchange and each message, whether it had errors and the first one, in
   * `report.interchanges`: what a CONTRL needs. Costs a record for each interchange, group and
   * message, of `maxRecords` at most: the check of a file with more stops there
   * (`TOO_MANY_RECORDS`). Default false.
   */
  readonly summary?: boolean;
  /**
   * Most records of a summary, from 1 to 1,000,000. Default 100,000, which a service can hold for
   * any file; a program that reads one file for a person may take more.
   */
  readonly maxRecords?: number;
}

export interface ValidationReport {
  /** The first errors and the first warnings, in file order, at most `maxIssues` of them in all. */
  readonly issues: readonly ValidationIssue[];
  /** How many issues were found, including the ones that were not kept. */
  readonly issueCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  /** No error was found. Warnings do not count. */
  readonly valid: boolean;
  /**
   * The whole file was read. False when the check stopped on a problem that makes the rest of the
   * file unreadable (a cut-off file, a bad UNA string, a message too large for the memory budget):
   * `stopped` says which, and what comes after it has not been checked.
   */
  readonly complete: boolean;
  /**
   * The issue that stopped the check, null when `complete`. It is one of the issues counted, and may
   * not be among the ones kept when there are more than `maxIssues` before it.
   */
  readonly stopped: ValidationIssue | null;
  /** Messages and interchanges that were read before the check ended. */
  readonly messageCount: number;
  readonly interchangeCount: number;
  /** With `summary: true`, one record per interchange with its messages; empty otherwise. */
  readonly interchanges: readonly InterchangeSummary[];
}

const DEFAULT_MAX_ISSUES = 1000;

/**
 * The first issues of a list, by offset, at most `max` of them. The checkers find their issues
 * message by message, and the ones of a message in the order of the checks and not of the file, so
 * the list is kept sorted: an issue that would come after the last one, when it is full, is left out.
 */
class FirstIssues {
  readonly #max: number;
  readonly list: ValidationIssue[] = [];

  constructor(max: number) {
    this.#max = max;
  }

  add(draft: IssueDraft, locate: (offset: number) => LineColumn): void {
    const list = this.list;
    if (list.length >= this.#max && draft.offset >= (list[list.length - 1]?.offset ?? 0)) {
      return;
    }
    const issue = makeIssue(draft, locate);
    let at = list.length;
    while (at > 0 && (list[at - 1] as ValidationIssue).offset > issue.offset) {
      at--;
    }
    list.splice(at, 0, issue);
    if (list.length > this.#max) {
      list.pop();
    }
  }
}

/**
 * Keeps the first issues of the file, counts all of them. Errors and warnings are kept apart, so
 * that a thousand warnings do not hide the error after them.
 */
class Collector implements IssueSink {
  readonly #max: number;
  readonly #errors: FirstIssues;
  readonly #warnings: FirstIssues;
  readonly #summaries: Summaries | null;
  readonly #severities: ReadonlyMap<IssueCode, SeverityRule>;
  count = 0;
  errors = 0;
  warnings = 0;
  stopped: ValidationIssue | null = null;

  constructor(
    max: number,
    summaries: Summaries | null = null,
    severities: ReadonlyMap<IssueCode, SeverityRule> = new Map(),
  ) {
    this.#max = max;
    this.#errors = new FirstIssues(max);
    this.#warnings = new FirstIssues(max);
    this.#summaries = summaries;
    this.#severities = severities;
  }

  /** `summarised` is false for an issue that the summary has already counted (see `Summaries.pending`). */
  add(original: IssueDraft, locate: (offset: number) => LineColumn, summarised = true): void {
    const rule = original.fixed === true ? undefined : this.#severities.get(original.code);
    if (rule === "off") {
      return;
    }
    const draft = rule === undefined ? original : { ...original, severity: rule };
    this.count++;
    if ((draft.severity ?? ISSUE_CATALOGUE[draft.code].severity) === "error") {
      this.errors++;
      this.#errors.add(draft, locate);
      if (summarised) {
        this.#summaries?.note(draft);
      }
    } else {
      this.warnings++;
      this.#warnings.add(draft, locate);
    }
  }

  /** An issue the splitter found in a value (INVALID_CHARACTER, UNSUPPORTED_CHARSET...). */
  addParseIssue(issue: ParseIssue): void {
    this.add(
      {
        code: issue.code,
        segment: issue.position.segment,
        tag: issue.position.tag,
        element: issue.position.element,
        component: issue.position.component,
        repetition: issue.repetition,
        expected: issue.expected,
        found: issue.found,
        message: issue.message,
        offset: issue.offset,
      },
      () => ({ line: issue.line, column: issue.column }),
      false,
    );
  }

  /** The error that stopped the tokenizer or the parser. */
  addStop(error: TokenizeError | ParseError): void {
    if (!isIssueCode(error.code)) {
      throw error;
    }
    const draft: IssueDraft = {
      code: error.code,
      segment: error.segment,
      tag: error.tag,
      message: error.detail,
      offset: error.offset,
    };
    const at = () => ({ line: error.line, column: error.column });
    this.stopped = makeIssue(draft, at);
    this.add(draft, at, false);
    this.#summaries?.stop(draft);
  }

  /** The severity of a code in this call: what a partner's rules make of it, or the catalogue's. */
  severityOf(code: IssueCode): SeverityRule {
    return this.#severities.get(code) ?? ISSUE_CATALOGUE[code].severity;
  }

  /** Issues of a code that the splitter counted but did not keep. */
  addDropped(code: IssueCode, count: number): void {
    const severity = this.severityOf(code);
    if (severity === "off") {
      return;
    }
    this.count += count;
    if (severity === "error") {
      this.errors += count;
    } else {
      this.warnings += count;
    }
  }

  /** The first errors, and the first warnings as far as there is room left, in file order. */
  issues(): ValidationIssue[] {
    const errors = this.#errors.list;
    const warnings = this.#warnings.list.slice(0, this.#max - errors.length);
    return [...errors, ...warnings].sort((a, b) => a.offset - b.offset);
  }
}

/** Where an item starts, for the error of a file that is not checked from there on. */
function startOf(item: Message | Envelope): TokenizeErrorPosition {
  const { start, number, tag } = item.kind === "message" ? item.unh : (item.segments[0] as Segment);
  return { offset: start, ...item.interchange.locate(start), segment: number, tag };
}

/** The structure and the data of one message, against the registry that describes it. */
function checkMessage(
  message: Message,
  registries: readonly RegistryView[],
  sink: IssueSink,
  codeLists: CodeListCheck,
): void {
  const { unh, unt } = message;
  const type = unh.text(2, 1);
  const version = unh.text(2, 2);
  const release = unh.text(2, 3);
  const agency = unh.text(2, 4);
  if (
    type === undefined ||
    version === undefined ||
    release === undefined ||
    agency === undefined
  ) {
    return; // the identifier is incomplete: the envelope check has said so
  }
  const locate = (offset: number): LineColumn => message.interchange.locate(offset);
  const registry = findRegistry(registries, agency, version, release);
  const def = registry?.message(type);
  if (registry === undefined || def === undefined) {
    sink.add(
      {
        code: "MESSAGE_NOT_CHECKED",
        segment: unh.number,
        tag: "UNH",
        element: 2,
        found: shown(`${type} ${version} ${release} ${agency}`),
        offset: unh.element(2)?.start ?? unh.start,
      },
      locate,
    );
    return;
  }
  const structure = new StructureChecker(def, sink, locate);
  const context = { interchange: message.interchange, sink, locate, codeLists };
  // Segments are made one at a time and dropped: the list of a message is not built.
  const count = message.segmentCount;
  const last = unt === null ? count : count - 1;
  for (let i = 1; i < last; i++) {
    const segment = message.segment(i) as Segment;
    const tag = segment.tag;
    structure.feed(tag, segment.number, segment.start);
    const definition = registry.segment(tag);
    if (definition !== undefined) {
      checkSegment(segment, definition, context);
    }
  }
  if (unt === null) {
    structure.end(null, unh.number + count, message.end);
  } else {
    structure.end(unt.tag, unt.number, unt.start);
  }
}

/**
 * Checks a file and reports what is wrong with it, in plain language. A file is read once, a
 * message at a time, so the memory used is that of the largest message, not that of the file.
 *
 * What it checks: the file itself (the UNA string, segment tags, character sets, a file that is
 * cut off) and the envelopes (UNB and UNZ, UNG and UNE, UNH and UNT: mandatory data, references
 * and counts). It needs no registry for these.
 *
 * It never throws for a problem in the file: a file that stops the tokenizer ends the check with
 * an issue (`complete` is then false), and everything delivered before it has been checked.
 */
export function validate(bytes: Uint8Array, options: ValidateOptions = {}): ValidationReport {
  const maxIssues = options.maxIssues ?? DEFAULT_MAX_ISSUES;
  if (!Number.isInteger(maxIssues) || maxIssues < 0) {
    throw new RangeError(`maxIssues must be a non-negative integer, not ${maxIssues}`);
  }
  const maxRecords = options.maxRecords ?? MAX_RECORDS;
  if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_UNITS) {
    throw new RangeError(`maxRecords must be from 1 to ${MAX_UNITS}, not ${maxRecords}`);
  }
  const summaries = options.summary === true ? new Summaries() : null;
  const overrides = options.overrides ?? [];
  if (!Array.isArray(overrides)) {
    throw new RangeError("overrides must be an array of documents, even for one document");
  }
  const collector = new Collector(maxIssues, summaries, severityRules(overrides));
  const envelope = new EnvelopeChecker(collector);
  // Counted, not collected: an index is that of the last interchange, or of a new one.
  let interchangeCount = 0;
  let lastInterchange = -1;
  const enter = (index: number): void => {
    if (index !== lastInterchange) {
      lastInterchange = index;
      interchangeCount++;
    }
  };
  /** The issues found in values, by code, to tell those that were not kept. */
  const inValues = new Map<IssueCode, number>();
  const parseOptions: ParseOptions = {
    maxIssues,
    onIssue: (code, position, offset) => {
      inValues.set(code, (inValues.get(code) ?? 0) + 1);
      if (collector.severityOf(code) === "error") {
        summaries?.pending(code, position, offset);
      }
    },
    onLoneAdvice: (interchange, una) => {
      const { start } = una;
      checkRoom(1, () => ({ offset: start, ...interchange.locate(start), segment: 0, tag: "UNA" }));
      enter(interchange.index);
      summaries?.lone(interchange, una);
      collector.add(
        {
          code: "MISSING_ENVELOPE_SEGMENT",
          segment: 1,
          tag: null,
          expected: "UNB",
          offset: una.end,
        },
        (offset) => interchange.locate(offset),
      );
    },
    ...(options.memoryBudget === undefined ? {} : { memoryBudget: options.memoryBudget }),
  };
  const registries = (options.registries ?? []).map((registry) =>
    overrides.reduce(applyOverrides, registry),
  );
  const codeLists = options.codeLists ?? "closed";
  if (codeLists !== "closed" && codeLists !== "all" && codeLists !== "off") {
    throw new RangeError(`codeLists must be "closed", "all" or "off", not ${String(codeLists)}`);
  }
  const stream = parseMessages(bytes, parseOptions);
  /** Ends the check at `at` when the file has more issues, or `records` more records, than it may. */
  const checkRoom = (records: number, at: () => TokenizeErrorPosition): void => {
    if (collector.count + stream.issueCount > MAX_ISSUES) {
      const detail = `The file has more than ${MAX_ISSUES} issues before this point`;
      throw new ParseError(ParseErrorCode.TooManyIssues, detail, at());
    }
    if (summaries !== null && summaries.records + records > maxRecords) {
      const detail = `The file holds more than ${maxRecords} interchanges, groups and messages, the most that one file is answered for`;
      throw new ParseError(ParseErrorCode.TooManyRecords, detail, at());
    }
  };
  let complete = true;
  let messageCount = 0;
  try {
    for (const item of stream.items()) {
      enter(item.interchange.index);
      checkRoom(summaries?.adds(item) ?? 0, () => startOf(item));
      summaries?.begin(item);
      if (item.kind === "message") {
        messageCount++;
        envelope.message(item);
        if (registries.length > 0) {
          checkMessage(item, registries, collector, codeLists);
        }
      } else {
        envelope.envelope(item);
      }
    }
  } catch (error) {
    if (!(error instanceof TokenizeError || error instanceof ParseError)) {
      throw error;
    }
    complete = false;
    collector.addStop(error);
  }
  envelope.finish(complete);
  summaries?.finish();

  for (const issue of stream.issues) {
    collector.addParseIssue(issue);
    inValues.set(issue.code, (inValues.get(issue.code) ?? 0) - 1);
  }
  for (const [code, count] of inValues) {
    collector.addDropped(code, count);
  }
  if (complete && interchangeCount === 0) {
    collector.add({ code: "NO_INTERCHANGE", segment: 1, tag: null, offset: 0 }, () => ({
      line: 1,
      column: 1,
    }));
  }

  return {
    issues: collector.issues(),
    issueCount: collector.count,
    errorCount: collector.errors,
    warningCount: collector.warnings,
    valid: collector.errors === 0,
    complete,
    stopped: collector.stopped,
    messageCount,
    interchangeCount,
    interchanges: summaries?.list ?? [],
  };
}
