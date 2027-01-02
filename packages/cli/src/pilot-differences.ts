import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ErpReport } from "./compare.ts";
import { differenceText, type EdifactReport } from "./compare-edifact.ts";
import { plain } from "./plain.ts";
import { writeWhole } from "./write-whole.ts";

/*
 * The differences of each day, kept: `reports/<date>/differences.json`. A day compared again loses
 * the differences that are gone from its reports, and criterion 5 asks what became of each one that
 * was ever reported. So this file keeps them all, each with an id by which the log of differences
 * explains it, and whether the last comparison of the day still has it. One is gone only when that
 * comparison has its document on both sides: a fault is not fixed by taking its files away. Real
 * data, as the reports.
 */

/** A difference, as a report has it. */
export interface FoundDifference {
  /** The type of its message, when the report gives one (EDIFACT). */
  readonly type?: string;
  /** The document it is in: its type and number, its reference, or its file. */
  readonly of: string;
  /** Where it is, without the values: what the differences of one cause have in common. */
  readonly place: string;
  readonly text: string;
  /** The side that alone has the document, or whose file could not be read: nothing to compare. */
  readonly side?: Side;
  /** What makes it this difference: no line or segment number, which a change elsewhere moves. */
  readonly identity: readonly unknown[];
}

type Side = "ours" | "theirs";

/** What a comparison found, and how often it has each document, or each file, on both sides. */
export interface Findings {
  readonly differences: Iterable<FoundDifference>;
  readonly pairs: ReadonlyMap<string, number>;
}

export interface DayDifference extends Omit<FoundDifference, "identity"> {
  /**
   * The same for the same difference whenever its day is compared, and another one as soon as a
   * value changes: what explains it never covers something else.
   */
  readonly id: string;
  readonly flow: string;
  readonly firstSeen: string;
  /** Whether it is still there: the last comparison of the day found it, or has it `away`. */
  readonly present: boolean;
  /** How often its document was on both sides when it was last found. */
  readonly pairs?: number;
  /**
   * The last comparison of the day did not find it, and does not have its document on both sides
   * either: nothing says that it is fixed. It is then still there, unless only Libredi had the
   * document: to take away what should not have been written is how that is fixed, and someone else
   * than the author of its entry in the log has to agree that it was.
   */
  readonly away?: true;
}

const only = (kind: string) => `only in ${kind === "onlyOurs" ? "ours" : "theirs"}`;

/** How often each document, and each file by its side, is among those compared with the other side. */
function pairsOf(
  compared: Iterable<{ readonly of: string; readonly ours: string; readonly theirs: string }>,
): Map<string, number> {
  const pairs = new Map<string, number>();
  for (const { of, ours, theirs } of compared) {
    for (const key of [of, fileKey("ours", ours), fileKey("theirs", theirs)]) {
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
    }
  }
  return pairs;
}

const fileKey = (side: Side, path: string) => JSON.stringify([side, basename(path)]);

/** How often the document of a difference is on both sides; its file, for one that was not read. */
const timesPaired = (
  { of, side }: Pick<FoundDifference, "of" | "side">,
  pairs: ReadonlyMap<string, number>,
): number => pairs.get(of) ?? pairs.get(fileKey(side ?? "ours", of)) ?? 0;

const nameOf = (file: ErpReport["files"][number]) =>
  file.reference ?? basename(file.ours ?? file.theirs ?? "");

/** What a report of `libredi compare --json` holds. */
export const erpFindings = (report: ErpReport): Findings => ({
  differences: erpDifferences(report),
  pairs: pairsOf(
    report.files.flatMap((file) => {
      const { ours, theirs, result } = file;
      if (ours === null || theirs === null || result === "unreadable") return [];
      return [{ of: nameOf(file), ours, theirs }];
    }),
  ),
});

/** The differences of a report of `libredi compare --json`. */
function* erpDifferences(report: ErpReport): Generator<FoundDifference> {
  for (const file of report.files) {
    const of = nameOf(file);
    if (file.result === "onlyOurs" || file.result === "onlyTheirs") {
      const place = `file ${only(file.result)}`;
      const side = file.result === "onlyOurs" ? "ours" : "theirs";
      yield { of, place, text: place, side, identity: [file.result] };
    } else if (file.result === "unreadable") {
      const side = file.unreadable?.side ?? (file.ours === null ? "theirs" : "ours");
      const why = file.problem ?? file.unreadable?.message ?? "";
      const place = `file not readable, ${side}`;
      yield { of, place, text: `${side}: ${why}`, side, identity: ["unreadable", side, why] };
    }
    for (const difference of file.differences ?? []) {
      if (difference.kind === "writing") {
        const { what, ours, theirs } = difference;
        const text = `${what}: ours ${ours}, theirs ${theirs}`;
        yield { of, place: what, text, identity: ["writing", what, ours, theirs] };
        continue;
      }
      const { record } = difference;
      if (difference.kind === "field") {
        const { column, ours, theirs } = difference;
        yield {
          of,
          place: `${record}.${column}`,
          text: `line ${ours.line}, ${record}.${column}: ours ${JSON.stringify(ours.value)}, theirs ${JSON.stringify(theirs.value)}`,
          identity: [record, column, ours.value, theirs.value],
        };
      } else {
        const place = `${record} ${only(difference.kind)}`;
        yield {
          of,
          place,
          text: `line ${difference.line}, ${place}: ${difference.values.join(" | ")}`,
          identity: [difference.kind, record, ...difference.values],
        };
      }
    }
  }
}

const documentOf = ({ type, document }: EdifactReport["messages"][number]) =>
  `${type} ${document}`.trim();

/** What a report of `libredi compare-edifact --json` holds. */
export const edifactFindings = (report: EdifactReport): Findings => ({
  differences: edifactDifferences(report),
  pairs: pairsOf(
    report.messages.flatMap((message) => {
      const { ours, theirs } = message;
      if (ours === null || theirs === null) return [];
      return [{ of: documentOf(message), ours: ours.file, theirs: theirs.file }];
    }),
  ),
});

/** The differences of a report of `libredi compare-edifact --json`. */
function* edifactDifferences(report: EdifactReport): Generator<FoundDifference> {
  for (const message of report.messages) {
    const { type } = message;
    const of = documentOf(message);
    if (message.result === "onlyOurs" || message.result === "onlyTheirs") {
      const place = `message ${only(message.result)}`;
      const side = message.result === "onlyOurs" ? "ours" : "theirs";
      yield { type, of, place, text: place, side, identity: [message.result] };
    } else if (message.problem !== undefined) {
      const side = message.ours === null ? "theirs" : "ours";
      const text = `${side}: ${message.problem}`;
      const place = `message not paired, ${side}`;
      yield { type, of, place, text, side, identity: ["problem", text] };
    }
    for (const difference of message.differences ?? []) {
      const text = differenceText(difference);
      switch (difference.kind) {
        case "envelope": {
          const { side, code, message: why } = difference;
          const place = `envelope of ${side}, ${code}`;
          yield { type, of, place, text, identity: ["envelope", side, code, why] };
          break;
        }
        case "writing": {
          const { what, ours, theirs } = difference;
          const place = what.replace(/segment \d+/, "a segment");
          yield { type, of, place, text, identity: ["writing", what, ours, theirs] };
          break;
        }
        default: {
          const { segment, qualifier, within } = difference;
          const tag = qualifier === undefined ? segment : `${segment}+${qualifier}`;
          if (difference.kind === "element") {
            const { element, component, repetition, ours, theirs } = difference;
            const at = [element, component, repetition ?? 1];
            yield {
              type,
              of,
              place: `${tag} ${element}.${component}`,
              text,
              identity: [tag, within, ...at, ours.value, theirs.value],
            };
          } else {
            const place =
              difference.kind === "moved" ? `${tag} moved` : `${tag} ${only(difference.kind)}`;
            const identity = [difference.kind, within, difference.text];
            yield { type, of, place, text, identity };
          }
        }
      }
    }
  }
  for (const { side, file, message } of report.unreadable) {
    const place = `file not readable, ${side}`;
    const identity = ["unreadable", side, message];
    yield { of: basename(file), place, text: `${side}: ${message}`, side, identity };
  }
}

/**
 * The differences of a flow on a day, each with its id. The day is part of it, since a file without
 * a reference has the same name each day; the second of two that are the same has its own.
 */
function identified(
  day: string,
  flow: string,
  { differences, pairs }: Findings,
  now: string,
): DayDifference[] {
  const seen = new Map<string, number>();
  return Array.from(differences, ({ identity, ...difference }) => {
    const key = JSON.stringify([day, flow, difference.of, identity]);
    const times = (seen.get(key) ?? 0) + 1;
    seen.set(key, times);
    const hash = createHash("sha256").update(`${key}\n${times}`).digest("hex");
    const text = plain(difference.text);
    return {
      id: `d-${hash.slice(0, 12)}`,
      flow,
      ...difference,
      text,
      firstSeen: now,
      present: true,
      pairs: timesPaired(difference, pairs),
    };
  });
}

/**
 * A difference that the comparison of now did not find: gone when it has the document on both
 * sides, as often as when the difference was found, since two messages may have one number.
 */
function notFound(
  { away: _, ...difference }: DayDifference,
  pairs: ReadonlyMap<string, number>,
): DayDifference {
  const gone = timesPaired(difference, pairs) >= Math.max(1, difference.pairs ?? 1);
  return gone
    ? { ...difference, present: false }
    : { ...difference, present: difference.side !== "ours", away: true };
}

const fileOf = (reports: string, day: string) => join(reports, day, "differences.json");

const isDifferences = (value: unknown): value is DayDifference[] =>
  Array.isArray(value) &&
  value.every(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      ["id", "flow", "of", "place", "text", "firstSeen"].every(
        (key) => typeof entry[key] === "string",
      ) &&
      typeof entry.present === "boolean",
  );

/** The differences kept of a day; none for a day without the file. Throws on one it cannot read. */
export async function differencesOf(reports: string, day: string): Promise<DayDifference[]> {
  let text: string;
  try {
    text = await readFile(fileOf(reports, day), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // The error of the parser quotes the file, which holds values: it is not repeated.
  let differences: unknown;
  try {
    differences = JSON.parse(text);
  } catch {
    differences = undefined;
  }
  if (!isDifferences(differences)) {
    throw new Error(`${day}/differences.json is not the list that libredi pilot day wrote`);
  }
  return differences;
}

/**
 * Keeps the differences of the flows compared now: those found again keep when they were first
 * seen, those not found any more stay, as gone or as away. The flows that are not in `found` (not
 * compared this time, or taken out of the pilot file) stay as they were.
 */
export async function keepDifferences(
  reports: string,
  day: string,
  found: ReadonlyMap<string, Findings>,
  now: string,
): Promise<DayDifference[]> {
  const before = await differencesOf(reports, day);
  const earlier = new Map(before.map((difference) => [difference.id, difference]));
  const current = [...found].flatMap(([flow, findings]) => identified(day, flow, findings, now));
  const ids = new Set(current.map((difference) => difference.id));
  const kept = [
    ...current.map((difference) => ({
      ...difference,
      firstSeen: earlier.get(difference.id)?.firstSeen ?? difference.firstSeen,
    })),
    ...before
      .filter((difference) => !ids.has(difference.id))
      .map((difference) => {
        const findings = found.get(difference.flow);
        return findings === undefined ? difference : notFound(difference, findings.pairs);
      }),
  ];
  // Whole, or as it was: what was found before is the one thing a day compared again cannot redo.
  await writeWhole(fileOf(reports, day), `${JSON.stringify(kept, null, 2)}\n`);
  return kept;
}
