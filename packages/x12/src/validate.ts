import { EnvelopeChecker, type IssueSink } from "./envelope.ts";
import { X12ReadError } from "./errors.ts";
import {
  ISSUE_CATALOGUE,
  type IssueDraft,
  isIssueCode,
  makeIssue,
  type ValidationIssue,
} from "./issues.ts";
import type { LineColumn } from "./line-index.ts";
import type { X12Schema } from "./schema.ts";
import { type Interchange, type ReadOptions, readSegments } from "./segments.ts";
import { TransactionSetChecker } from "./set-checker.ts";
import { type InterchangeSummary, Summaries } from "./summary.ts";

export interface ValidateOptions extends ReadOptions {
  /** Most issues to keep (all are counted). Default 1000. */
  readonly maxIssues?: number;
  /**
   * What the transaction sets hold, from `loadSchema` of `@libredi/x12/schema`. Each is checked against the
   * first schema that lists the version of its group and the transaction set; one that none describes gets
   * a warning. Without schemas only the file and its envelopes are checked, and nothing is said.
   */
  readonly schemas?: readonly X12Schema[];
  /**
   * Keep what was found for each interchange, group and transaction set, in `report.interchanges`: what an
   * acknowledgement needs. Costs a small record for each. Default false.
   */
  readonly summary?: boolean;
}

export interface ValidationReport {
  /** The first issues of the file, in file order, at most `maxIssues` of them. */
  readonly issues: readonly ValidationIssue[];
  /** How many issues were found, including the ones that were not kept. */
  readonly issueCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  /**
   * No error was found: the file can be read, its envelopes are well formed, and so are the transaction sets
   * that were checked. Warnings do not count, and a transaction set that no schema describes is one: compare
   * `checkedCount` with `transactionSetCount`. It does not say that the qualifiers, versions and flags of the
   * envelopes are the ones you expect.
   */
  readonly valid: boolean;
  /**
   * The whole file was read. False when the check stopped on a problem that makes the rest of the file
   * unreadable: `stoppedBy` is that problem, and what comes after it has not been checked.
   */
  readonly complete: boolean;
  /** What stopped the check, or null. It is one of `issues` too, unless `maxIssues` came first. */
  readonly stoppedBy: ValidationIssue | null;
  /** Read before the check ended. */
  readonly interchangeCount: number;
  readonly groupCount: number;
  readonly transactionSetCount: number;
  /** The transaction sets that one of the schemas describes, and that were checked against it. */
  readonly checkedCount: number;
  /** With `summary: true`, one record for each interchange; empty otherwise. */
  readonly interchanges: readonly InterchangeSummary[];
  /**
   * With `summary: true`, every interchange, group and transaction set that was read has its record. False for a
   * file with more than 10,000 interchanges, or 100,000 groups and transaction sets: the rest was checked, and is
   * in the counts and the issues only.
   */
  readonly summaryComplete: boolean;
}

const DEFAULT_MAX_ISSUES = 1000;

/**
 * Keeps the first issues of the file and counts all of them. The checkers go over a segment one after
 * the other, so the kept issues are a list sorted by offset and cut at the limit.
 */
class Collector implements IssueSink {
  readonly #max: number;
  readonly #summaries: Summaries | null;
  readonly kept: ValidationIssue[] = [];
  errors = 0;
  warnings = 0;

  constructor(max: number, summaries: Summaries | null) {
    this.#max = max;
    this.#summaries = summaries;
  }

  add(draft: IssueDraft, interchange: Interchange): void {
    if (ISSUE_CATALOGUE[draft.code].severity === "error") {
      this.#summaries?.note(draft);
    }
    this.#note(draft, interchange.index, (offset) => interchange.locate(offset));
  }

  /** The error that stopped the reader. */
  addStop(error: X12ReadError): ValidationIssue {
    if (!isIssueCode(error.code)) {
      throw error;
    }
    this.#summaries?.stop(error.code, error.interchange);
    const draft = {
      code: error.code,
      segment: error.segment,
      tag: error.tag,
      element: error.element,
      message: error.detail,
      offset: error.offset,
    };
    const locate = (): LineColumn => ({ line: error.line, column: error.column });
    this.#note(draft, error.interchange, locate);
    return makeIssue(draft, error.interchange, locate);
  }

  #note(draft: IssueDraft, interchange: number, locate: (offset: number) => LineColumn): void {
    if (ISSUE_CATALOGUE[draft.code].severity === "error") {
      this.errors++;
    } else {
      this.warnings++;
    }
    const { kept } = this;
    if (kept.length >= this.#max && draft.offset >= (kept[kept.length - 1]?.offset ?? 0)) {
      return;
    }
    const issue = makeIssue(draft, interchange, locate);
    let at = kept.length;
    while (at > 0 && (kept[at - 1] as ValidationIssue).offset > issue.offset) {
      at--;
    }
    kept.splice(at, 0, issue);
    if (kept.length > this.#max) {
      kept.pop();
    }
  }
}

/**
 * Checks a file and reports what is wrong with it, in plain language: the file itself (the ISA that
 * opens it, the tags, the characters, a file that is cut off) and its envelopes (the data they must
 * have, their control numbers and their counts) and, against the schemas it is given, the structure and the
 * values of its transaction sets. The file is read once, a segment at a time, so the memory used does not
 * depend on its size.
 *
 * It never throws for a problem in the file: one that stops the reader ends the check with an issue
 * (`complete` is then false), and everything before it has been checked. It throws for a call that is not
 * valid: an option out of its range, or an input that is not bytes or is 2 GiB or more.
 */
export function validate(bytes: Uint8Array, options: ValidateOptions = {}): ValidationReport {
  const maxIssues = options.maxIssues ?? DEFAULT_MAX_ISSUES;
  if (!Number.isInteger(maxIssues) || maxIssues < 0) {
    throw new RangeError(`maxIssues must be a whole number, not ${maxIssues}`);
  }
  const schemas = options.schemas ?? [];
  const summaries = options.summary === true ? new Summaries() : null;
  const collector = new Collector(maxIssues, summaries);
  let checkedCount = 0;
  const onChecked = (): void => {
    checkedCount++;
    summaries?.setIsChecked();
  };
  // The summaries are around the others: what the schema says of a transaction set is filed under it.
  const envelope = new EnvelopeChecker(collector, [
    ...(schemas.length > 0 ? [new TransactionSetChecker(schemas, collector, onChecked)] : []),
    ...(summaries === null ? [] : [summaries]),
  ]);
  const counts = { ISA: 0, GS: 0, ST: 0 };
  let stoppedBy: ValidationIssue | null = null;
  const segments = readSegments(bytes, options);
  try {
    for (const segment of segments) {
      const { tag } = segment;
      if (tag === "ISA" || tag === "GS" || tag === "ST") {
        counts[tag]++;
      }
      envelope.feed(segment);
    }
  } catch (error) {
    if (!(error instanceof X12ReadError)) {
      throw error;
    }
    stoppedBy = collector.addStop(error);
  }
  // An interchange that the error is not in was over, and lacks what it lacks.
  envelope.finish(stoppedBy !== null && stoppedBy.interchange === counts.ISA - 1);

  return {
    issues: collector.kept,
    issueCount: collector.errors + collector.warnings,
    errorCount: collector.errors,
    warningCount: collector.warnings,
    valid: collector.errors === 0,
    complete: stoppedBy === null,
    stoppedBy,
    interchangeCount: counts.ISA,
    groupCount: counts.GS,
    transactionSetCount: counts.ST,
    checkedCount,
    interchanges: summaries?.list ?? [],
    summaryComplete: summaries?.complete ?? false,
  };
}
