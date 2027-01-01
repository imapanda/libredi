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
 * explains it, and whether the last comparison of the day still has it. Real data, as the reports.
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
  /** What makes it this difference: no line or segment number, which a change elsewhere moves. */
  readonly identity: readonly unknown[];
}

export interface DayDifference extends Omit<FoundDifference, "identity"> {
  /**
   * The same for the same difference whenever its day is compared, and another one as soon as a
   * value changes: what explains it never covers something else.
   */
  readonly id: string;
  readonly flow: string;
  readonly firstSeen: string;
  /** Whether the last comparison of the day still found it. */
  readonly present: boolean;
}

const only = (kind: string) => `only in ${kind === "onlyOurs" ? "ours" : "theirs"}`;

/** The differences of a report of `libredi compare --json`. */
export function* erpDifferences(report: ErpReport): Generator<FoundDifference> {
  for (const file of report.files) {
    const of = file.reference ?? basename(file.ours ?? file.theirs ?? "");
    if (file.result === "onlyOurs" || file.result === "onlyTheirs") {
      const place = `file ${only(file.result)}`;
      yield { of, place, text: place, identity: [file.result] };
    } else if (file.result === "unreadable") {
      const side = file.unreadable?.side ?? (file.ours === null ? "theirs" : "ours");
      const why = file.problem ?? file.unreadable?.message ?? "";
      const place = `file not readable, ${side}`;
      yield { of, place, text: `${side}: ${why}`, identity: ["unreadable", side, why] };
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

/** The differences of a report of `libredi compare-edifact --json`. */
export function* edifactDifferences(report: EdifactReport): Generator<FoundDifference> {
  for (const message of report.messages) {
    const { type } = message;
    const of = `${type} ${message.document}`.trim();
    if (message.result === "onlyOurs" || message.result === "onlyTheirs") {
      const place = `message ${only(message.result)}`;
      yield { type, of, place, text: place, identity: [message.result] };
    } else if (message.problem !== undefined) {
      const side = message.ours === null ? "theirs" : "ours";
      const text = `${side}: ${message.problem}`;
      yield { type, of, place: `message not paired, ${side}`, text, identity: ["problem", text] };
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
    yield { of: basename(file), place, text: `${side}: ${message}`, identity };
  }
}

/**
 * The differences of a flow on a day, each with its id. The day is part of it, since a file without
 * a reference has the same name each day; the second of two that are the same has its own.
 */
function identified(
  day: string,
  flow: string,
  found: Iterable<FoundDifference>,
  now: string,
): DayDifference[] {
  const seen = new Map<string, number>();
  return Array.from(found, ({ identity, ...difference }) => {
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
    };
  });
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
 * seen, those not found any more stay, as gone. The flows that are not in `found` (not compared
 * this time, or taken out of the pilot file) stay as they were.
 */
export async function keepDifferences(
  reports: string,
  day: string,
  found: ReadonlyMap<string, Iterable<FoundDifference>>,
  now: string,
): Promise<DayDifference[]> {
  const before = await differencesOf(reports, day);
  const earlier = new Map(before.map((difference) => [difference.id, difference]));
  const current = [...found].flatMap(([flow, differences]) =>
    identified(day, flow, differences, now),
  );
  const ids = new Set(current.map((difference) => difference.id));
  const kept = [
    ...current.map((difference) => ({
      ...difference,
      firstSeen: earlier.get(difference.id)?.firstSeen ?? difference.firstSeen,
    })),
    ...before
      .filter((difference) => !ids.has(difference.id))
      .map((difference) =>
        found.has(difference.flow) ? { ...difference, present: false } : difference,
      ),
  ];
  // Whole, or as it was: what was found before is the one thing a day compared again cannot redo.
  await writeWhole(fileOf(reports, day), `${JSON.stringify(kept, null, 2)}\n`);
  return kept;
}
