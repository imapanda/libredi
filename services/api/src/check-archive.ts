#!/usr/bin/env node
/*
 * Checks the archive against the database, and the reverse: files the database refers to that are
 * missing or damaged, files of the archive that nothing refers to. It changes neither.
 *
 *   LIBREDI_DATABASE_URL=postgres://... LIBREDI_ARCHIVE_DIR=... node dist/check-archive.js [options]
 *
 * scripts/check-archive.sh runs it in the stack, from the image of the api, with the archive mounted
 * read-only. Exit codes: 0, every file the database refers to is there; 3, some are missing or
 * damaged (not 1, which Node.js and docker compose give for failures of their own; the script gives
 * 1); 2, the check could not be made, or not to its end.
 */
import { parseArgs } from "node:util";
import {
  ArchiveError,
  addressesOfPart,
  type CheckCounts,
  checkArchive,
  FilesystemArchive,
  type Finding,
  isAddress,
} from "@libredi/archive";
import { ArchiveReferences, type Referrer } from "./storage/archive-references.ts";

export const USAGE = `Usage: scripts/check-archive.sh [options]

Checks that every file the database refers to is in the archive, with its size, and counts the files
of the archive that nothing refers to. Changes nothing.

  --read              read every file too, and check that its bytes are those it was stored with
  --rate <MiB/s>      with --read: the most to read in a second (default 20; 0 for no limit)
  --part <k>/<n>      check one part of n only: with --read, a night for each part
  --after <address>   go on after this address, which an interrupted check gives
  --orphans           list the files that nothing refers to, not only their number
  --database <name>   check against another database of the same server (a restored copy)
  --json              one JSON object per line: each finding, then the summary

Exit codes: 0, every file the database refers to is there (and intact, with --read); 1, some are
missing or damaged: docs/operations.md says what to do; 2, the check could not be made to its end.
`;

const MIB = 1024 * 1024;

export class UsageError extends Error {}

export interface Arguments {
  read: boolean;
  bytesPerSecond: number | undefined;
  after: string | undefined;
  until: string | undefined;
  orphans: boolean;
  database: string | undefined;
  json: boolean;
}

/** Reads the command line; throws UsageError with what is wrong with it. */
export function readArguments(args: readonly string[]): Arguments {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        read: { type: "boolean" },
        rate: { type: "string" },
        part: { type: "string" },
        after: { type: "string" },
        orphans: { type: "boolean" },
        database: { type: "string" },
        json: { type: "boolean" },
      },
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const text = (name: string) => values[name] as string | undefined;
  const rate = Number(text("rate") ?? 20);
  if (!(rate >= 0) || text("rate")?.trim() === "") {
    throw new UsageError("--rate is a number of MiB per second");
  }
  let range: { after?: string; until?: string } = {};
  const part = text("part");
  if (part !== undefined) {
    const [, k, n] = /^(\d+)\/(\d+)$/.exec(part) ?? [];
    try {
      range = addressesOfPart(Number(k), Number(n));
    } catch {
      throw new UsageError("--part is k/n, such as 3/30, with n at most 65536");
    }
  }
  const after = text("after");
  if (after !== undefined) {
    if (!isAddress(after)) throw new UsageError("--after is an address: 64 hexadecimal characters");
    if (after > (range.after ?? "")) range = { ...range, after };
  }
  return {
    read: values["read"] === true,
    bytesPerSecond: rate === 0 ? undefined : rate * MIB,
    after: range.after,
    until: range.until,
    orphans: values["orphans"] === true,
    database: text("database"),
    json: values["json"] === true,
  };
}

const size = (bytes: number) =>
  bytes < MIB ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / MIB).toFixed(1)} MiB`;

/** A finding as a line for a person: what, which file, then who refers to it. */
export function describeFinding(finding: Finding, referrers: readonly Referrer[]): string {
  const who = referrers.map(({ message, environment, as }) => `${as} of ${environment} ${message}`);
  const needed = who.length === 0 ? "" : `: ${who.join(", ")}`;
  switch (finding.kind) {
    case "missing":
      return `MISSING    ${finding.sha256} (${size(finding.size)})${needed}`;
    case "damaged":
      return `DAMAGED    ${finding.sha256} (${finding.detail})${needed}`;
    case "unreadable":
      return `UNREADABLE ${finding.sha256} (${finding.detail})${needed}`;
    case "orphan":
      return `orphan     ${finding.sha256} (${size(finding.size)}, stored ${finding.storedAt.toISOString()})`;
    case "stray":
      return `stray      ${finding.path} is not a file of the archive`;
  }
}

/** The end of a report: what was checked, what is wrong, and what to do about it. */
export function summary(counts: CheckCounts, { read }: { read: boolean }): string {
  const lines = [
    `${counts.references} files the database refers to, ${counts.objects} in the archive (${size(counts.bytes)})${read ? `, ${counts.read} read and intact` : ""}.`,
  ];
  const bad = counts.missing + counts.damaged + counts.unreadable;
  if (bad === 0) {
    lines.push(
      read
        ? "Every file the database refers to is there and intact."
        : "Every file the database refers to is there, with its size. --read checks their bytes too.",
    );
  } else {
    lines.push(
      `NOT SOUND: ${counts.missing} missing, ${counts.damaged} damaged, ${counts.unreadable} unreadable. See "The check of the archive" in docs/operations.md.`,
    );
  }
  if (counts.orphans > 0) {
    lines.push(
      `${counts.orphans} files (${size(counts.orphanBytes)}) that nothing refers to, stored over a day ago: harmless, --orphans lists them.`,
    );
  }
  if (counts.recent > 0) {
    lines.push(`${counts.recent} files stored in the last day that nothing refers to yet.`);
  }
  if (counts.planned > 0) {
    lines.push(`${counts.planned} files that retention is about to remove.`);
  }
  if (counts.strays > 0) lines.push(`${counts.strays} files there that are not of the archive.`);
  return lines.join("\n");
}

export interface Streams {
  /** The report. */
  out(line: string): void | Promise<void>;
  /** Progress, and what went wrong. */
  err(line: string): void;
}

/** Runs the check, and gives its exit code. */
export async function run(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  { out, err }: Streams,
  signal: AbortSignal = new AbortController().signal,
): Promise<0 | 2 | 3> {
  if (args.includes("--help") || args.includes("-h")) {
    await out(USAGE);
    return 0;
  }
  let options: Arguments;
  try {
    options = readArguments(args);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(`check-archive: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  const url = env["LIBREDI_DATABASE_URL"];
  if (url === undefined || url === "") {
    err("check-archive: LIBREDI_DATABASE_URL is not set");
    return 2;
  }
  let references: ArchiveReferences | undefined;
  let reached = options.after;
  let bad = 0;
  try {
    references = await ArchiveReferences.connect(url, options.database);
    const database = references;
    const archive = await FilesystemArchive.open(
      env["LIBREDI_ARCHIVE_DIR"] || "/var/lib/libredi/archive",
    );
    const counts = await checkArchive(archive, {
      references: database.list(options.after),
      standing: (sha256) => database.standing(sha256),
      after: options.after,
      until: options.until,
      read: options.read,
      bytesPerSecond: options.bytesPerSecond,
      signal,
      onProgress: (address, { objects }) => {
        reached = address;
        if (objects % 100_000 < 1_000) err(`${objects} files checked, up to ${address}`);
      },
      onFinding: async (finding) => {
        if (finding.kind === "orphan" && !options.orphans) return;
        const needed = finding.kind !== "orphan" && finding.kind !== "stray";
        if (needed) bad++;
        const referrers = needed ? await database.referrers(finding.sha256) : [];
        await out(
          options.json
            ? JSON.stringify({ ...finding, ...(needed ? { referrers } : {}) })
            : describeFinding(finding, referrers),
        );
      },
    });
    await out(
      options.json ? JSON.stringify({ kind: "summary", ...counts }) : summary(counts, options),
    );
    return counts.missing + counts.damaged + counts.unreadable > 0 ? 3 : 0;
  } catch (error) {
    if (signal.aborted) err("check-archive: stopped");
    else {
      const what = error instanceof ArchiveError ? "the archive" : "the database";
      err(`check-archive: ${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (bad > 0) err(`${bad} files missing or damaged so far, listed above.`);
    if (reached !== undefined) err(`Not checked to the end. To go on: --after ${reached}`);
    return 2;
  } finally {
    await references?.close();
  }
}

if (import.meta.main) {
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => stop.abort());
  process.exitCode = await run(
    process.argv.slice(2),
    process.env,
    {
      out: (line) =>
        new Promise((resolve, reject) => {
          process.stdout.write(`${line}\n`, (error) => (error ? reject(error) : resolve()));
        }),
      err: (line) => process.stderr.write(`${line}\n`),
    },
    stop.signal,
  );
}
