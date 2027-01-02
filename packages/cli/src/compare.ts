import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Absorbed,
  COMPARE_RULES,
  CompareOptionError,
  type CompareOptions,
  type CompareRule,
  type CsvFormat,
  compareFiles,
  type Difference,
  type FileComparison,
  type FixedWidthFormat,
  FormatError,
  type RecordFile,
  readCsvRecords,
  readFixedWidthRecords,
} from "@libredi/erp-formats";
import { type CliContext, EXIT } from "./context.ts";
import { type ErpFormat, FlowError, loadFlow, loadFormatFile } from "./flow.ts";
import { plain, reason } from "./plain.ts";

const COMPARE_USAGE = `Usage: libredi compare <ours> <theirs> (--flow <flow> | --format <format>) [options]

Compares the files of an ERP format that two tools wrote for the same messages, such as Libredi
and the EDI provider it replaces: record by record and column by column. What does not change a
value is not a difference: the byte order mark, the line endings, the padding of fixed-width
columns, the decimal mark, the zeros that do not count in a number and, with --sort, the order
of records whose order carries no meaning. The other decimal mark than the format's is read as
one only where it cannot be a thousands separator: 1.500 against 1,500 is a difference. Reads
CSV and fixed-width formats. The report says how often each rule below took two values as equal,
and its JSON has the first 20 pairs for each column.

Arguments:
  <ours> <theirs>         Two files, or two folders of files. Folders are paired file by file,
                          by name or, with --pair-by, by a reference the files hold. A link to a
                          file is compared as the file; subfolders, hidden entries and links to
                          anything else are not compared, and are listed.

Options:
  --flow <path>           The flow whose ERP format the files follow.
  --format <path>         Or the ERP format file itself (contracts/erp-formats).
  --file <name>           The file of the format the files are, when the format has several.
                          Default: the one whose name ends the name of the file.
  --sort <record>=<column>[,<column>...]
                          Sort the records of that type that follow each other by these columns
                          before comparing them, on both sides. Repeat for several record types.
  --ignore <column>       Leave a column out of the comparison: COLUMN in every record type, or
                          record.COLUMN in one. Repeat for several.
  --no-rule <name>        Turn off a rule: numbers (the decimal mark, the zeros that do not count
                          and the spaces around a number) or writing (the byte order mark and the
                          line endings). Repeat for both.
  --pair-by <how>         Folders: "name" (default), or <record>.<column>, the value of that
                          column in the first record of that type of each file.
  --allow-empty           Folders: two folders without a file to compare are a success (a day
                          without traffic), not a failure.
  --json                  Write the report as JSON.
  --limit <n>             In the text, the most differences shown for each file (default 50; 0
                          for all). The JSON has them all.
  -h, --help              Show this help.

Exit status:
  0  the files are the same once normalized
  1  they differ: a value, a record or a file that one side only has, or a file that does not
      follow the format; or, for two folders, nothing was compared, as neither holds a file
      (without --allow-empty)
  2  the command line is wrong
  3  a file, a folder, the flow or the format cannot be read, or is not valid
  4  something else went wrong
`;

class UsageError extends Error {}

interface Arguments {
  readonly ours: string;
  readonly theirs: string;
  readonly flow: string | undefined;
  readonly format: string | undefined;
  readonly file: string | undefined;
  readonly options: CompareOptions;
  readonly pairBy: { readonly record: string; readonly column: string } | undefined;
  readonly json: boolean;
  readonly limit: number;
  readonly allowEmpty: boolean;
}

function parseArguments(argv: readonly string[]): Arguments | "help" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      flow: { type: "string" },
      format: { type: "string" },
      file: { type: "string" },
      sort: { type: "string", multiple: true },
      ignore: { type: "string", multiple: true },
      "no-rule": { type: "string", multiple: true },
      "pair-by": { type: "string" },
      json: { type: "boolean" },
      limit: { type: "string" },
      "allow-empty": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (positionals.length !== 2) {
    throw new UsageError("compare needs two files or two folders: ours, then theirs");
  }
  if ((values.flow === undefined) === (values.format === undefined)) {
    throw new UsageError("compare needs the flow (--flow) or the ERP format (--format), not both");
  }
  if (values.flow === "" || values.format === "") {
    throw new UsageError("--flow and --format expect a path");
  }
  const sortKeys: Record<string, string[]> = {};
  for (const entry of values.sort ?? []) {
    const match = /^([^=]+)=(.+)$/.exec(entry);
    if (!match)
      throw new UsageError(`--sort expects <record>=<column>[,<column>...], not ${entry}`);
    const record = match[1] as string;
    if (Object.hasOwn(sortKeys, record)) throw new UsageError(`--sort gives ${record} twice`);
    sortKeys[record] = (match[2] as string).split(",");
  }
  const off = (values["no-rule"] ?? []).map((name): CompareRule => {
    if (!Object.hasOwn(COMPARE_RULES, name)) {
      const names = Object.keys(COMPARE_RULES).join(", ");
      throw new UsageError(`--no-rule: no rule is named ${name}: ${names}`);
    }
    return name as CompareRule;
  });
  let pairBy: Arguments["pairBy"];
  const how = values["pair-by"];
  if (how !== undefined && how !== "name") {
    const dot = how.indexOf(".");
    if (dot <= 0 || dot === how.length - 1) {
      throw new UsageError(`--pair-by expects name or <record>.<column>, not ${how}`);
    }
    pairBy = { record: how.slice(0, dot), column: how.slice(dot + 1) };
  }
  let limit = 50;
  if (values.limit !== undefined) {
    if (!/^[0-9]+$/.test(values.limit)) throw new UsageError("--limit expects a number");
    limit = Number(values.limit);
  }
  return {
    ours: positionals[0] as string,
    theirs: positionals[1] as string,
    flow: values.flow,
    format: values.format,
    file: values.file,
    options: { sortKeys, ignore: values.ignore ?? [], off },
    pairBy,
    json: values.json ?? false,
    limit,
    allowEmpty: values["allow-empty"] ?? false,
  };
}

type RecordFormat = CsvFormat | FixedWidthFormat;

/** One pair of files, or a file that one side only has, and what comparing them found. */
interface Entry {
  readonly file?: string | undefined;
  readonly reference?: string | undefined;
  readonly ours?: string | undefined;
  readonly theirs?: string | undefined;
  readonly comparison?: FileComparison;
  /** The file has no reference, or the same as another one, or no file of the format fits it. */
  readonly problem?: string;
}

type Result = "identical" | "different" | "onlyOurs" | "onlyTheirs" | "unreadable";

const resultOf = (entry: Entry): Result =>
  entry.problem !== undefined
    ? "unreadable"
    : entry.ours === undefined
      ? "onlyTheirs"
      : entry.theirs === undefined
        ? "onlyOurs"
        : ((entry.comparison as FileComparison).result as Result);

/** The file of the format that a file is: --file, the only one, or the one its name ends with. */
function formatFileFor(
  format: RecordFormat,
  path: string,
  chosen: string | undefined,
): string | undefined {
  const files = format.files as RecordFile[];
  if (chosen !== undefined) return chosen;
  if (files.length === 1) return files[0]?.name;
  const name = basename(path);
  return files
    .map((file) => file.name)
    .filter((candidate) => name === candidate || name.endsWith(candidate))
    .sort((a, b) => b.length - a.length)[0];
}

/** The value of `column` in the first record of type `record` of a file. */
function referenceOf(
  format: RecordFormat,
  file: string,
  bytes: Uint8Array,
  pairBy: { record: string; column: string },
): string | undefined {
  const layout = (format.files as RecordFile[]).find((candidate) => candidate.name === file);
  if (!layout) return undefined;
  const records =
    format.format === "csv"
      ? readCsvRecords(format, layout as CsvFormat["files"][number], bytes)
      : readFixedWidthRecords(format, layout as FixedWidthFormat["files"][number], bytes);
  for (const read of records) {
    if (read.record.name !== pairBy.record) continue;
    const index = read.record.columns.findIndex((column) => column.name === pairBy.column);
    return index < 0 ? undefined : read.cells[index];
  }
  return undefined;
}

/** A folder, or the bytes of a file: read through one handle, so that both come from the same file. */
type Input = "folder" | Uint8Array;

async function readInput(path: string): Promise<Input> {
  const handle = await open(path, "r");
  try {
    if ((await handle.stat()).isDirectory()) return "folder";
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** An entry of a folder that is not compared, and why. */
interface Skipped {
  readonly side: "ours" | "theirs";
  readonly path: string;
  readonly reason: string;
}

/**
 * The files of a folder to compare, a link to a file counting as the file, and the other entries
 * with the reason each is not compared: nothing is left out without a word (#535).
 */
async function filesOf(
  folder: string,
): Promise<{ files: string[]; skipped: { name: string; reason: string }[] }> {
  const files: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const name = entry.name;
    if (name.startsWith(".")) {
      skipped.push({ name, reason: "hidden" });
    } else if (entry.isFile()) {
      files.push(name);
    } else if (entry.isSymbolicLink()) {
      let target: Awaited<ReturnType<typeof stat>> | undefined;
      try {
        target = await stat(join(folder, name));
      } catch {
        target = undefined;
      }
      if (target?.isFile()) files.push(name);
      else {
        skipped.push({
          name,
          reason:
            target === undefined
              ? "a link to nothing"
              : target.isDirectory()
                ? "a link to a folder"
                : "a link to what is not a file",
        });
      }
    } else {
      skipped.push({
        name,
        reason: entry.isDirectory() ? "a subfolder, whose files are not compared" : "not a file",
      });
    }
  }
  const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    files: files.sort(byName),
    skipped: skipped.sort((a, b) => byName(a.name, b.name)),
  };
}

function checkPairBy(format: RecordFormat, pairBy: { record: string; column: string }): void {
  const fits = (format.files as RecordFile[]).some((file) =>
    file.records.some(
      (record) =>
        record.name === pairBy.record &&
        record.columns.some((column) => column.name === pairBy.column),
    ),
  );
  if (!fits) {
    throw new CompareOptionError(
      `the format has no record type ${pairBy.record} with a column ${pairBy.column}`,
    );
  }
}

/** `libredi compare`. The arguments are those after the command. Returns the exit status. */
export async function compare(argv: readonly string[], context: CliContext): Promise<number> {
  const { stdout, stderr } = context;
  const fail = (status: number, message: string): number => {
    stderr(`libredi: ${plain(message)}\n`);
    return status;
  };
  const usage = (message: string): number => {
    stderr(`libredi: ${plain(message)}\n\n${COMPARE_USAGE}`);
    return EXIT.usage;
  };
  let args: Arguments | "help";
  try {
    args = parseArguments(argv);
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      return usage((error as Error).message);
    }
    throw error;
  }
  if (args === "help") {
    await stdout(COMPARE_USAGE);
    return EXIT.ok;
  }

  const cwd = context.cwd ?? process.cwd();
  let format: ErpFormat;
  try {
    format =
      args.flow !== undefined
        ? (await loadFlow(resolve(cwd, args.flow))).format
        : await loadFormatFile(resolve(cwd, args.format as string));
  } catch (error) {
    if (error instanceof FlowError) {
      return fail(EXIT.unreadable, `${basename(args.flow ?? args.format ?? "")}: ${error.message}`);
    }
    throw error;
  }
  if (format.format !== "csv" && format.format !== "fixed-width") {
    return fail(
      EXIT.unreadable,
      `compare reads CSV and fixed-width formats, and this format is ${format.format}`,
    );
  }
  const recordFormat = format;
  if (
    args.file !== undefined &&
    !(recordFormat.files as RecordFile[]).some((file) => file.name === args.file)
  ) {
    return usage(`the format has no file ${args.file}`);
  }

  const ours = resolve(cwd, args.ours);
  const theirs = resolve(cwd, args.theirs);
  let inputs: [Input, Input];
  try {
    inputs = await Promise.all([readInput(ours), readInput(theirs)]);
  } catch (error) {
    return fail(EXIT.unreadable, `cannot read ${reason(error)}`);
  }
  const [ourInput, theirInput] = inputs;
  if ((ourInput === "folder") !== (theirInput === "folder")) {
    return usage("compare needs two files or two folders, not one of each");
  }
  const folders = ourInput === "folder";

  const entries: Entry[] = [];
  const skipped: Skipped[] = [];
  try {
    if (args.pairBy) checkPairBy(recordFormat, args.pairBy);
    const compareOne = (file: string, a: Uint8Array, b: Uint8Array) =>
      compareFiles(recordFormat, file, a, b, args.options);
    if (!folders) {
      const file = formatFileFor(recordFormat, ours, args.file);
      if (file === undefined) {
        return usage(
          `the format has several files (${(recordFormat.files as RecordFile[]).map((f) => f.name).join(", ")}): say which with --file`,
        );
      }
      entries.push({
        file,
        ours: args.ours,
        theirs: args.theirs,
        comparison: compareOne(file, ourInput as Uint8Array, theirInput as Uint8Array),
      });
    } else {
      entries.push(
        ...(await compareFolders(recordFormat, args, ours, theirs, compareOne, skipped)),
      );
    }
  } catch (error) {
    if (error instanceof CompareOptionError) return usage(error.message);
    if ((error as NodeJS.ErrnoException).code !== undefined) {
      return fail(EXIT.unreadable, `cannot read ${reason(error)}`);
    }
    throw error;
  }

  // Two folders without a file are not two identical folders: a day when nothing was gathered
  // would otherwise count as a clean day (#535).
  const empty = folders && entries.length === 0;
  const different = entries.some((entry) => resultOf(entry) !== "identical");
  if (args.json) {
    const report = jsonReport(entries, skipped, empty, args.options);
    await stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const line of textReport(entries, skipped, args, folders)) await stdout(line);
    if (empty) {
      await stdout(
        args.allowEmpty
          ? "Nothing was compared: neither folder holds a file (--allow-empty).\n"
          : "Nothing was compared: neither folder holds a file. For a day without files, --allow-empty.\n",
      );
    }
  }
  if (empty) return args.allowEmpty ? EXIT.ok : EXIT.invalid;
  return different ? EXIT.invalid : EXIT.ok;
}

async function compareFolders(
  format: RecordFormat,
  args: Arguments,
  ours: string,
  theirs: string,
  compareOne: (file: string, a: Uint8Array, b: Uint8Array) => FileComparison,
  skipped: Skipped[],
): Promise<Entry[]> {
  const entries: Entry[] = [];
  /** By pairing key, the file of each side; and the files that cannot be paired. */
  const sides = { ours: new Map<string, string>(), theirs: new Map<string, string>() };
  const bytes = new Map<string, Uint8Array>();
  const formatFiles = new Map<string, string>();
  for (const [side, folder, shown] of [
    ["ours", ours, args.ours],
    ["theirs", theirs, args.theirs],
  ] as const) {
    const listed = await filesOf(folder);
    for (const entry of listed.skipped) {
      skipped.push({ side, path: join(shown, entry.name), reason: entry.reason });
    }
    for (const name of listed.files) {
      const path = join(folder, name);
      const display = join(shown, name);
      const file = formatFileFor(format, name, args.file);
      if (file === undefined) {
        entries.push({ [side]: display, problem: "is no file of the format: give --file" });
        continue;
      }
      let key = name;
      if (args.pairBy) {
        const content = await readFile(path);
        bytes.set(display, content);
        let reference: string | undefined;
        try {
          reference = referenceOf(format, file, content, args.pairBy);
        } catch (error) {
          if (!(error instanceof FormatError)) throw error;
          entries.push({
            file,
            [side]: display,
            problem: `does not follow the format: ${error.message}`,
          });
          continue;
        }
        if (reference === undefined || reference === "") {
          entries.push({
            file,
            [side]: display,
            problem: `has no ${args.pairBy.record} record with a ${args.pairBy.column}`,
          });
          continue;
        }
        key = reference;
      }
      const earlier = sides[side].get(key);
      if (earlier !== undefined) {
        entries.push({
          file,
          [side]: display,
          problem: `has the same reference ${key} as ${earlier}`,
        });
        continue;
      }
      sides[side].set(key, display);
      formatFiles.set(display, file);
    }
  }
  const read = async (display: string, folder: string, shown: string) =>
    bytes.get(display) ?? (await readFile(join(folder, display.slice(shown.length + 1))));
  const keys = [...new Set([...sides.ours.keys(), ...sides.theirs.keys()])].sort();
  for (const key of keys) {
    const a = sides.ours.get(key);
    const b = sides.theirs.get(key);
    const reference = args.pairBy ? key : undefined;
    const file = formatFiles.get((a ?? b) as string) as string;
    if (a === undefined || b === undefined) {
      entries.push({ file, reference, ours: a, theirs: b });
      continue;
    }
    if (formatFiles.get(b) !== file) {
      entries.push({
        file,
        reference,
        ours: a,
        theirs: b,
        problem: "the two files are different files of the format",
      });
      continue;
    }
    const comparison = compareOne(
      file,
      await read(a, ours, args.ours),
      await read(b, theirs, args.theirs),
    );
    entries.push({ file, reference, ours: a, theirs: b, comparison });
  }
  return entries;
}

/** A file of the report, or a pair of them; the last four are there when both were compared. */
interface ReportedFile {
  readonly result: Result;
  readonly file?: string;
  readonly reference?: string;
  readonly ours: string | null;
  readonly theirs: string | null;
  readonly problem?: string;
  readonly unreadable?: Pick<
    Extract<FileComparison, { result: "unreadable" }>,
    "side" | "message" | "position"
  >;
  readonly records?: { readonly ours: number; readonly theirs: number };
  readonly aligned?: boolean;
  readonly differences?: readonly Difference[];
  readonly absorbed?: readonly Absorbed[];
}

/** The rules, whether each was on, and how often it took two things as equal. */
function rulesOf(entries: readonly Entry[], options: CompareOptions) {
  const applied = new Map<string, number>();
  for (const { comparison } of entries) {
    if (comparison === undefined || comparison.result === "unreadable") continue;
    for (const { rule, what, count } of comparison.absorbed) {
      const key = rule === "ignore" ? `ignore ${what}` : rule;
      applied.set(key, (applied.get(key) ?? 0) + count);
    }
  }
  return {
    rules: (Object.keys(COMPARE_RULES) as CompareRule[]).map((rule) => ({
      rule,
      on: !(options.off ?? []).includes(rule),
      applied: applied.get(rule) ?? 0,
      text: COMPARE_RULES[rule],
    })),
    ignore: [...applied]
      .filter(([key]) => key.startsWith("ignore "))
      .map(([key, count]) => ({ place: key.slice("ignore ".length), applied: count })),
  };
}

function jsonReport(
  entries: readonly Entry[],
  skipped: readonly Skipped[],
  empty: boolean,
  options: CompareOptions,
) {
  const summary = { identical: 0, different: 0, onlyOurs: 0, onlyTheirs: 0, unreadable: 0 };
  const files = entries.map((entry): ReportedFile => {
    const result = resultOf(entry);
    summary[result]++;
    const comparison = entry.comparison;
    return {
      result,
      ...(entry.file === undefined ? {} : { file: entry.file }),
      ...(entry.reference === undefined ? {} : { reference: entry.reference }),
      ours: entry.ours ?? null,
      theirs: entry.theirs ?? null,
      ...(entry.problem === undefined ? {} : { problem: entry.problem }),
      ...(comparison === undefined
        ? {}
        : comparison.result === "unreadable"
          ? {
              unreadable: {
                side: comparison.side,
                message: comparison.message,
                position: comparison.position,
              },
            }
          : {
              records: comparison.records,
              aligned: comparison.aligned,
              differences: comparison.differences,
              absorbed: comparison.absorbed,
            }),
    };
  });
  const result = empty
    ? "empty"
    : files.every((file) => file.result === "identical")
      ? "identical"
      : "different";
  const counts = { ...summary, skipped: skipped.length };
  return { result, summary: counts, ...rulesOf(entries, options), files, skipped };
}

/** The report of `libredi compare --json`. */
export type ErpReport = ReturnType<typeof jsonReport>;

const quote = (value: string) => JSON.stringify(plain(value));

function differenceLine(difference: Difference): string {
  if (difference.kind === "writing") {
    return `  ${difference.what}: ours ${difference.ours}, theirs ${difference.theirs}\n`;
  }
  if (difference.kind === "field") {
    const lines =
      difference.ours.line === difference.theirs.line
        ? `line ${difference.ours.line}`
        : `line ${difference.ours.line} of ours, ${difference.theirs.line} of theirs`;
    const why = difference.reason === undefined ? "" : ` (${plain(difference.reason)})`;
    return `  ${lines}, ${difference.record}, column ${difference.columnNumber} ${plain(difference.column)}: ours ${quote(difference.ours.value)}, theirs ${quote(difference.theirs.value)}${why}\n`;
  }
  const side = difference.kind === "onlyOurs" ? "ours" : "theirs";
  return `  line ${difference.line} of ${side}, ${difference.record}: only in ${side}: ${difference.values.map(plain).join(" | ")}\n`;
}

function* textReport(
  entries: readonly Entry[],
  skipped: readonly Skipped[],
  { limit, options }: Pick<Arguments, "limit" | "options">,
  folders: boolean,
): Generator<string> {
  const counts = { identical: 0, different: 0, onlyOurs: 0, onlyTheirs: 0, unreadable: 0 };
  for (const entry of entries) {
    const result = resultOf(entry);
    counts[result]++;
    const name = plain(
      [entry.ours, entry.theirs]
        .filter((path) => path !== undefined)
        .map((path) => basename(path as string))
        .filter((value, index, all) => all.indexOf(value) === index)
        .join(" / "),
    );
    const label = entry.reference === undefined ? name : `${plain(entry.reference)} (${name})`;
    const comparison = entry.comparison;
    if (entry.problem !== undefined) {
      yield `${label}: ${plain(entry.problem)}\n`;
    } else if (result === "onlyOurs" || result === "onlyTheirs") {
      yield `${label}: only in ${result === "onlyOurs" ? "ours" : "theirs"}\n`;
    } else if (comparison?.result === "unreadable") {
      yield `${label}: ${comparison.side} does not follow the format: ${plain(comparison.message)}\n`;
    } else if (comparison) {
      const records =
        comparison.records.ours === comparison.records.theirs
          ? `${comparison.records.ours} records`
          : `${comparison.records.ours} records in ours, ${comparison.records.theirs} in theirs`;
      if (comparison.result === "identical") {
        yield `${label}: identical (${records})\n`;
      } else {
        const count = comparison.differences.length;
        yield `${label}: ${count} difference${count === 1 ? "" : "s"} (${records})\n`;
        if (!comparison.aligned) {
          yield "  too different to align: compared line by line\n";
        }
        const shown = limit === 0 ? comparison.differences : comparison.differences.slice(0, limit);
        for (const difference of shown) yield differenceLine(difference);
        if (shown.length < count)
          yield `  and ${count - shown.length} more (--limit 0, or --json)\n`;
      }
    }
  }
  for (const entry of skipped) {
    yield `${plain(entry.path)}: not compared: ${entry.reason}\n`;
  }
  const { rules, ignore } = rulesOf(entries, options);
  const used = [
    ...rules.filter(({ applied }) => applied > 0).map(({ rule, applied }) => `${rule} ${applied}`),
    ...ignore.map(({ place, applied }) => `ignore ${plain(place)} ${applied}`),
  ];
  if (used.length > 0) yield `Taken as equal by the rules: ${used.join(", ")}.\n`;
  const off = rules.filter(({ on }) => !on);
  if (off.length > 0) yield `Turned off: ${off.map(({ rule }) => rule).join(", ")}.\n`;
  if (folders) {
    const notCompared = skipped.length === 0 ? "" : `, not compared: ${skipped.length}`;
    yield `Identical: ${counts.identical}, different: ${counts.different}, only in ours: ${counts.onlyOurs}, only in theirs: ${counts.onlyTheirs}, not readable: ${counts.unreadable}${notCompared}.\n`;
  }
}
