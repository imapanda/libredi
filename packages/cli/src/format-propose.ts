import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Choice,
  type FormatKind,
  MAX_SAMPLE,
  type Proposal,
  ProposalError,
  proposeFormat,
} from "@libredi/erp-formats";
import { Document, isMap, isScalar, isSeq } from "yaml";
import { type CliContext, EXIT } from "./context.ts";
import { formatCheck } from "./format-check.ts";
import { plain, reason } from "./plain.ts";

const PROPOSE_USAGE = `Usage: libredi format propose <sample> [options]

Drafts the description of an ERP file (contracts/erp-formats) from a sample of it: CSV, fixed width,
XML, JSON or JSON Lines. It is a draft to correct. Each choice is listed with its reason and how
sure it is: "sure" when the sample fits one only of the forms that are tried, "likely" when the
sample speaks for it, "guess" when the sample does not say. What is not sure is also a comment in
the draft, next to what it is about. The draft is then used to read the sample and to write it
again, and the command says what came of it: try it on other files too.

The description goes to standard output, or to --output, and the list of choices to standard error.
Both quote values of the sample, and when the first line of a CSV file is taken for names by
mistake, so do the names and the fields: take a sample with fictitious data, or read the draft
before you share it.

Arguments:
  <sample>              A file that the ERP writes or reads, with a few documents, of 2 MiB at
                        most. "-" is standard input.

Options:
  --kind <kind>         csv, fixed-width, xml or json, when the file is taken for something else.
  --document <path>     XML and JSON: where the documents are, such as Export/Orders/Order.
  --output <path>       Write the description there. An existing file is not replaced.
  --json                Write the description, the choices and the trial as one JSON document.
  -h, --help            Show this help.

Exit status:
  0  a description was drafted, and it reads the sample
  1  a description was drafted, and it does not read the sample: the reason is given
  2  the command line is wrong
  3  the sample cannot be read, or looks like no format
  4  something else went wrong: the output cannot be written, or a bug
`;

const KINDS: readonly string[] = ["csv", "fixed-width", "xml", "json"];

class UsageError extends Error {}

interface Arguments {
  readonly sample: string;
  readonly kind?: FormatKind;
  readonly document?: string;
  readonly output?: string;
  readonly json: boolean;
}

function parseArguments(argv: readonly string[]): Arguments | "help" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      kind: { type: "string" },
      document: { type: "string" },
      output: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (positionals.length !== 1) throw new UsageError("format propose needs one sample file");
  if (values.kind !== undefined && !KINDS.includes(values.kind)) {
    throw new UsageError(`--kind expects ${KINDS.join(", ")}, not ${values.kind}`);
  }
  if (values.document === "" || values.output === "") {
    throw new UsageError("--document and --output expect a value");
  }
  return {
    sample: positionals[0] as string,
    json: values.json ?? false,
    ...(values.kind === undefined ? {} : { kind: values.kind as FormatKind }),
    ...(values.document === undefined ? {} : { document: values.document }),
    ...(values.output === undefined ? {} : { output: values.output }),
  };
}

const FORMAT_USAGE = `Usage: libredi format <command>

  propose <sample>                 Draft the description of an ERP file from a sample of it
  check <description> [<file>...]  Check a description, and read files of the ERP with it

Run \`libredi format <command> --help\` for more.
`;

/** `libredi format <command>` */
export async function formatCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "propose") return propose(rest, context);
  if (command === "check") return formatCheck(rest, context);
  if (command === "-h" || command === "--help" || command === "help") {
    await context.stdout(FORMAT_USAGE);
    return EXIT.ok;
  }
  const what = command === undefined ? "needs a command" : `has no command "${plain(command)}"`;
  context.stderr(`libredi: format ${what}\n\n${FORMAT_USAGE}`);
  return EXIT.usage;
}

async function propose(argv: readonly string[], context: CliContext): Promise<number> {
  const fail = (status: number, message: string) => {
    context.stderr(`libredi: ${plain(message)}\n`);
    return status;
  };
  let args: Arguments | "help";
  try {
    args = parseArguments(argv);
  } catch (error) {
    context.stderr(`libredi: ${plain(reason(error))}\n\n${PROPOSE_USAGE}`);
    return EXIT.usage;
  }
  if (args === "help") {
    await context.stdout(PROPOSE_USAGE);
    return EXIT.ok;
  }
  const at = (path: string) => resolve(context.cwd ?? context.env["INIT_CWD"] ?? ".", path);

  const exists = (path: string) => fail(EXIT.failed, `${path} exists already: it is not replaced`);
  if (args.output !== undefined && (await isThere(at(args.output)))) return exists(args.output);
  let bytes: Uint8Array;
  try {
    // A whole export given by mistake is refused before it is read into memory.
    if (args.sample !== "-" && (await stat(at(args.sample))).size > MAX_SAMPLE) {
      return fail(EXIT.unreadable, TOO_LARGE);
    }
    bytes =
      args.sample === "-" && context.stdin
        ? await context.stdin()
        : await readFile(at(args.sample));
  } catch (error) {
    return fail(EXIT.unreadable, `cannot read ${args.sample}: ${reason(error)}`);
  }
  const name = args.sample === "-" ? "sample" : basename(args.sample);
  let proposal: Proposal;
  try {
    proposal = proposeFormat(name, bytes, {
      ...(args.kind === undefined ? {} : { kind: args.kind }),
      ...(args.document === undefined ? {} : { document: args.document }),
    });
  } catch (error) {
    if (error instanceof ProposalError) return fail(EXIT.unreadable, error.message);
    throw error;
  }

  const text = args.json ? `${JSON.stringify(proposal, null, 2)}\n` : draftText(name, proposal);
  if (args.output === undefined) await context.stdout(text);
  else {
    try {
      // wx: a description that its author has corrected is never written over.
      await writeFile(at(args.output), text, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return exists(args.output);
      }
      return fail(EXIT.failed, `cannot write ${args.output}: ${reason(error)}`);
    }
  }
  if (!args.json) context.stderr(report(name, proposal));
  return proposal.trial.reads ? EXIT.ok : EXIT.invalid;
}

const TOO_LARGE = `The sample is larger than ${MAX_SAMPLE / 1024 / 1024} MiB: a file of a few documents is enough.`;

const isThere = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    // Whatever keeps it from being seen is said when the draft is written there.
    return false;
  }
};

const ORDER = { guess: 0, likely: 1, sure: 2 } as const;

/** The choices, the least sure first, and what the draft gives on the sample. */
function report(name: string, { choices, trial }: Proposal): string {
  const sorted = [...choices].sort((a, b) => ORDER[a.confidence] - ORDER[b.confidence]);
  const guesses = choices.filter(({ confidence }) => confidence === "guess").length;
  const lines = [
    `${name}: ${choices.length} choices, ${guesses} of them ${guesses === 1 ? "a guess" : "guesses"} to check.`,
    ...sorted.flatMap((choice) => [
      `  ${choice.confidence.padEnd(6)}  ${choice.at || "/"}: ${choice.choice}, because ${choice.because}.`,
      ...(choice.otherwise === undefined ? [] : [`          Otherwise: ${choice.otherwise}.`]),
    ]),
  ];
  if (!trial.reads) {
    lines.push(`The draft does not read the sample: ${trial.problem}`);
  } else {
    const count = `${trial.documents} ${trial.documents === 1 ? "document" : "documents"}`;
    lines.push(
      trial.same
        ? `The draft reads ${count} in the sample, and writes the same file again.`
        : `The draft reads ${count} in the sample. Written again, the file differs from line ${trial.differsAtLine}: that matters only if Libredi writes this file.`,
    );
  }
  return `${lines.map((line) => plain(line)).join("\n")}\n`;
}

/** The draft in YAML, with a comment next to everything that is not sure. */
export function draftText(name: string, { format, choices }: Proposal): string {
  const document = new Document(format);
  // A column on one line, as people write them.
  flowColumns(document.contents);
  for (const choice of choices) if (choice.confidence !== "sure") comment(document, choice);
  const schema = `${format["format"]}.schema.json`;
  const top = [
    ` Drafted by libredi format propose from ${plain(name)}: read each comment, correct the line`,
    " it is about, then delete it. The comments quote values of the sample, and the names may be",
    " some too when the sample has no line of names. The schema is",
    ` contracts/erp-formats/v1/${schema}.`,
  ];
  document.commentBefore = top.join("\n");
  return document.toString({ lineWidth: 100, flowCollectionPadding: true });
}

/** Puts on one line every object that holds no other: a column, a field, the grouping of rows. */
function flowColumns(node: unknown, depth = 0): void {
  if (isSeq(node)) for (const item of node.items) flowColumns(item, depth + 1);
  if (!isMap(node)) return;
  const nested = node.items.some(
    ({ value }) => isMap(value) || (isSeq(value) && value.items.some((item) => !isScalar(item))),
  );
  if (!nested && depth > 0) node.flow = true;
  for (const { value } of node.items) flowColumns(value, depth + 1);
}

/** Puts a choice as a comment above what it is about, or above the nearest thing around it. */
function comment(document: Document, choice: Choice): void {
  let node: unknown = document.contents;
  let target: { commentBefore?: string | null } | undefined;
  for (const step of choice.at.split("/").slice(1)) {
    if (isMap(node) && !node.flow) {
      const pair = node.items.find(({ key }) => isScalar(key) && key.value === step);
      if (!pair) break;
      target = pair.key as typeof target;
      node = pair.value;
    } else if (isSeq(node)) {
      node = node.items[Number(step)];
      target = node as typeof target;
    } else break;
  }
  // Nothing of it is in the description: the choice is about the whole.
  target ??= isMap(document.contents)
    ? (document.contents.items[0]?.key as typeof target)
    : undefined;
  if (!target) return;
  const otherwise = choice.otherwise === undefined ? "" : ` Otherwise: ${choice.otherwise}.`;
  const text = plain(
    `${choice.confidence}: ${choice.choice}, because ${choice.because}.${otherwise}`,
  );
  const before = target.commentBefore ? `${target.commentBefore}\n` : "";
  target.commentBefore = `${before}${wrap(text, 88)}`;
}

/** A text cut into comment lines at its spaces. */
function wrap(text: string, width: number): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + word.length + 1 > width) {
      lines.push(line);
      line = "";
    }
    line = line === "" ? word : `${line} ${word}`;
  }
  lines.push(line);
  return lines.map((each) => ` ${each}`).join("\n");
}
