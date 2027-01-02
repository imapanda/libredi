#!/usr/bin/env node
/*
 * Checks the archive against the database, and the reverse: files the database refers to that are
 * missing or damaged, files of the archive that nothing refers to. It changes neither.
 *
 *   LIBREDI_DATABASE_URL=postgres://... LIBREDI_ARCHIVE_DIR=... node dist/check-archive.js [options]
 *
 * scripts/check-archive.sh runs it in the stack, from the image of the api, with the archive mounted
 * read-only, and its --help says what the options are. Exit codes: 0, every file the database refers
 * to is there; 3, some are missing or damaged, whether or not the check went to its end (not 1, which
 * Node.js and docker compose give for failures of their own; the script gives 1); 2, the check could
 * not be made to its end, and found nothing wrong before.
 */
import { writeFile } from "node:fs/promises";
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
import { ArchiveReferences, REFERRERS, type Referrer } from "./storage/archive-references.ts";

const MIB = 1024 * 1024;

export class UsageError extends Error {}

export interface Arguments {
  /** `k/n` of `--part`. */
  part: string;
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
  let of = "1/1";
  const part = text("part");
  if (part !== undefined) {
    const [, k, n] = /^(\d+)\/(\d+)$/.exec(part) ?? [];
    try {
      range = addressesOfPart(Number(k), Number(n));
      of = `${Number(k)}/${Number(n)}`;
    } catch {
      throw new UsageError("--part is k/n, such as 3/30, with n at most 65536");
    }
  }
  const after = text("after");
  if (after !== undefined) {
    if (!isAddress(after)) throw new UsageError("--after is an address: 64 hexadecimal characters");
    if (after >= (range.until ?? "f".repeat(64))) {
      throw new UsageError("--after is past the last address to check: is it of another --part?");
    }
    if (after > (range.after ?? "")) range = { ...range, after };
  }
  return {
    part: of,
    read: values["read"] === true,
    bytesPerSecond: rate === 0 ? undefined : rate * MIB,
    after: range.after,
    until: range.until,
    orphans: values["orphans"] === true,
    database: text("database"),
    json: values["json"] === true,
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const size = (bytes: number) =>
  bytes < MIB ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / MIB).toFixed(1)} MiB`;

/**
 * A finding as a line for a person: what, which file, then who refers to it, when that is known. A
 * name that is not of the archive is quoted: it may hold anything.
 */
export function describeFinding(finding: Finding, referrers?: readonly Referrer[]): string {
  const who = referrers
    ?.slice(0, REFERRERS)
    .map(({ message, environment, as }) => `${as} of ${environment} ${message}`);
  if (who && referrers && referrers.length > REFERRERS) who.push("and others");
  const needed =
    who === undefined
      ? ": the messages that need it could not be read"
      : `: ${who.join(", ") || "no message needs it"}`;
  switch (finding.kind) {
    case "missing":
      return `MISSING    ${finding.sha256} (${size(finding.size)})${needed}`;
    case "damaged":
      return `DAMAGED    ${finding.sha256} (${finding.detail})${needed}`;
    case "unreadable":
      return `UNREADABLE ${finding.sha256} (${finding.detail})${needed}`;
    case "unlisted":
      return `UNREADABLE ${finding.path}/ (${finding.detail}): a folder; the files that messages need there are told one by one`;
    case "orphan":
      return `orphan     ${finding.sha256} (${size(finding.size)}, stored ${finding.storedAt.toISOString()})`;
    case "stray":
      return `stray      ${JSON.stringify(finding.path)} is not a file of the archive`;
  }
}

/** The same for a program: the messages, and whether there are more of them. */
const said = (referrers: readonly Referrer[] | undefined) => ({
  referrers: referrers?.slice(0, REFERRERS),
  ...(referrers && referrers.length > REFERRERS ? { moreReferrers: true } : {}),
});

/** The end of a report: what was checked, what is wrong, and what to do about it. */
export function summary(
  counts: CheckCounts,
  { read, after, until, database }: Pick<Arguments, "read" | "after" | "until" | "database">,
): string {
  const range = [after && `after ${after}`, until && `up to ${until}`].filter(Boolean).join(", ");
  const where = [database && `Database ${database}.`, range && `Addresses ${range} only.`];
  const lines = [
    ...(database || range ? [where.filter(Boolean).join(" ")] : []),
    `${counts.references} files the database refers to, ${counts.objects} in the archive (${size(counts.bytes)})${read ? `, ${counts.read} read and intact` : ""}.`,
  ];
  const bad = counts.missing + counts.damaged + counts.unreadable;
  if (bad > 0) {
    lines.push(
      `NOT SOUND: ${counts.missing} missing, ${counts.damaged} damaged, ${counts.unreadable} unreadable. See "The check of the archive" in docs/operations.md.`,
    );
  } else if (read) {
    lines.push("Every file the database refers to is there and intact.");
  } else {
    lines.push(
      "Every file the database refers to is there, with its size. --read checks their bytes too.",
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

/** What a check found until now, and whether it went to its end. */
export interface Result {
  counts: Pick<CheckCounts, "missing" | "damaged" | "unreadable" | "orphans">;
  finished: boolean;
}

/**
 * The result for the textfile collector of node_exporter. The first line names it, for the script to
 * name the file, and the last one says that it is whole. A check that did not go to its end has a
 * name of its own: what the last whole one found, and when, stays told.
 */
export function prometheus(
  { counts, finished }: Result,
  { part, read }: Pick<Arguments, "part" | "read">,
  now: Date,
): string {
  const [k, n] = part.split("/");
  const name = [n === "1" ? "" : `${k}_of_${n}`, read ? "read" : "", finished ? "" : "unfinished"];
  const labels = `part="${part}",read="${read}"`;
  const { missing, damaged, unreadable, orphans: orphan } = counts;
  const [time, help] = finished
    ? ["timestamp_seconds", "When scripts/check-archive.sh last checked each part to its end."]
    : [
        "stopped_timestamp_seconds",
        "When a check of a part stopped before its end, until one goes to its end.",
      ];
  return [
    `# check ${name.filter(Boolean).join("_")}`,
    "# HELP libredi_archive_check_files Files of the archive that scripts/check-archive.sh found wrong, or that nothing refers to, in each part.",
    "# TYPE libredi_archive_check_files gauge",
    ...Object.entries({ missing, damaged, unreadable, orphan }).map(
      ([state, files]) =>
        `libredi_archive_check_files{${labels},finished="${finished}",state="${state}"} ${files}`,
    ),
    `# HELP libredi_archive_check_${time} ${help}`,
    `# TYPE libredi_archive_check_${time} gauge`,
    `libredi_archive_check_${time}{${labels}} ${Math.floor(now.getTime() / 1000)}`,
    "# end",
    "",
  ].join("\n");
}

/** The command that goes on from an address, with the options of the one that stopped. */
export function toGoOn(args: readonly string[], reached: string): string {
  const kept = args.filter(
    (arg, i) => !arg.startsWith("--after=") && arg !== "--after" && args[i - 1] !== "--after",
  );
  return ["scripts/check-archive.sh", ...kept, "--after", reached].join(" ");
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
  let options: Arguments;
  try {
    options = readArguments(args);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(`check-archive: ${error.message}. See scripts/check-archive.sh --help.`);
    return 2;
  }
  const url = env["LIBREDI_DATABASE_URL"];
  if (url === undefined || url === "") {
    err("check-archive: LIBREDI_DATABASE_URL is not set");
    return 2;
  }
  const metrics = env["CHECK_ARCHIVE_METRICS"];
  if (metrics && args.some((arg) => arg.startsWith("--after") || arg.startsWith("--database"))) {
    err(
      "check-archive: --metrics tells of whole parts of the archive in use: not with --after or --database.",
    );
    return 2;
  }
  const result: Result = {
    counts: { missing: 0, damaged: 0, unreadable: 0, orphans: 0 },
    finished: false,
  };
  /** Writes the result so far; false when it could not, which is said. */
  const tell = async (file: string) => {
    try {
      await writeFile(file, prometheus(result, options, new Date()));
      return true;
    } catch (error) {
      err(`check-archive: the result for Prometheus: ${messageOf(error)}`);
      return false;
    }
  };
  // Not finished until it is: a check that is killed says nothing more.
  if (metrics && !(await tell(metrics))) return 2;
  const archive = env["LIBREDI_ARCHIVE_DIR"] || "/var/lib/libredi/archive";
  const code = await check(args, options, { url, archive }, { out, err }, signal, result);
  if (metrics && !(await tell(metrics)) && code === 0) return 2;
  return code;
}

/** Checks the archive of a folder against the database, and notes in `result` what it finds. */
async function check(
  args: readonly string[],
  options: Arguments,
  at: { url: string; archive: string },
  { out, err }: Streams,
  signal: AbortSignal,
  result: Result,
): Promise<0 | 2 | 3> {
  let references: ArchiveReferences | undefined;
  let reached = options.after;
  let told = 0;
  let bad = 0;
  try {
    references = await ArchiveReferences.connect(at.url, options.database);
    const database = references;
    const archive = await FilesystemArchive.existing(at.archive);
    const counts = await checkArchive(archive, {
      references: database.list(options.after, options.until),
      standing: (sha256) => database.standing(sha256),
      after: options.after,
      until: options.until,
      read: options.read,
      bytesPerSecond: options.bytesPerSecond,
      signal,
      onProgress: (address, { objects }) => {
        reached = address;
        if (objects - told < 100_000) return;
        told = objects;
        err(`${objects} files checked, up to ${address}`);
      },
      onFinding: async (finding) => {
        if (finding.kind === "orphan" && !options.orphans) return;
        const needed =
          finding.kind === "missing" || finding.kind === "damaged" || finding.kind === "unreadable";
        if (needed || finding.kind === "unlisted") {
          bad++;
          result.counts[finding.kind === "unlisted" ? "unreadable" : finding.kind]++;
        }
        // A finding is told whatever happens to what is said of it.
        const referrers = needed
          ? await database.referrers(finding.sha256).catch(() => undefined)
          : [];
        await out(
          options.json
            ? JSON.stringify({ ...finding, ...(needed ? said(referrers) : {}) })
            : describeFinding(finding, referrers),
        );
      },
    });
    await out(
      options.json ? JSON.stringify({ kind: "summary", ...counts }) : summary(counts, options),
    );
    // Recent files too: a copy of the archive made by hand may have given all of them the date of
    // the copy. And for one part: no reference in it is not none at all.
    const unknown = counts.orphans + counts.recent;
    if (counts.references === 0 && unknown > 0 && !(await database.any())) {
      err(
        "check-archive: the database refers to no file at all: is it the one of this archive? (A new installation has none before its first message.)",
      );
      return bad > 0 ? 3 : 2;
    }
    result.counts = counts;
    result.finished = true;
    return bad > 0 ? 3 : 0;
  } catch (error) {
    if (signal.aborted) err("check-archive: stopped");
    else {
      const what = error instanceof ArchiveError ? "the archive" : "the database";
      err(`check-archive: ${what}: ${messageOf(error)}`);
    }
    err("Not checked to the end.");
    if (reached !== undefined) err(`To go on: ${toGoOn(args, reached)}`);
    if (bad === 0) return 2;
    err(`${bad} files missing or damaged so far, listed above.`);
    return 3;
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
