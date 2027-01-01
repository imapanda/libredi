import { checkCharacters } from "./characters.ts";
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
import { type Interchange, type ReadOptions, readSegments } from "./segments.ts";

export interface ValidateOptions extends ReadOptions {
  /** Most issues to keep (all are counted). Default 1000. */
  readonly maxIssues?: number;
}

export interface ValidationReport {
  /** The first issues of the file, in file order, at most `maxIssues` of them. */
  readonly issues: readonly ValidationIssue[];
  /** How many issues were found, including the ones that were not kept. */
  readonly issueCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  /** No error was found. Warnings do not count. */
  readonly valid: boolean;
  /**
   * The whole file was read. False when the check stopped on a problem that makes the rest of the file
   * unreadable: the issue says which, and what comes after it has not been checked.
   */
  readonly complete: boolean;
  /** Read before the check ended. */
  readonly interchangeCount: number;
  readonly groupCount: number;
  readonly transactionSetCount: number;
}

const DEFAULT_MAX_ISSUES = 1000;

/**
 * Keeps the first issues of the file and counts all of them. The checkers go over a segment one after
 * the other, so the kept issues are a list sorted by offset and cut at the limit.
 */
class Collector implements IssueSink {
  readonly #max: number;
  readonly kept: ValidationIssue[] = [];
  errors = 0;
  warnings = 0;

  constructor(max: number) {
    this.#max = max;
  }

  add(draft: IssueDraft, interchange: Interchange): void {
    this.#note(draft, (offset) => interchange.locate(offset));
  }

  /** The error that stopped the reader. */
  addStop(error: X12ReadError): void {
    if (!isIssueCode(error.code)) {
      throw error;
    }
    this.#note(
      {
        code: error.code,
        segment: error.segment,
        tag: error.tag,
        element: error.element,
        message: error.detail,
        offset: error.offset,
      },
      () => ({ line: error.line, column: error.column }),
    );
  }

  #note(draft: IssueDraft, locate: (offset: number) => LineColumn): void {
    if (ISSUE_CATALOGUE[draft.code].severity === "error") {
      this.errors++;
    } else {
      this.warnings++;
    }
    const { kept } = this;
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
}

/**
 * Checks a file and reports what is wrong with it, in plain language: the file itself (the ISA that
 * opens it, the tags, the characters, a file that is cut off) and its envelopes (the data they must
 * have, their control numbers and their counts). The file is read once, a segment at a time, so the
 * memory used does not depend on its size.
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
  const collector = new Collector(maxIssues);
  const envelope = new EnvelopeChecker(collector);
  const counts = { ISA: 0, GS: 0, ST: 0 };
  let complete = true;
  const segments = readSegments(bytes, options);
  try {
    for (const segment of segments) {
      const { tag } = segment;
      if (tag === "ISA" || tag === "GS" || tag === "ST") {
        counts[tag]++;
      }
      envelope.feed(segment);
      checkCharacters(segment, collector);
    }
  } catch (error) {
    if (!(error instanceof X12ReadError)) {
      throw error;
    }
    complete = false;
    collector.addStop(error);
  }
  envelope.finish(complete);

  return {
    issues: collector.kept,
    issueCount: collector.errors + collector.warnings,
    errorCount: collector.errors,
    warningCount: collector.warnings,
    valid: collector.errors === 0,
    complete,
    interchangeCount: counts.ISA,
    groupCount: counts.GS,
    transactionSetCount: counts.ST,
  };
}
