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
  Unfilled,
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
follow the description, with its place, and whether the documents written again give the same file.
Then it lists what has no value in any of them: a column that is always empty, or a field whose path
is not the one of the files.

Arguments:
  <description>         The description, in YAML or JSON.
  <file>                Files that the ERP wrote or reads; "-" is standard input. For a description
                        of several files, the files of one export, named as the description says:
                        one export at a time.

Options:
  --documents           Write the documents to standard output, as JSON, and the report to standard
                        error. They are what a mapping takes, and what its fixtures are made of.
  --json                Write the report as one JSON document.
  -h, --help            Show this help.

Exit status:
  0  the description is valid, and reads every file
  1  a file does not follow the description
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
  const read = { file: label, reads: true, documents: documents.length } as const;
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
    return { result: { ...read, same: false }, documents };
  }
  const same = differsAtLine === undefined;
  return { result: { ...read, same, ...(same ? {} : { differsAtLine }) }, documents };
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
  if (result.documents === 0) return `${result.file}: no document, and a flow refuses such a file`;
  const holds = `${result.file}: ${count(result.documents, "document")}`;
  if (result.same) return `${holds}; written again, the same file`;
  const where = result.differsAtLine === undefined ? "" : ` from line ${result.differsAtLine}`;
  return `${holds}; written again, another file${where}`;
}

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
  const unfilled = new Unfilled(format);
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
      unfilled.add(document);
      if (!args.documents) continue;
      // One at a time: no text holds them all.
      await context.stdout(`${written === 0 ? "[" : ","}\n${indented(document)}`);
      written++;
    }
  }
  if (args.documents) await context.stdout(written === 0 ? "[]\n" : "\n]\n");

  const read = results.filter((result) => result.reads).length;
  // Without a document, everything is missing, which says nothing of the description.
  const empty = results.some((result) => result.reads && result.documents > 0)
    ? unfilled.values.map((value) => ({ place: value.place, field: pathOf(value) }))
    : [];
  if (args.json) {
    await context.stdout(`${JSON.stringify({ valid: true, files: results, empty }, null, 2)}\n`);
  } else {
    const lines = [
      `${args.description}: a valid description of ${NAMES[format.format]}`,
      ...results.map(lineOf),
      ...(results.length > 1 ? [`${read} of ${count(results.length, "file")} read`] : []),
      ...(empty.length === 0 ? [] : ["No file that was read has a value for:"]),
      ...empty.map(({ place, field }) => `  ${place} (${field})`),
    ];
    const text = `${lines.map(plain).join("\n")}\n`;
    if (args.documents) context.stderr(text);
    else await context.stdout(text);
  }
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
