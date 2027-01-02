import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createMappingPool } from "@libredi/mapping/pool";
import { type CliContext, EXIT } from "./context.ts";
import { type Flow, FlowError, loadFlow } from "./flow.ts";
import { WriteError, writeFiles } from "./output.ts";
import { ConvertError, type ConvertedFile, convertInbound, convertOutbound } from "./pipeline.ts";
import { plain, reason } from "./plain.ts";
import { fitOverrides, InputError, loadRegistries } from "./registries.ts";

const CONVERT_USAGE = `Usage: libredi convert <input>... --flow <flow> --registry <path> [options]

Converts a file through a flow: an EDIFACT file into the files of the ERP (an inbound flow), or
the files of the ERP into an EDIFACT interchange (an outbound flow). The flow file names the
mappings, the ERP format and, outbound, the envelope; examples/flows has three. The EDIFACT side
is checked against the registry: a file with errors is not converted, and nothing is written
when what is built has errors. The mappings run in the sandbox of the translator.

Arguments:
  <input>               Inbound: the EDIFACT file, or - for standard input. Outbound: the files
                        of the ERP format; with one file, any name, or - for standard input; with
                        several, each named as the format names it.

Options:
  --flow <path>         The flow file (YAML).
  --registry <path>     A registry (contracts/registry) with the message of the flow: a JSON file,
                        or a folder of them such as the one \`libredi registry build\` writes.
                        Repeat for several.
  --output <path>       Where to write: a file, or a folder when the ERP format has several files.
                        Default: standard output, for one file.
  --reference <ref>     Outbound: the interchange control reference of UNB and UNZ. Required:
                        numbering interchanges is not done by this command.
  --prepared-at <time>  Outbound: the date and time of UNB, as 2030-10-15T08:30. Default: now.
  -h, --help            Show this help.

Exit status:
  0  converted
  1  the input is not valid, a mapping fails, or what it gives is not valid
  2  the command line is wrong
  3  a file, the flow, a mapping, the format or a registry cannot be read, or is not valid
  4  something else went wrong: the output cannot be written, or a bug
`;

class UsageError extends Error {}

interface Arguments {
  readonly inputs: readonly string[];
  readonly flow: string;
  readonly registries: readonly string[];
  readonly output: string | undefined;
  readonly reference: string | undefined;
  readonly preparedAt: string | undefined;
}

function parseArguments(argv: readonly string[]): Arguments | "help" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      flow: { type: "string" },
      registry: { type: "string", multiple: true },
      output: { type: "string" },
      reference: { type: "string" },
      "prepared-at": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (positionals.length === 0) throw new UsageError("convert needs the file to convert");
  if (values.flow === undefined || values.flow === "") {
    throw new UsageError("convert needs the flow file (--flow)");
  }
  const registries = values.registry ?? [];
  if (registries.length === 0 || registries.includes("")) {
    throw new UsageError("convert needs the registry of the message (--registry)");
  }
  if (values.output === "") throw new UsageError("--output expects a path");
  if (values.reference === "") throw new UsageError("--reference expects a reference");
  return {
    inputs: positionals,
    flow: values.flow,
    registries,
    output: values.output,
    reference: values.reference,
    preparedAt: values["prepared-at"],
  };
}

/** Now, as UNB writes it: the local date and time to the minute. */
function now(): string {
  const date = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The names of the files the ERP format reads or writes. */
function formatFiles(flow: Flow): string[] {
  return "files" in flow.format ? flow.format.files.map((file) => file.name) : [flow.outputName];
}

/** `libredi convert`. The arguments are those after the command. Returns the exit status. */
export async function convert(argv: readonly string[], context: CliContext): Promise<number> {
  const { stdout, stderr } = context;
  const fail = (status: number, message: string): number => {
    // Line by line: a list of validation issues keeps its lines, and a value cannot forge one.
    stderr(`libredi: ${message.split("\n").map(plain).join("\n")}\n`);
    return status;
  };
  let args: Arguments | "help";
  try {
    args = parseArguments(argv);
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      stderr(`libredi: ${plain((error as Error).message)}\n\n${CONVERT_USAGE}`);
      return EXIT.usage;
    }
    throw error;
  }
  if (args === "help") {
    await stdout(CONVERT_USAGE);
    return EXIT.ok;
  }
  const usage = (message: string) => {
    stderr(`libredi: ${plain(message)}\n\n${CONVERT_USAGE}`);
    return EXIT.usage;
  };

  const cwd = context.cwd ?? process.cwd();
  let flow: Flow;
  let registries: Awaited<ReturnType<typeof loadRegistries>>;
  try {
    flow = await loadFlow(resolve(cwd, args.flow));
    registries = await loadRegistries(args.registries, cwd);
    fitOverrides(flow.overrides, registries);
  } catch (error) {
    if (error instanceof FlowError || error instanceof InputError) {
      return fail(
        EXIT.unreadable,
        `${error instanceof FlowError ? `${basename(args.flow)}: ` : ""}${error.message}`,
      );
    }
    throw error;
  }

  for (const warning of flow.warnings) stderr(`libredi: warning: ${plain(warning)}\n`);

  const names = formatFiles(flow);
  if (flow.direction === "inbound" && names.length > 1) {
    if (args.output === undefined) {
      return usage(`this flow writes ${names.length} files: give a folder with --output`);
    }
    // Checked before anything is converted, so that a bad name never leaves half the files.
    const unsafe = names.find((name) => basename(name) !== name || name === "." || name === "..");
    if (unsafe !== undefined) {
      return fail(
        EXIT.unreadable,
        `the format names a file ${unsafe}, which is not a plain file name`,
      );
    }
  }
  if (flow.direction === "inbound" && args.inputs.length !== 1) {
    return usage(`an inbound flow converts one EDIFACT file, not ${args.inputs.length}`);
  }
  if (flow.direction === "outbound") {
    if (args.reference === undefined) {
      return usage("an outbound flow needs the interchange reference (--reference)");
    }
    if (args.inputs.length !== names.length) {
      return usage(
        `the format of this flow has ${names.length} files (${names.join(", ")}): give each of them`,
      );
    }
  } else if (args.reference !== undefined || args.preparedAt !== undefined) {
    return usage("--reference and --prepared-at are for an outbound flow");
  }

  const read = async (input: string): Promise<Uint8Array> => {
    if (input !== "-") return readFile(resolve(cwd, input));
    if (context.stdin === undefined) throw new Error("standard input is not available");
    return context.stdin();
  };
  const inputs: Record<string, Uint8Array> = {};
  try {
    for (const input of args.inputs) {
      // Inbound, the one input is the EDIFACT file; outbound, each is a file of the format.
      const name =
        flow.direction === "inbound" || names.length === 1 ? (names[0] as string) : basename(input);
      if (!names.includes(name)) {
        return usage(`${input} is not a file of the format: expected ${names.join(", ")}`);
      }
      if (Object.hasOwn(inputs, name)) return usage(`${name} is given twice`);
      inputs[name] = await read(input);
    }
  } catch (error) {
    return fail(EXIT.unreadable, `cannot read the input: ${reason(error)}`);
  }

  const pool = createMappingPool({ size: 1 });
  let outputs: ConvertedFile[];
  try {
    if (flow.direction === "inbound") {
      outputs = await convertInbound(
        flow,
        Object.values(inputs)[0] as Uint8Array,
        registries,
        pool,
      );
    } else {
      const bytes = await convertOutbound(flow, inputs, registries, pool, {
        reference: args.reference as string,
        preparedAt: args.preparedAt ?? now(),
      });
      outputs = [{ name: "", bytes }];
    }
  } catch (error) {
    if (error instanceof ConvertError) return fail(EXIT.invalid, error.message);
    throw error;
  } finally {
    await pool.close();
  }

  if (args.output === undefined) {
    if (outputs.length !== 1) {
      return usage(`this flow writes ${outputs.length} files: give a folder with --output`);
    }
    if (context.stdoutBytes === undefined) return usage("give a file to write with --output");
    await context.stdoutBytes((outputs[0] as ConvertedFile).bytes);
    return EXIT.ok;
  }
  const output = resolve(cwd, args.output);
  try {
    await writeFiles(
      // A folder for several files, which keep the names of the format (checked above).
      outputs.map(({ name, bytes }) => ({
        path: outputs.length === 1 ? output : join(output, name),
        bytes,
      })),
    );
  } catch (error) {
    if (!(error instanceof WriteError)) throw error;
    const name = outputs.length === 1 ? args.output : basename(error.path);
    return fail(EXIT.failed, `cannot write ${name}: ${reason(error)}`);
  }
  return EXIT.ok;
}
