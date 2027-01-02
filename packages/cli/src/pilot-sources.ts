import { constants } from "node:fs";
import { type FileHandle, open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseInterchanges } from "@libredi/edifact";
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

/** The files of a side that are of a day before the first one of the pilot: nobody looks at them. */
export interface Before {
  readonly flow: string;
  readonly side: "ours" | "theirs";
  readonly date: string;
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
): AsyncGenerator<{
  readonly date: string;
  readonly name: string;
  readonly path: string;
  /** In the folder of its day, and not of the time it has. */
  readonly dated: boolean;
}> {
  for (const { name } of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, name);
    const found = await stat(path).catch((error: unknown) => {
      // A link to nothing, or a file taken away since the folder was listed.
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (found === undefined) continue;
    if (!found.isDirectory())
      yield { date: dayOf(found.mtime, timeZone), name, path, dated: false };
    else if (isDay(name)) {
      for (const inner of await readdir(path)) {
        yield { date: name, name: inner, path: join(path, inner), dated: true };
      }
    } else aside(name, (await readdir(path)).length);
  }
}

/** Without waiting for a writer, if it is a named pipe. */
const READ = constants.O_RDONLY | constants.O_NONBLOCK;

/** Whether two paths are files with the same content, each read from the file that was looked at. */
async function same(path: string, copy: string): Promise<boolean> {
  const handles: FileHandle[] = [];
  try {
    for (const file of [path, copy]) handles.push(await open(file, READ));
    const [mine, other] = handles as [FileHandle, FileHandle];
    const [a, b] = await Promise.all([mine.stat(), other.stat()]);
    if (!a.isFile() || !b.isFile() || a.size !== b.size) return false;
    return (await mine.readFile()).equals(await other.readFile());
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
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
): Promise<{
  readonly unseen: Unseen[];
  readonly aside: Aside[];
  readonly before: Before[];
}> {
  const unseen: Unseen[] = [];
  const before: Before[] = [];
  const aside: Aside[] = [];
  for (const [i, flow] of pilot.flows.entries()) {
    for (const side of ["ours", "theirs"] as const) {
      const copies = await copiesOf(pilot.reports, days, flow.name, side);
      const names = new Map<string, string[]>();
      try {
        const other = (folder: string, files: number) => {
          if (files > 0) aside.push({ flow: flow.name, side, folder, files });
        };
        const entries = entriesOf(flow[side], pilot.timeZone, other);
        for await (const { date, name, path, dated } of entries) {
          if (date < start) {
            before.push({ flow: flow.name, side, date });
            continue;
          }
          // The copy of its own day first: the others are for a file whose time changed since.
          const having = (copies.get(name) ?? [])
            .filter((day) => !dated || day === date)
            .sort((a, b) => Number(b === date) - Number(a === date));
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
  return { unseen, aside, before };
}

/** An interchange of Libredi's with the reference of an earlier one, on another day. */
export interface Repeated {
  readonly flow: string;
  readonly reference: string;
  readonly date: string;
  readonly first: string;
}

/**
 * The interchanges of Libredi's that have the reference of one of another day, for the same
 * recipient: each comparison sees its day only, and a partner drops the second as a duplicate.
 */
export async function repeatedOf(pilot: Pilot, days: readonly string[]): Promise<Repeated[]> {
  const repeated: Repeated[] = [];
  const first = new Map<string, { date: string; name: string; bytes: Buffer }>();
  // Flows of one folder have the same copies: each folder once.
  const folders = new Map(
    pilot.flows.filter(({ files }) => "edifact" in files).map((flow) => [flow.ours, flow.name]),
  );
  for (const flow of folders.values()) {
    for (const date of days) {
      const folder = join(pilot.reports, date, flow, "ours");
      const names = await readdir(folder).catch((error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
      });
      for (const name of names.sort()) {
        const bytes = await readFile(join(folder, name));
        for (const { unb } of parseInterchanges(bytes).interchanges) {
          const reference = unb?.text(5, 1) ?? "";
          if (unb === null || reference === "") continue;
          const party = (element: number) => [unb.text(element, 1), unb.text(element, 2) ?? ""];
          const key = JSON.stringify([party(2), party(3), reference]);
          const before = first.get(key);
          if (before === undefined) first.set(key, { date, name, bytes });
          // The same file, compared on two days as its time changed, is one interchange.
          else if (before.date !== date && !(before.name === name && before.bytes.equals(bytes))) {
            repeated.push({ flow, reference, date, first: before.date });
          }
        }
      }
    }
  }
  return repeated;
}
