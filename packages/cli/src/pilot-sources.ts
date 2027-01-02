import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { dayOf, isDay } from "./pilot-days.ts";
import { type Pilot, PilotError } from "./pilot-file.ts";
import { reason } from "./plain.ts";

/*
 * The folders that the days of the pilot are gathered from, listed again when the report is made: a
 * file that came in after the comparison of its day, on a day that was not compared, or next to the
 * folders of the days, is in no summary. Only the folders themselves can tell.
 */

/** The files of one day, on one side of a flow, that no comparison has. */
export interface Unseen {
  readonly flow: string;
  readonly side: "ours" | "theirs";
  readonly date: string;
  readonly names: readonly string[];
}

/** What is in a folder of a side that is no day, such as the files that a fix replaced. */
export interface Aside {
  readonly flow: string;
  readonly side: "ours" | "theirs";
  readonly folder: string;
  readonly files: number;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * What a folder holds, each with the day it belongs to (see `gather` of pilot-day.ts); `aside` is told
 * of its folders that are no day, which no comparison reads.
 */
async function* entriesOf(
  folder: string,
  timeZone: string,
  aside: (folder: string, files: number) => void,
): AsyncGenerator<{ readonly date: string; readonly name: string; readonly path: string }> {
  for (const { name } of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, name);
    const found = await stat(path).catch((error: unknown) => {
      // A link to nothing, or a file taken away since the folder was listed.
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (found === undefined) continue;
    if (!found.isDirectory()) yield { date: dayOf(found.mtime, timeZone), name, path };
    else if (isDay(name)) {
      for (const inner of await readdir(path)) {
        yield { date: name, name: inner, path: join(path, inner) };
      }
    } else aside(name, (await readdir(path)).length);
  }
}

/** Whether two paths are files with the same content. */
async function same(path: string, copy: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([stat(path), stat(copy)]);
    if (!a.isFile() || !b.isFile() || a.size !== b.size) return false;
    return (await readFile(path)).equals(await readFile(copy));
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** The days whose copy of a side of a flow has each name. */
async function copiesOf(
  reports: string,
  days: readonly string[],
  flow: string,
  side: string,
): Promise<Map<string, string[]>> {
  const copies = new Map<string, string[]>();
  for (const day of days) {
    const names = await readdir(join(reports, day, flow, side)).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    for (const name of names) copies.set(name, [...(copies.get(name) ?? []), day]);
  }
  return copies;
}

/**
 * The files of the pilot's folders, from its first day, whose content is in no copy that a day was
 * compared from; `days` are those that have reports.
 */
export async function unseenOf(
  pilot: Pilot,
  days: readonly string[],
  start: string,
): Promise<{ readonly unseen: Unseen[]; readonly aside: Aside[] }> {
  const unseen: Unseen[] = [];
  const aside: Aside[] = [];
  for (const [i, flow] of pilot.flows.entries()) {
    for (const side of ["ours", "theirs"] as const) {
      const copies = await copiesOf(pilot.reports, days, flow.name, side);
      const names = new Map<string, string[]>();
      try {
        const other = (folder: string, files: number) => {
          if (files > 0) aside.push({ flow: flow.name, side, folder, files });
        };
        for await (const { date, name, path } of entriesOf(flow[side], pilot.timeZone, other)) {
          if (date < start) continue;
          // The copy of its own day first: the others are for a file whose time changed since.
          const having = (copies.get(name) ?? []).toSorted(
            (a, b) => Number(b === date) - Number(a === date),
          );
          let seen = false;
          for (const day of having) {
            seen = await same(path, join(pilot.reports, day, flow.name, side, name));
            if (seen) break;
          }
          if (!seen) names.set(date, [...(names.get(date) ?? []), name]);
        }
      } catch (error) {
        throw new PilotError(`flows[${i}].${side} cannot be read: ${reason(error)}`);
      }
      for (const date of [...names.keys()].sort()) {
        unseen.push({ flow: flow.name, side, date, names: (names.get(date) ?? []).sort() });
      }
    }
  }
  return { unseen, aside };
}
