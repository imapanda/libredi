import { randomUUID } from "node:crypto";
import {
  constants,
  copyFile,
  link,
  lstat,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  acknowledgeInterchange,
  DocumentError,
  type Encoding,
  formatIssue,
  type InterchangeAcknowledgement,
  type InterchangeSummary,
  readDocument,
  readTransactionSets,
  type ValidationIssue,
  type ValidationReport,
  validate,
  type X12Schema,
} from "@libredi/x12";
import { loadSchema, X12SchemaError } from "@libredi/x12/schema";
import { parse } from "yaml";
import { type CliContext, EXIT } from "./context.ts";
import { plain, reason } from "./plain.ts";

const X12_USAGE = `Usage: libredi x12 <inspect|read|acknowledge> <file> [options]

Works on an ANSI X12 file. Libredi has no definition of a transaction set: the X12 standard may not
be redistributed. What a transaction set holds comes from a schema you write (contracts/x12-schema),
from the documents you have a right to use.

Commands:
  inspect       Show the interchanges, groups and transaction sets of the file, and what is wrong
                with it. Without a schema, only the file and its envelopes are checked.
  read          Write the transaction sets of the file as JSON: a list of the documents that a
                mapping of contracts/mapping gets as its input. Needs a schema. A file with an
                error is not read.
  acknowledge   Write the functional acknowledgement of the file, as the \`acknowledgement\` of the
                schema lays it out. Needs a schema. Nothing is sent.

Arguments:
  <file>                The X12 file, or - to read standard input.

Options:
  --schema <path>       A schema, in YAML or JSON, or a folder of them (*.x12-schema.yaml, .yml and
                        .json). Repeat for several. Two that describe the same transaction set in
                        the same version are refused.
  --encoding <name>     utf-8 (the default) or iso-8859-1. X12 files do not say theirs.
  --json                inspect: write one JSON document instead of text.
  --max-issues <n>      inspect: most issues to list; all are counted. Default 1000.
  --max-values <n>      read: most segments, elements and components of one transaction set.
                        Default 500000, which is about 5 MB of JSON.
  --control-number <n>  acknowledge: the number of the first answer, 1 to 999999999. Every
                        interchange and every group written takes the next one, and the command
                        says which was the last. Take them from the numbering you have with the
                        partner.
  --isa <a,b,c>         acknowledge: the codes of elements 1, 3 and 14 of ISA in the answers, as you
                        agreed them with the partner. They come from the standard, so Libredi
                        proposes none. Elements 2 and 4 are left blank.
  --output <path>       read, acknowledge: write to this file instead of standard output. It must not
                        exist.
  -h, --help            Show this help.

Exit status:
  0  inspect: the file has no error (warnings do not count). read, acknowledge: everything was written
  1  the file has errors or holds nothing to read; acknowledge: not all of it is accepted and answered
  2  the command line is wrong
  3  the file or a schema cannot be read, or is not valid
  4  something else went wrong: the output cannot be written, or a bug
`;

class UsageError extends Error {}
/** A file or a schema that cannot be used: the message says which and why. */
class InputError extends Error {}
/** The result could not be written whole. */
class OutputError extends Error {}

const COMMANDS = ["inspect", "read", "acknowledge"] as const;
type Command = (typeof COMMANDS)[number];

interface Arguments {
  readonly command: Command;
  readonly file: string;
  readonly schemas: readonly string[];
  readonly encoding: Encoding;
  readonly json: boolean;
  readonly maxIssues: number | undefined;
  readonly maxValues: number | undefined;
  readonly controlNumber: number | undefined;
  readonly isa: readonly [string, string, string] | undefined;
  readonly output: string | undefined;
}

/** Which options each command takes: one that it would pass over in silence is refused. */
const OPTIONS: Readonly<Record<Command, ReadonlySet<string>>> = {
  inspect: new Set(["schema", "encoding", "json", "max-issues"]),
  read: new Set(["schema", "encoding", "output", "max-values"]),
  acknowledge: new Set(["schema", "encoding", "output", "control-number", "isa"]),
};

const MAX_CONTROL_NUMBER = 999_999_999;
/** Elements 1, 3 and 14 of ISA: two characters, two and one, none of them a space. */
const ISA_CODES = /^([!-+\--~]{1,2}),([!-+\--~]{1,2}),([!-+\--~])$/;

function wholeNumber(option: string, text: string | undefined): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const value = /^[0-9]{1,15}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    throw new UsageError(`--${option} expects a whole number, not "${text}"`);
  }
  return value;
}

function parseArguments(argv: readonly string[]): Arguments | "help" {
  const { values, positionals, tokens } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      schema: { type: "string", multiple: true },
      encoding: { type: "string" },
      json: { type: "boolean" },
      "max-issues": { type: "string" },
      "max-values": { type: "string" },
      "control-number": { type: "string" },
      isa: { type: "string" },
      output: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    return "help";
  }
  const [name, file, ...extra] = positionals;
  const command = COMMANDS.find((one) => one === name);
  if (command === undefined) {
    throw new UsageError(
      name === undefined
        ? "x12 needs a command: inspect, read or acknowledge"
        : `unknown command "x12 ${name}": there are inspect, read and acknowledge`,
    );
  }
  if (file === undefined) {
    throw new UsageError(`x12 ${command} needs the file (or - for standard input)`);
  }
  if (extra.length > 0) {
    throw new UsageError(`x12 ${command} takes one file, not ${extra.length + 1}`);
  }
  for (const option of Object.keys(values)) {
    if (!OPTIONS[command].has(option)) {
      throw new UsageError(`x12 ${command} has no option --${option}`);
    }
  }
  const given = new Set<string>();
  for (const token of tokens) {
    if (token.kind === "option" && token.name !== "schema") {
      if (given.has(token.name)) {
        throw new UsageError(`--${token.name} is given twice`);
      }
      given.add(token.name);
    }
  }
  const schemas = values.schema ?? [];
  if (schemas.includes("") || values.output === "") {
    throw new UsageError("--schema and --output expect a path");
  }
  if (schemas.length === 0 && command !== "inspect") {
    throw new UsageError(
      `x12 ${command} needs --schema: Libredi has no definition of a transaction set`,
    );
  }
  const encoding = values.encoding ?? "utf-8";
  if (encoding !== "utf-8" && encoding !== "iso-8859-1") {
    throw new UsageError(`--encoding expects utf-8 or iso-8859-1, not "${encoding}"`);
  }
  const controlNumber = wholeNumber("control-number", values["control-number"]);
  const isa = ISA_CODES.exec(values.isa ?? "")?.slice(1) as [string, string, string] | undefined;
  if (command === "acknowledge") {
    if (controlNumber === undefined || controlNumber < 1 || controlNumber > MAX_CONTROL_NUMBER) {
      throw new UsageError(
        `x12 acknowledge needs --control-number, from 1 to ${MAX_CONTROL_NUMBER}${controlNumber === undefined ? "" : `, not ${controlNumber}`}: the next one of your numbering with the partner`,
      );
    }
    if (isa === undefined) {
      throw new UsageError(
        "x12 acknowledge needs --isa with the codes of elements 1, 3 and 14 of ISA that you agreed with the partner: two characters, two and one, such as aa,bb,c",
      );
    }
  }
  return {
    command,
    file,
    schemas,
    encoding,
    json: values.json === true,
    maxIssues: wholeNumber("max-issues", values["max-issues"]),
    maxValues: wholeNumber("max-values", values["max-values"]),
    controlNumber,
    isa,
    output: values.output,
  };
}

// --- Files ------------------------------------------------------------------------------------

async function readInput(file: string, context: CliContext, cwd: string): Promise<Uint8Array> {
  try {
    if (file === "-") {
      if (context.stdin === undefined) {
        throw new Error("standard input is not available");
      }
      return await context.stdin();
    }
    const buffer = await readFile(resolve(cwd, file));
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } catch (error) {
    throw new InputError(`cannot read ${file === "-" ? "standard input" : file}: ${reason(error)}`);
  }
}

const SCHEMA_NAME = /\.x12-schema\.(?:ya?ml|json)$/;

/** The schema files a path stands for: the file itself, or those of a folder, by name. */
async function schemaFiles(path: string, cwd: string): Promise<string[]> {
  const file = resolve(cwd, path);
  try {
    if (!(await stat(file)).isDirectory()) {
      return [path];
    }
    const names = (await readdir(file)).filter((name) => SCHEMA_NAME.test(name)).sort();
    if (names.length > 0) {
      return names.map((name) => join(path, name));
    }
  } catch (error) {
    throw new InputError(`cannot read schema ${path}: ${reason(error)}`);
  }
  throw new InputError(`no schema (*.x12-schema.yaml, .yml or .json) in the folder ${path}`);
}

const TEXT = new TextDecoder("utf-8", { fatal: true });

async function loadSchemaFile(path: string, cwd: string): Promise<X12Schema> {
  let document: unknown;
  try {
    document = parse(TEXT.decode(await readFile(resolve(cwd, path))));
  } catch (error) {
    throw new InputError(`cannot read schema ${path}: ${reason(error)}`);
  }
  try {
    return loadSchema(document);
  } catch (error) {
    if (error instanceof X12SchemaError) {
      const listed = error.problems.map(({ path: at, message }) => `\n  ${at || "/"}: ${message}`);
      throw new InputError(`${path} is not a schema that can be used:${listed.join("")}`);
    }
    throw error;
  }
}

/**
 * The schemas that `--schema` names. Two that describe the same transaction set in the same version are
 * refused: the engine would use the first, and nobody would know that the second is never looked at.
 */
async function loadSchemas(paths: readonly string[], cwd: string): Promise<X12Schema[]> {
  const loaded = new Map<string, X12Schema>();
  const described = new Map<string, string>();
  for (const given of paths) {
    for (const path of await schemaFiles(given, cwd)) {
      const file = resolve(cwd, path);
      if (loaded.has(file)) {
        continue;
      }
      const schema = await loadSchemaFile(path, cwd);
      for (const version of schema.versions) {
        for (const type of schema.transactionSets.keys()) {
          const first = described.get(`${version} ${type}`);
          if (first !== undefined) {
            throw new InputError(
              `${first} and ${path} both describe the transaction set ${type} in the version ${version}: keep one`,
            );
          }
          described.set(`${version} ${type}`, path);
        }
      }
      loaded.set(file, schema);
    }
  }
  return [...loaded.values()];
}

// --- inspect ----------------------------------------------------------------------------------

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
const faults = (errors: number): string => (errors === 0 ? "" : `  [${count(errors, "error")}]`);

/** What the parts of an interchange have wrong in all. */
const errorsIn = (interchange: InterchangeSummary): number =>
  interchange.errorCount +
  interchange.groups.reduce(
    (sum, group) =>
      sum +
      group.errorCount +
      group.transactionSets.reduce((inside, set) => inside + set.errorCount, 0),
    0,
  );

const issueText = (issue: ValidationIssue): string =>
  formatIssue({ ...issue, message: plain(issue.message), hint: plain(issue.hint) })
    .split("\n")
    .map((line) => `  ${line}\n`)
    .join("");

function* inspection(
  name: string,
  size: number,
  report: ValidationReport,
  withSchemas: boolean,
): Generator<string> {
  const { interchangeCount, groupCount, transactionSetCount, checkedCount } = report;
  yield `${plain(name)}: ${count(size, "byte")}, ${count(interchangeCount, "interchange")}, ${count(groupCount, "group")}, ${count(transactionSetCount, "transaction set")}\n`;
  for (const interchange of report.interchanges) {
    const { header, index } = interchange;
    yield `\nInterchange ${index + 1}: ${plain(header.controlNumber)}, ${plain(`${header.senderQualifier}:${header.sender}`)} -> ${plain(`${header.receiverQualifier}:${header.receiver}`)}${faults(errorsIn(interchange))}\n`;
    for (const [g, group] of interchange.groups.entries()) {
      const what = group.opened
        ? `${plain(group.type || "?")}, version ${plain(group.version || "?")}, number ${plain(group.controlNumber || "?")}`
        : "no GS segment";
      yield `  Group ${g + 1}: ${what}${faults(group.errorCount)}\n`;
      for (const [s, set] of group.transactionSets.entries()) {
        const unchecked =
          withSchemas && !set.checked ? "  [not checked: no schema describes it]" : "";
        yield `    Transaction set ${s + 1}: ${plain(set.type || "?")}, number ${plain(set.controlNumber || "?")}${faults(set.errorCount)}${unchecked}\n`;
      }
    }
  }
  if (!report.summaryComplete) {
    yield "\nThe file has more parts than are listed here: all of them were checked.\n";
  }
  yield "\n";
  for (const issue of report.issues) {
    yield issueText(issue);
  }
  if (report.issueCount > report.issues.length) {
    yield `  ... and ${report.issueCount - report.issues.length} more\n`;
  }
  if (!report.complete) {
    yield "The check stopped at the last error above: what comes after it was not read.\n";
  }
  const checked = withSchemas
    ? `${checkedCount} of ${count(transactionSetCount, "transaction set")} checked against a schema`
    : "no schema was given, so only the file and its envelopes were checked";
  yield `${report.valid ? "No error" : count(report.errorCount, "error")}, ${count(report.warningCount, "warning")}; ${checked}.\n`;
}

function* asJson(name: string, size: number, report: ValidationReport): Generator<string> {
  const { issues, interchanges, ...facts } = report;
  const head = {
    schemaVersion: 1,
    file: name,
    bytes: size,
    valid: report.valid,
    complete: report.complete,
    counts: {
      interchanges: facts.interchangeCount,
      groups: facts.groupCount,
      transactionSets: facts.transactionSetCount,
      checked: facts.checkedCount,
      issues: facts.issueCount,
      errors: facts.errorCount,
      warnings: facts.warningCount,
    },
    summaryComplete: facts.summaryComplete,
    issues,
  };
  yield `${JSON.stringify(head).slice(0, -1)},"interchanges":[`;
  for (const [i, { header, delimiters: _delimiters, ...rest }] of interchanges.entries()) {
    yield `${i === 0 ? "" : ","}${JSON.stringify({ ...rest, header })}`;
  }
  yield "]}\n";
}

// --- The commands -----------------------------------------------------------------------------

const UTF8 = new TextEncoder();

/** Refuses an output that exists already, before the work and not after it. */
async function checkOutput(output: string | undefined, cwd: string): Promise<void> {
  if (output !== undefined && (await lstat(resolve(cwd, output)).catch(() => null)) !== null) {
    throw new OutputError(`cannot write ${output}: it exists already, and is never replaced`);
  }
}

/**
 * Writes the whole result, to a file that did not exist or to standard output, or throws. A file gets its
 * name once it is whole: half of an answer could pass for one.
 */
async function writeOutput(
  bytes: Uint8Array,
  output: string | undefined,
  context: CliContext,
  cwd: string,
): Promise<void> {
  if (output === undefined) {
    try {
      if (context.stdoutBytes === undefined) {
        throw new Error("it takes no bytes here: give --output");
      }
      await context.stdoutBytes(bytes);
    } catch (error) {
      throw new OutputError(`cannot write to standard output: ${reason(error)}`);
    }
    return;
  }
  const path = resolve(cwd, output);
  const temporary = join(dirname(path), `.libredi-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, bytes, { flag: "wx" });
    await takeName(temporary, path);
  } catch (error) {
    throw new OutputError(`cannot write ${output}: ${reason(error).replaceAll(temporary, output)}`);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** What a file system that has no links answers: exFAT, and some of those of a network. */
const NO_LINKS: ReadonlySet<string> = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Gives a file that is whole its name, unless another one has it: a move would take its place, a link does not.
 * Where there are no links it is copied, which does not replace a file either.
 */
export async function takeName(
  from: string,
  to: string,
  name: (from: string, to: string) => Promise<void> = link,
): Promise<void> {
  try {
    await name(from, to);
  } catch (error) {
    if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) {
      throw error;
    }
    await copyFile(from, to, constants.COPYFILE_EXCL);
  }
}

/** Says on standard error what is wrong with a file that a command cannot use. */
function refuse(report: ValidationReport, stderr: (text: string) => void, doing: string): number {
  for (const issue of report.issues) {
    stderr(issueText(issue));
  }
  const more = report.issueCount - report.issues.length;
  stderr(`${more > 0 ? `  ... and ${more} more\n` : ""}libredi: ${doing}\n`);
  return EXIT.invalid;
}

/** Most issues shown by the commands that only need to say why they stop. */
const FEW = 20;

async function read(
  args: Arguments,
  bytes: Uint8Array,
  schemas: readonly X12Schema[],
  context: CliContext,
  cwd: string,
): Promise<number> {
  const { encoding, maxValues } = args;
  const options = maxValues === undefined ? {} : { maxValues };
  const report = validate(bytes, { encoding, schemas, maxIssues: FEW });
  if (!report.valid || report.checkedCount < report.transactionSetCount) {
    return refuse(report, context.stderr, "the file is not read: correct it, or its schema, first");
  }
  const documents: Uint8Array[] = [];
  for (const set of readTransactionSets(bytes, { encoding })) {
    try {
      const json = JSON.stringify(readDocument(set, schemas, options), null, 2);
      documents.push(UTF8.encode(`${documents.length === 0 ? "[\n" : ",\n"}${json}`));
    } catch (error) {
      if (error instanceof DocumentError) {
        const hint = error.code === "TOO_LARGE" ? " (the option is --max-values)" : "";
        throw new InputError(
          `interchange ${set.interchange.index + 1}, transaction set at segment ${set.st.number}: ${error.message}${hint}`,
        );
      }
      throw error;
    }
  }
  if (documents.length === 0) {
    context.stderr("libredi: the file holds no transaction set, and nothing was written\n");
    return EXIT.invalid;
  }
  documents.push(UTF8.encode("\n]\n"));
  await writeOutput(Buffer.concat(documents), args.output, context, cwd);
  for (const issue of report.issues) {
    context.stderr(issueText(issue)); // warnings: an error would have stopped it
  }
  return EXIT.ok;
}

async function answer(
  args: Arguments,
  bytes: Uint8Array,
  schemas: readonly X12Schema[],
  context: CliContext,
  cwd: string,
): Promise<number> {
  const { encoding } = args;
  const [authorization, password, acknowledgementRequest] = args.isa as [string, string, string];
  const layouts = schemas.flatMap(({ document }) => document.acknowledgement ?? []);
  const [layout, ...others] = layouts;
  if (layout === undefined || others.length > 0) {
    throw new InputError(
      layout === undefined
        ? "none of the schemas has an `acknowledgement`: it says how an answer is written"
        : `${layouts.length} schemas have an \`acknowledgement\`: keep one`,
    );
  }
  const report = validate(bytes, { encoding, schemas, summary: true, maxIssues: FEW });
  let next = args.controlNumber as number;
  const answers = report.interchanges.map((summary) => {
    const first = next;
    const one = acknowledgeInterchange(summary, {
      layout,
      agreement: {
        authorization: { qualifier: authorization },
        password: { qualifier: password },
        acknowledgementRequest,
      },
      controlNumber: () => String(next++),
      // Nobody looked at what is inside it: the partner must not read that it was accepted.
      notChecked: "reject",
    });
    if (one.bytes === null) {
      next = first; // what is not written uses no number
    }
    return one;
  });
  if (next - 1 > MAX_CONTROL_NUMBER) {
    throw new UsageError(
      `the answers need the control numbers ${args.controlNumber} to ${next - 1}, and ${MAX_CONTROL_NUMBER} is the last one there is`,
    );
  }
  const written = answers.flatMap((one) => (one.bytes === null ? [] : [one.bytes]));
  if (written.length > 0) {
    await writeOutput(Buffer.concat(written), args.output, context, cwd);
  }
  for (const one of answers) {
    context.stderr(`${plain(told(one))}\n`);
  }
  if (!report.complete) {
    context.stderr("The file was not read to its end:\n");
    refuse(report, context.stderr, "what comes after the last error is in no answer");
  }
  if (!report.summaryComplete) {
    context.stderr(
      `Only the first ${report.interchanges.length} of ${report.interchangeCount} interchanges, or a part of them, could be answered: split the file.\n`,
    );
  }
  context.stderr(
    written.length === 0
      ? "No answer was written.\n"
      : `The last control number used is ${next - 1}.\n`,
  );
  const isAccepted = answers.every((one) => one.bytes !== null && one.outcome === "accepted");
  const isComplete = report.complete && report.summaryComplete;
  return isComplete && answers.length > 0 && isAccepted ? EXIT.ok : EXIT.invalid;
}

const OUTCOMES = {
  accepted: "accepted",
  partlyAccepted: "accepted in part",
  rejected: "rejected",
} as const;

const REASONS = {
  no_group: "it holds no group, so there is nothing to answer",
  incomplete_group: "its groups lack a number, an agency or a version, which an answer repeats",
  is_acknowledgement: "it holds acknowledgements only, which are never acknowledged",
  too_large: "it has too many transaction sets, or its answer would be too large",
  not_writable: "its answer would not be valid",
} as const;

/** What was decided of an interchange, and whether the partner will read it. */
function told(one: InterchangeAcknowledgement): string {
  const { summary, outcome, notAnswered, problem, groups } = one;
  const name = `Interchange ${summary.index + 1} (${summary.header.controlNumber})`;
  const sets = groups.flatMap((group) => group.summary.transactionSets);
  const accepted = groups.flatMap((group) => group.accepted).filter((is) => is).length;
  const unchecked = sets.filter((set) => !set.checked).length;
  const errors = errorsIn(summary);
  const decision = [
    `${OUTCOMES[outcome]}: ${accepted} of ${count(sets.length, "transaction set")} accepted`,
    ...(errors === 0 ? [] : [count(errors, "error")]),
    ...(unchecked === 0 ? [] : [`${unchecked} not checked, as no schema describes them`]),
  ].join(", ");
  if (notAnswered !== null) {
    return `${name}: NO ANSWER, ${REASONS[notAnswered]}${problem === null ? "" : `: ${problem}`} (${decision})`;
  }
  const left = groups.filter((group) => group.notAnswered !== null).length;
  return `${name}: ${decision}${left === 0 ? "" : `; ${count(left, "group")} left out of the answer`}`;
}

/** The pieces in blocks, so that a hundred thousand lines are not as many writes. */
function* inBlocks(pieces: Iterable<string>): Generator<string> {
  let block = "";
  for (const piece of pieces) {
    block += piece;
    if (block.length >= 1 << 16) {
      yield block;
      block = "";
    }
  }
  yield block;
}

/** `libredi x12`. The arguments are those after the command. Returns the exit status. */
export async function x12(argv: readonly string[], context: CliContext): Promise<number> {
  const { stdout, stderr } = context;
  const wrongUsage = (message: string): number => {
    stderr(`libredi: ${plain(message)}\n\n${X12_USAGE}`);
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
      return wrongUsage((error as Error).message);
    }
    throw error;
  }
  if (args === "help") {
    await stdout(X12_USAGE);
    return EXIT.ok;
  }
  const cwd = context.cwd ?? process.cwd();
  try {
    await checkOutput(args.output, cwd);
    const bytes = await readInput(args.file, context, cwd);
    const schemas = await loadSchemas(args.schemas, cwd);
    switch (args.command) {
      case "read":
        return await read(args, bytes, schemas, context, cwd);
      case "acknowledge":
        return await answer(args, bytes, schemas, context, cwd);
      case "inspect": {
        const { encoding, maxIssues, json } = args;
        const report = validate(bytes, {
          encoding,
          schemas,
          summary: true,
          ...(maxIssues === undefined ? {} : { maxIssues }),
        });
        const name = args.file === "-" ? "<stdin>" : args.file;
        const pieces = json
          ? asJson(name, bytes.length, report)
          : inspection(name, bytes.length, report, schemas.length > 0);
        for (const block of inBlocks(pieces)) {
          await stdout(block);
        }
        return report.valid && report.interchangeCount > 0 ? EXIT.ok : EXIT.invalid;
      }
    }
  } catch (error) {
    if (error instanceof InputError) {
      // Each line on its own: `plain` makes a "?" of a line break, and a list of problems has some.
      stderr(`libredi: ${error.message.split("\n").map(plain).join("\n")}\n`);
      return EXIT.unreadable;
    }
    if (error instanceof OutputError) {
      stderr(`libredi: ${plain(error.message)}\n`);
      return EXIT.failed;
    }
    if (error instanceof UsageError) {
      return wrongUsage(error.message);
    }
    throw error;
  }
}
