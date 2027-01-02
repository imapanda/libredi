import { type CodeListCheck, checkSegment } from "./elements.ts";
import { EnvelopeChecker, type IssueSink } from "./envelope.ts";
import { ParseError, ParseErrorCode, TokenizeError } from "./errors.ts";
import {
  ISSUE_CATALOGUE,
  type IssueCode,
  type IssueDraft,
  isIssueCode,
  makeIssue,
  shown,
  type ValidationIssue,
} from "./issues.ts";
import { MAX_ISSUES, MAX_RECORDS } from "./limits.ts";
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
  /** Most issues to keep (all are counted). Default 1000. */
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
   * `report.interchanges`: what a CONTRL needs. Costs a record per message, of 100,000 at most:
   * the check of a file with more stops there (`TOO_MANY_RECORDS`). Default false.
   */
  readonly summary?: boolean;
}

export interface ValidationReport {
  /** The first issues found, in file order, at most `maxIssues` of them. */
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
 * Keeps the first issues of the file, counts all of them. The checkers find their issues message by
 * message, and the ones of a message in the order of the checks and not of the file, so the kept
 * ones are a list sorted by offset and cut at the limit: an issue that would come after the last
 * one kept, when the list is full, is only counted.
 */
class Collector implements IssueSink {
  readonly #max: number;
  readonly #kept: ValidationIssue[] = [];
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
    this.#summaries = summaries;
    this.#severities = severities;
  }

  /** `summarised` is false for an issue that the summary has already counted (see `Summaries.pending`). */
  add(original: IssueDraft, locate: (offset: number) => LineColumn, summarised = true): void {
    const rule = this.#severities.get(original.code);
    if (rule === "off") {
      return;
    }
    const draft = rule === undefined ? original : { ...original, severity: rule };
    this.count++;
    if ((draft.severity ?? ISSUE_CATALOGUE[draft.code].severity) === "error") {
      this.errors++;
      if (summarised) {
        this.#summaries?.note(draft);
      }
    } else {
      this.warnings++;
    }
    const kept = this.#kept;
    if (kept.length >= this.#max && draft.offset >= (kept[kept.length - 1]?.offset ?? 0)) {
      return;
    }
    const issue = makeIssue(draft, locate);
    let at = kept.length;
    while (at > 0 && (kept[at - 1] as ValidationIssue).offset > issue.offset) {
      at--;
    }
    kept.splice(at, 0, issue);
    if (kept.length > this.#max) {
      kept.pop();
    }
  }

  /** An issue the splitter found in a value (INVALID_CHARACTER, UNSUPPORTED_CHARSET). */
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

  /** Issues the splitter counted but did not keep: they are all errors. */
  addDropped(count: number): void {
    this.count += count;
    this.errors += count;
  }

  /** The kept issues, in file order. */
  issues(): ValidationIssue[] {
    return this.#kept;
  }
}

/** The error for a file that is not checked from `item` on. */
function stopAt(item: Message | Envelope, code: ParseErrorCode, detail: string): ParseError {
  const first = item.kind === "message" ? item.unh : (item.segments[0] as Segment);
  return new ParseError(code, detail, {
    offset: first.start,
    ...item.interchange.locate(first.start),
    segment: first.number,
    tag: first.tag,
  });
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
  const summaries = options.summary === true ? new Summaries() : null;
  const overrides = options.overrides ?? [];
  if (!Array.isArray(overrides)) {
    throw new RangeError("overrides must be an array of documents, even for one document");
  }
  const collector = new Collector(maxIssues, summaries, severityRules(overrides));
  const envelope = new EnvelopeChecker(collector);
  const parseOptions: ParseOptions = {
    maxIssues,
    ...(summaries === null
      ? {}
      : { onIssue: (code, position, offset) => summaries.pending(code, position, offset) }),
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
  let complete = true;
  let messageCount = 0;
  // Counted, not collected: an index is that of the last interchange, or of a new one.
  let interchangeCount = 0;
  let lastInterchange = -1;
  try {
    for (const item of stream.items()) {
      if (item.interchange.index !== lastInterchange) {
        lastInterchange = item.interchange.index;
        interchangeCount++;
      }
      if (collector.count + stream.issueCount > MAX_ISSUES) {
        throw stopAt(
          item,
          ParseErrorCode.TooManyIssues,
          `The file has more than ${MAX_ISSUES} issues before this point`,
        );
      }
      if (summaries !== null && summaries.records + summaries.adds(item) > MAX_RECORDS) {
        throw stopAt(
          item,
          ParseErrorCode.TooManyRecords,
          `The file holds more than ${MAX_RECORDS} interchanges and messages, the most that one file is answered for`,
        );
      }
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
  }
  collector.addDropped(stream.issueCount - stream.issues.length);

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
