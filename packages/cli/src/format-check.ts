import { open, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type ErpFormat,
  FormatError,
  firstDifference,
  type JsonObject,
  LayoutError,
  loadFormat,
  pathOf,
  readFiles,
  renderFiles,
  type SeenValue,
  SeenValues,
  whyNotReadable,
} from "@libredi/erp-formats";
import { parse } from "yaml";
import { type CliContext, EXIT } from "./context.ts";
import { plain, reason } from "./plain.ts";

export const CHECK_USAGE = `Usage: libredi format check <description> [<file>...] [options]

Checks the description of an ERP file (contracts/erp-formats), then reads files of the ERP with it,
without a flow, a mapping or a registry. Try a month of exports on a description before you write
the mapping.

For each file it says how many documents the file holds, or the first thing in it that does not
follow the description, with its place, and whether the documents written again give the same file:
nothing was lost, which does not say that each value is what you think. So it then shows what the
files hold at each column or field: the smallest and the largest number or date, or the first text.
Two amounts taken for each other, a day taken for a month or a column cut too early show there, and
so does a field without a value in any file, whose path may not be the one of the files.

Arguments:
  <description>         The description, in YAML or JSON.
  <file>                Files that the ERP wrote or reads; "-" is standard input. For a description
                        of several files, the files of one export, named as the description says:
                        one export at a time.

Options:
  --documents           Write the documents to standard output, as JSON, and the report to standard
                        error. They are what a mapping takes, and the start of its fixtures, once
                        the values of your customers and partners are replaced.
  --json                Write the report as one JSON document.
  -h, --help            Show this help.

Exit status:
  0  the description is valid, reads every file, and finds a document
  1  a file does not follow the description, or none of them gives a document
  2  the command line is wrong
  3  the description is not valid, or a file cannot be opened
  4  something else went wrong: the output cannot be written, or a bug
`;

class UsageError extends Error {}

interface Arguments {
  readonly description: string;
  readonly files: readonly string[];
  readonly documents: boolean;
  readonly json: boolean;
}

function parseArguments(argv: readonly string[]): Arguments | "help" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      documents: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  const [description, ...files] = positionals;
  if (description === undefined) throw new UsageError("format check needs a description");
  const { documents = false, json = false } = values;
  if (documents && json) throw new UsageError("--documents and --json cannot be used together");
  if (documents && files.length === 0) throw new UsageError("--documents needs a file to read");
  return { description, files, documents, json };
}

/** What a description gives on a file, or on the files of an export. */
type Result =
  | { readonly file: string; readonly reads: false; readonly problem: string }
  | {
      readonly file: string;
      readonly reads: true;
      readonly documents: number;
      /** Whether the documents written again give the same file, and where not. */
      readonly same: boolean;
      readonly differsAtLine?: number | undefined;
      /** Why the documents cannot be written again. */
      readonly notWritten?: string;
      /** Whether the last line of a file of lines has no end, as when a file was cut. */
      readonly noLineEnd?: boolean;
    };

/** One export: the bytes of its files by the names that the format gives them. */
interface Export {
  readonly label: string;
  /** Whether the format has several files, which an error must then tell apart. */
  readonly several: boolean;
  readonly files: Readonly<Record<string, string>>;
}

/** Which files go together: each on its own, or all of them for a format of several files. */
function exportsOf(format: ErpFormat, files: readonly string[]): Export[] {
  const names = "files" in format ? format.files.map(({ name }) => name) : undefined;
  const [only, ...others] = names ?? [];
  if (names === undefined || others.length === 0) {
    return files.map((file) => ({
      label: file,
      several: false,
      files: { [only ?? basename(file)]: file },
    }));
  }
  if (files.length === 0) return [];
  const given: Record<string, string> = {};
  for (const file of files) {
    const name = basename(file);
    if (!names.includes(name)) {
      throw new UsageError(
        `${file} is not a file of the description, which has ${names.join(", ")}`,
      );
    }
    if (Object.hasOwn(given, name)) throw new UsageError(`${name} is given twice`);
    given[name] = file;
  }
  const label = names.filter((name) => Object.hasOwn(given, name)).join(", ");
  return [{ label, several: true, files: given }];
}

/** The message of an error, without the name that the format gives to a file called otherwise. */
function problemOf(error: FormatError, several: boolean): string {
  if (several) return error.message;
  const { file: _file, ...where } = error.position;
  return new FormatError(error.reason, where).message;
}

/** Reads an export and writes it again. */
function tryExport(
  format: ErpFormat,
  { label, several }: Export,
  files: Readonly<Record<string, Uint8Array>>,
): { result: Result; documents: readonly JsonObject[] } {
  let documents: JsonObject[];
  try {
    documents = readFiles(format, files);
  } catch (error) {
    if (!(error instanceof FormatError)) throw error;
    return {
      result: { file: label, reads: false, problem: problemOf(error, several) },
      documents: [],
    };
  }
  const cut =
    "files" in format && Object.values(files).some((bytes) => endsInALine(bytes, format.encoding));
  const read = {
    file: label,
    reads: true,
    documents: documents.length,
    ...(cut ? { noLineEnd: true } : {}),
  } as const;
  let differsAtLine: number | undefined;
  try {
    const [name = label] = Object.keys(files);
    for (const written of renderFiles(format, documents, name)) {
      const bytes = files[written.name];
      differsAtLine ??= bytes && firstDifference(bytes, written.bytes);
    }
  } catch (error) {
    // What a tolerant reader takes may be what the writer refuses: the file is read all the same.
    if (!(error instanceof FormatError)) throw error;
    const notWritten = problemOf(error, several);
    return { result: { ...read, same: false, notWritten }, documents };
  }
  const same = differsAtLine === undefined;
  return { result: { ...read, same, ...(same ? {} : { differsAtLine }) }, documents };
}

/** Whether a file of lines stops before the end of its last one. */
function endsInALine(bytes: Uint8Array, encoding: string): boolean {
  if (bytes.length === 0) return false;
  // A character of UTF-16 has two bytes, and the last one of another may be the one of a line feed.
  if (encoding === "utf-16le") return bytes.at(-1) !== 0 || bytes.at(-2) !== 0x0a;
  return bytes.at(-1) !== 0x0a;
}

/** Throws when a file cannot be read: a folder opens, and only fails once it is read. */
async function openable(path: string): Promise<void> {
  const file = await open(path);
  try {
    if ((await file.stat()).isDirectory()) throw new Error("EISDIR: it is a folder");
  } finally {
    await file.close();
  }
}

const count = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

function lineOf(result: Result): string {
  if (!result.reads) return `${result.file}: ${result.problem}`;
  const parts: string[] = [];
  if (result.documents === 0) parts.push("no document, and a flow refuses such a file");
  else {
    parts.push(count(result.documents, "document"));
    const where = result.differsAtLine === undefined ? "" : ` from line ${result.differsAtLine}`;
    if (result.notWritten !== undefined) {
      parts.push(`cannot be written again: ${result.notWritten}`);
    } else
      parts.push(
        result.same ? "written again, the same file" : `written again, another file${where}`,
      );
  }
  if (result.noLineEnd) parts.push("its last line has no end, as in a file that was cut");
  return `${result.file}: ${parts.join("; ")}`;
}

const KINDS = {
  string: "text",
  date: "date",
  decimal: "number",
  integer: "number",
  boolean: "value",
} as const;

/** What the files hold at one value, for a person to recognize. */
function seenLine(value: SeenValue): string {
  const { place, count: times, from = "", to = from, type } = value;
  const where = `  ${place} (${pathOf(value)}): `;
  const values = count(times, KINDS[type]);
  if (type === "string" || type === "boolean")
    return `${where}${values}, the first ${quoted(from)}`;
  const range = times === 1 ? from : from === to ? `all ${from}` : `from ${from} to ${to}`;
  const doubt = value.monthOrDay
    ? `; no day is over 12, so that ${value.datePattern} may take the month for the day`
    : "";
  return `${where}${values}, ${range}${doubt}`;
}

/** Characters of a text that the report shows. */
const SHOWN = 40;
const quoted = (text: string): string =>
  JSON.stringify(text.length > SHOWN ? `${text.slice(0, SHOWN)}...` : text);

/** `libredi format check` */
export async function formatCheck(argv: readonly string[], context: CliContext): Promise<number> {
  const usage = (error: unknown) => {
    context.stderr(`libredi: ${plain(reason(error))}\n\n${CHECK_USAGE}`);
    return EXIT.usage;
  };
  const fail = (status: number, message: string) => {
    context.stderr(`libredi: ${plain(message)}\n`);
    return status;
  };
  let args: Arguments | "help";
  try {
    args = parseArguments(argv);
  } catch (error) {
    return usage(error);
  }
  if (args === "help") {
    await context.stdout(CHECK_USAGE);
    return EXIT.ok;
  }
  const at = (path: string) => resolve(context.cwd ?? context.env["INIT_CWD"] ?? ".", path);

  let format: ErpFormat;
  try {
    format = loadFormat(parse(await readFile(at(args.description), "utf8")));
  } catch (error) {
    if (!(error instanceof LayoutError)) {
      return fail(EXIT.unreadable, `cannot read ${args.description}: ${reason(error)}`);
    }
    const problems = error.problems.map(
      ({ path, message }) => `  ${plain(path || "/")} ${plain(message)}\n`,
    );
    context.stderr(
      `libredi: ${plain(args.description)} is not a valid description:\n${problems.join("")}`,
    );
    return EXIT.unreadable;
  }
  const unreadable = args.files.length === 0 ? undefined : whyNotReadable(format);
  if (unreadable !== undefined) {
    return fail(EXIT.unreadable, `${args.description} reads no file: ${unreadable}`);
  }
  let exports: Export[];
  try {
    exports = exportsOf(format, args.files);
  } catch (error) {
    return usage(error);
  }

  // All of them first: one that is not there must not cut the documents of the others.
  for (const file of args.files) {
    try {
      if (file !== "-") await openable(at(file));
    } catch (error) {
      return fail(EXIT.unreadable, `cannot read ${file}: ${reason(error)}`);
    }
  }

  const results: Result[] = [];
  const seen = new SeenValues(format);
  let written = 0;
  for (const one of exports) {
    const bytes: Record<string, Uint8Array> = {};
    for (const [name, file] of Object.entries(one.files)) {
      try {
        const fromStdin = file === "-" && context.stdin !== undefined;
        bytes[name] = fromStdin ? await context.stdin() : await readFile(at(file));
      } catch (error) {
        return fail(EXIT.unreadable, `cannot read ${file}: ${reason(error)}`);
      }
    }
    const { result, documents } = tryExport(format, one, bytes);
    results.push(result);
    for (const document of documents) {
      seen.add(document);
      if (!args.documents) continue;
      // One at a time: no text holds them all.
      await context.stdout(`${written === 0 ? "[" : ","}\n${indented(document)}`);
      written++;
    }
  }
  if (args.documents) await context.stdout(written === 0 ? "[]\n" : "\n]\n");

  const read = results.filter((result) => result.reads).length;
  const found = results.some((result) => result.reads && result.documents > 0);
  // Without a document, everything is missing, which says nothing of the description.
  const values = found ? seen.values : [];
  const empty = values.filter((value) => value.count === 0);
  if (args.json) {
    const report = {
      valid: true,
      files: results,
      values: values.map(({ place, count: times, from, to, monthOrDay, ...value }) => ({
        place,
        field: pathOf({ ...value, place }),
        count: times,
        from,
        to,
        monthOrDay,
      })),
    };
    await context.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const filled = values.filter((value) => value.count > 0);
    const lines = [
      `${args.description}: a valid description of ${NAMES[format.format]}`,
      ...results.map(lineOf),
      ...(results.length > 1 ? [`${read} of ${count(results.length, "file")} read`] : []),
      ...(found || read === 0
        ? []
        : [
            "No file gives a document: the description may name another element or list than theirs.",
          ]),
      ...(filled.length === 0
        ? []
        : ["What the files hold, to compare with what you know of them:"]),
      ...filled.map(seenLine),
      ...(empty.length === 0 ? [] : ["No file that was read has a value for:"]),
      ...empty.map((value) => `  ${value.place} (${pathOf(value)})`),
    ];
    const text = `${lines.map(plain).join("\n")}\n`;
    if (args.documents) context.stderr(text);
    else await context.stdout(text);
  }
  if (results.length > 0 && !found) return EXIT.invalid;
  return read === results.length ? EXIT.ok : EXIT.invalid;
}

const NAMES: Readonly<Record<ErpFormat["format"], string>> = {
  csv: "CSV files",
  "fixed-width": "fixed-width files",
  xml: "XML files",
  json: "JSON files",
};

const indented = (document: JsonObject): string =>
  JSON.stringify(document, null, 2).replaceAll(/^/gm, "  ");
