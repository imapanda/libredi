import { runCli as registry } from "@libredi/registry/cli";
import { compare } from "./compare.ts";
import { compareEdifact } from "./compare-edifact.ts";
import { type CliContext, EXIT } from "./context.ts";
import { convert } from "./convert.ts";
import { flowCommand } from "./flow-import.ts";
import { formatCommand } from "./format-propose.ts";
import { inspect } from "./inspect.ts";
import { lintCommand } from "./lint-mapping.ts";
import { pilotCommand } from "./pilot.ts";
import { recheck } from "./recheck.ts";
import { testMapping } from "./test-mapping.ts";

export { type CliContext, EXIT } from "./context.ts";

export const USAGE = `Usage: libredi <command> [options]

Commands:
  inspect <file>
    Show the interchanges, messages and segments of an EDIFACT file, and what is wrong with it
    (text, or JSON with --json).
  convert <input>... --flow <flow> --registry <path>
    Convert an EDIFACT file into the files of the ERP, or the other way round, through the
    mappings and the ERP format of a flow.
  compare <ours> <theirs> --flow <flow>
    Compare the ERP files that two tools wrote for the same messages, such as Libredi and the
    provider it replaces, record by record and field by field (text, or JSON with --json).
  compare-edifact <ours> <theirs>
    Compare the EDIFACT messages that two tools wrote for the same documents, element by element,
    with the rules that say what may differ (text, or JSON with --json).
  test <mapping>
    Run the fixtures of a mapping in the sandbox, and show how the output differs from what
    each fixture expects.
  lint <mapping>...
    Read mappings for the mistakes that no fixture needs to show, and, with --unread, list what
    they leave of the input of each fixture.
  pilot day | differences | report <pilot.yaml>
    The shadow pilot: compare what Libredi and the EDI provider wrote on one day, list the
    differences that are not explained, and say whether the pilot may end.
  recheck --api <url>
    Run the fixtures of every promoted and retired mapping version of an instance on this
    release's engine, before upgrading it.
  flow import <flow.yaml> --api <url> --partner <name> --destination <endpoint>
    Import a flow file, its mappings and its ERP format into a test environment through the
    api: the worker runs the flows the api stores.
  format propose <sample>
    Draft the description of an ERP file (CSV, fixed width, XML, JSON) from a sample of it, with
    each choice it made and how sure it is, for its author to correct.
  format check <description> [<file>...]
    Check the description of an ERP file, and read files of the ERP with it: what each one holds,
    what does not follow, and what has no value in any of them.
  registry build
    Build the EDIFACT definition registry from the UN/ECE directories.

Run \`libredi <command> --help\` for the options of a command.

Exit status: 0 on success, 1 when inspect finds errors in the file, a conversion fails, compare
finds differences, a fixture fails, lint finds something or a registry build fails, 2 on a usage
error, 3 when a file, a flow, a mapping or a registry cannot be read or is not valid, 4 on another
failure. Each command's help says more.
`;

/**
 * `libredi registry build` is the generator's own command: it writes lines through callbacks that
 * do not wait, and its status is its own (0, 1 or 2). What the context's `stdout` returns is
 * awaited at the end, and a failed write is thrown then.
 */
async function registryCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const pending: Promise<void>[] = [];
  let failure: unknown;
  const line = (text: string): string => (text.endsWith("\n") ? text : `${text}\n`);
  const status = await registry([...argv], {
    env: { ...context.env },
    stdout: (text) => {
      const done = context.stdout(line(text));
      if (done !== undefined) {
        pending.push(
          done.catch((error: unknown) => {
            failure ??= error;
          }),
        );
      }
    },
    stderr: (text) => context.stderr(line(text)),
  });
  await Promise.all(pending);
  if (failure !== undefined) {
    throw failure;
  }
  return status;
}

/**
 * The `libredi` program. The arguments are those after the program name. Returns the exit status
 * instead of exiting, so that a test can run it.
 */
export async function run(argv: readonly string[], context: CliContext): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "inspect":
      return inspect(rest, context);
    case "convert":
      return convert(rest, context);
    case "compare":
      return compare(rest, context);
    case "compare-edifact":
      return compareEdifact(rest, context);
    case "test":
      return testMapping(rest, context);
    case "lint":
      return lintCommand(rest, context);
    case "pilot":
      return pilotCommand(rest, context);
    case "recheck":
      return recheck(rest, context);
    case "flow":
      return flowCommand(rest, context);
    case "format":
      return formatCommand(rest, context);
    case "registry":
      return registryCommand(argv, context);
    case "-h":
    case "--help":
    case "help":
      await context.stdout(USAGE);
      return EXIT.ok;
    case undefined:
      context.stderr(USAGE);
      return EXIT.usage;
    default:
      context.stderr(`libredi: unknown command "${command}"\n\n${USAGE}`);
      return EXIT.usage;
  }
}
