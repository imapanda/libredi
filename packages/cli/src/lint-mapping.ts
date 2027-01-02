import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonicalSchemas } from "@libredi/contracts/canonical-schemas";
import { type Finding, lintMapping, MappingError, type Schema, unreadBy } from "@libredi/mapping";
import { type CliContext, EXIT } from "./context.ts";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { describeError, type Lines, lineLabel, linesOf, pointer } from "./mapping-lines.ts";
import { plain, reason } from "./plain.ts";

const LINT_USAGE = `Usage: libredi lint <mapping>... [options]

Reads mappings (contracts/mapping) for the mistakes that no fixture needs to show: a name that does
not exist, a comparison that is never true, a code without quotes, a date read without its format.
A rule speaks only when it is certain from the mapping, its contract and its fixtures. Nothing is
run but the expressions on empty or given inputs, in this process, and nothing is written or sent.

Arguments:
  <mapping>             A mapping file, in YAML. Several are read one after the other.

Options:
  --unread              Also list what the mapping leaves of the input of each fixture: the values
                        that no expression read. It does not change the exit status.
  -h, --help            Show this help.

Exit status:
  0  nothing was found
  1  something was found, in one file at least
  2  the command line is wrong
  3  a file cannot be read, or is not a valid mapping
  4  something else went wrong: the output cannot be written, or a bug
`;

class UsageError extends Error {}

/** The schema of a canonical document type, with the one it refers to. */
function canonical(documentType: string): readonly [Schema, Schema] | undefined {
  const documents = canonicalSchemas.documents as Readonly<Record<string, Schema>>;
  const schema = Object.hasOwn(documents, documentType) ? documents[documentType] : undefined;
  return schema === undefined ? undefined : [schema, canonicalSchemas.common as Schema];
}

/** What the lint finds in a mapping, as lines: the rule, the field, what to change, and where. */
export async function findingsOf(mapping: MappingDocument, lines: Lines): Promise<string[]> {
  const describe = (finding: Finding): string[] => {
    const { rule, field, message, expression, position } = finding;
    const where = field === null ? "" : ` in ${field}`;
    const shown =
      expression === undefined
        ? []
        : pointer(
            { code: "EXPRESSION_FAILED", message, field, expression, position },
            lineLabel(field, lines),
          );
    // A field that the output cannot have has no expression to show: its line is enough.
    const line = expression === undefined && field !== null ? lines(field) : undefined;
    return [
      `${rule}${where}: ${message}${line === undefined ? "" : ` (line ${line})`}`,
      ...shown.map((text) => `  ${text}`),
    ];
  };
  return (await lintMapping(mapping, { canonical })).flatMap(describe);
}

/** What a mapping does not read of each of its fixtures, as lines. */
async function unreadOf(mapping: MappingDocument, lines: Lines): Promise<string[]> {
  const said: string[] = [];
  // What the flow reads, and not its mapping: the envelope of an EDIFACT message, and what says
  // that a canonical document is one.
  const { direction, message } = mapping.flow;
  const ofTheFlow =
    direction === "outbound"
      ? /^(?:documentType|schemaVersion)$/
      : message.syntax === "edifact"
        ? /^(?:interchange|message)\b/
        : undefined;
  for (const { name, input } of mapping.fixtures) {
    try {
      const unread = (await unreadBy(mapping, input)).filter(
        ({ path }) => ofTheFlow?.test(path) !== true,
      );
      said.push(`Not read of ${name}:${unread.length === 0 ? " nothing, every value is." : ""}`);
      for (const { path, count, first, value } of unread) {
        const more =
          count === 1 && path === first
            ? ""
            : ` (${first}${count > 1 ? `, and ${count - 1} more` : ""})`;
        said.push(`  ${path}: ${value}${more}`);
      }
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      said.push(`Not read of ${name}: the mapping fails on it.`);
      said.push(...describeError(error, lines).map((line) => `  ${line}`));
    }
  }
  return said;
}

/** `libredi lint`. The arguments are those after the command. Returns the exit status. */
export async function lintCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const { stdout, stderr } = context;
  let files: string[];
  let unread: boolean;
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: { unread: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      await stdout(LINT_USAGE);
      return EXIT.ok;
    }
    if (positionals.length === 0) throw new UsageError("lint needs a mapping file to read");
    files = positionals;
    unread = values.unread === true;
  } catch (error) {
    stderr(`libredi: ${plain(reason(error))}\n\n${LINT_USAGE}`);
    return EXIT.usage;
  }

  let found = false;
  let unreadable = false;
  for (const path of files) {
    const file = basename(path);
    try {
      const text = await readFile(resolve(context.cwd ?? process.cwd(), path), "utf8");
      const mapping = await readMapping(text);
      const lines = linesOf(text);
      const findings = await findingsOf(mapping, lines);
      if (findings.length > 0) found = true;
      const says = findings.length === 0 ? " nothing to say." : "";
      const all = [
        `${file}:${says}`,
        ...findings.map((line) => `  ${line}`),
        ...(unread ? await unreadOf(mapping, lines) : []),
      ];
      await stdout(`${all.map(plain).join("\n")}\n`);
    } catch (error) {
      if (error instanceof MappingError && error.code !== "INVALID_EXPRESSION") {
        if (error.code !== "UNAVAILABLE_FUNCTION") throw error;
      }
      unreadable = true;
      const says = error instanceof MappingError ? describeError(error) : [reason(error)];
      stderr(`libredi: ${plain(file)}: ${says.map(plain).join("\n")}\n`);
    }
  }
  return unreadable ? EXIT.unreadable : found ? EXIT.invalid : EXIT.ok;
}
