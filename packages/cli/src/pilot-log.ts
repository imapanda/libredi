import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import type { DayDifference } from "./pilot-differences.ts";
import { PilotError, yamlReason } from "./pilot-file.ts";

/*
 * The log of differences of the pilot (docs/pilot-exit-criteria.md, "What is done with a
 * difference"): a YAML file that a person writes, in the private environment. Each entry explains
 * the differences it names by their id, with a category, a reason, who wrote it and who agreed.
 */

/** The categories of docs/pilot-exit-criteria.md. */
export const CATEGORIES = {
  libredi: "Libredi is wrong: fixed, and the day compared again",
  provider: "the provider is wrong: accepted",
  convention: "a convention, both are right: accepted, or a rule of the pilot file",
  timing: "the two sides did not process the same that day: the day compared again",
  open: "not understood yet",
} as const;
export type Category = keyof typeof CATEGORIES;

export interface LogEntry {
  readonly ids: readonly string[];
  readonly category: Category;
  readonly reason: string;
  readonly author: string;
  readonly agreedBy: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const KEYS = ["ids", "category", "reason", "author", "agreedBy"];

/**
 * Reads the log, by the id of each difference. What is left empty in an entry is empty here, and
 * the entry explains nothing until it is filled in; what cannot be understood is an error.
 */
export async function readLog(path: string): Promise<Map<string, LogEntry>> {
  let document: unknown;
  try {
    document = parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new PilotError(`cannot read the log of differences: ${yamlReason(error)}`);
  }
  const entries = new Map<string, LogEntry>();
  // An empty file: nothing is explained yet.
  if (document === null || document === undefined) return entries;
  if (!Array.isArray(document)) throw new PilotError("the log of differences is a list");
  for (const [i, entry] of document.entries()) {
    const where = `entry ${i + 1} of the log of differences`;
    if (!isObject(entry)) throw new PilotError(`${where} is { ${KEYS.join(", ")} }`);
    const unknown = Object.keys(entry).find((key) => !KEYS.includes(key));
    if (unknown !== undefined) {
      throw new PilotError(`${where} has no ${unknown}: its keys are ${KEYS.join(", ")}`);
    }
    const { ids } = entry;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      !ids.every((id) => /^d-[0-9a-f]{12}$/.test(id))
    ) {
      throw new PilotError(
        `${where}: ids is a list of ids such as [d-0123456789ab], as libredi pilot differences gives them`,
      );
    }
    const text = (key: string): string => {
      const value = entry[key];
      if (value === null || value === undefined) return "";
      if (typeof value !== "string") throw new PilotError(`${where}: ${key} is a text`);
      return value.trim();
    };
    const category = text("category") || "open";
    if (!Object.hasOwn(CATEGORIES, category)) {
      throw new PilotError(`${where}: category is one of ${Object.keys(CATEGORIES).join(", ")}`);
    }
    const read: LogEntry = {
      ids,
      category: category as Category,
      reason: text("reason"),
      author: text("author"),
      agreedBy: text("agreedBy"),
    };
    for (const id of ids as string[]) {
      if (entries.has(id)) throw new PilotError(`${where}: ${id} is explained twice`);
      entries.set(id, read);
    }
  }
  return entries;
}

/**
 * What an entry of the log makes of a difference. Empty when it is settled: fixed (gone from the
 * comparison of its day, with who said why), or explained and accepted by someone else, as is a
 * message of Libredi alone that was taken away. Otherwise what is missing. `alone` is the one
 * person who may agree with their own explanation.
 */
export function missingOf(
  entry: LogEntry | undefined,
  { present, away }: Pick<DayDifference, "present" | "away">,
  alone: string | undefined,
): string {
  if (entry === undefined) return "not in the log";
  if (entry.category === "open") return "not understood yet";
  if (entry.reason === "") return "no reason";
  if (entry.author === "") return "no author";
  if (entry.category === "libredi" || entry.category === "timing") {
    if (present && away) {
      return "its message is no longer on both sides: put its files back, and its day compared again";
    }
    if (present) return "still there: to be fixed, and its day compared again";
    if (!away) return "";
  }
  if (entry.agreedBy === "") return "nobody agreed";
  const same = entry.agreedBy.toLowerCase() === entry.author.toLowerCase();
  if (same && entry.agreedBy !== alone) return "agreed by its own author";
  return "";
}
