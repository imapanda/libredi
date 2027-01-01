import { parseArgs } from "node:util";
import { ApiError, createApiClient } from "@libredi/api-client";
import { compileMapping, DEFAULT_LIMITS, MAPPING_ENGINE, MappingError } from "@libredi/mapping";
import { type CliContext, EXIT } from "./context.ts";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { plain, reason } from "./plain.ts";
import { type PromotedVersion, recheckMessages } from "./recheck-messages.ts";
import { runFixtures } from "./test-mapping.ts";

/** Messages checked in each environment and state, unless the command says. */
const DEFAULT_MESSAGES = 50;

const RECHECK_USAGE = `Usage: libredi recheck --api <url> [options]

Runs again the fixtures of every promoted mapping version that an instance stores, and of every
retired one (replays run them), on the engine of this release of Libredi (${MAPPING_ENGINE}). A
promoted version is frozen, the engine is not: run it from the new release, against the instance
about to be upgraded, before the upgrade. A version whose fixtures no longer pass would map its
messages differently after the upgrade.

Then the documents of the messages mapped lately go through the promoted versions of their mappings
again, up to their canonical document, which must be valid: real files take paths that fixtures do
not. A message that fails here would fail in production after the upgrade. What is not checked is
said.

It reads the instance through its API and changes nothing.

Options:
  --api <url>           Where the API is, such as https://edi.example.com/api, or
                        LIBREDI_API_URL. The token is read from LIBREDI_API_TOKEN (any role).
  --messages <n>        How many messages to check in each environment for each state of a mapped
                        message (mapped, delivered, acknowledged), the newest first: 0 to 100.
                        Default ${DEFAULT_MESSAGES}. With 0, the fixtures only.
  --timeout <ms>        Most time for one fixture or document, in milliseconds. Default ${DEFAULT_LIMITS.timeoutMs}.
  -h, --help            Show this help.

Exit status:
  0  the fixtures of every promoted and retired version pass, and the messages checked
  1  a fixture or a message fails, or a version is no longer a valid mapping
  2  the command line is wrong
  3  the API cannot be read (wrong URL, no token, a refused token), or has no promoted version
  4  something else went wrong, such as the API failing (5xx) or asking to wait (408, 429)
`;

class UsageError extends Error {}

function parseArguments(
  argv: readonly string[],
  env: CliContext["env"],
): { api: string; timeoutMs: number; messages: number } | "help" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      api: { type: "string" },
      messages: { type: "string" },
      timeout: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help) return "help";
  if (positionals.length > 0) throw new UsageError(`unexpected argument: ${positionals[0]}`);
  const api = values.api ?? env["LIBREDI_API_URL"];
  if (api === undefined || api === "") throw new UsageError("--api <url> is required");
  if (!/^https?:\/\//.test(api)) throw new UsageError("--api must be an http or https URL");
  const timeoutMs =
    values.timeout === undefined ? DEFAULT_LIMITS.timeoutMs : Number(values.timeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new UsageError("--timeout must be a whole number of milliseconds");
  }
  // A page of the API holds 100 messages at most.
  const messages = values.messages ?? String(DEFAULT_MESSAGES);
  if (!/^(0|[1-9][0-9]?|100)$/.test(messages)) {
    throw new UsageError("--messages must be a whole number from 0 to 100");
  }
  return { api: withoutTrailingSlashes(api), timeoutMs, messages: Number(messages) };
}

/**
 * The URL without its trailing slashes, in one pass: `/\/+$/` takes a time quadratic in the
 * slashes of a URL that has many of them before another character (CodeQL, polynomial ReDoS).
 */
export function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 0x2f) end--;
  return url.slice(0, end);
}

/** Says why the API could not be read, and the exit status of it. Throws what is a bug: exit 4. */
function apiFailure(error: unknown, stderr: CliContext["stderr"]): number {
  if (!(error instanceof ApiError)) throw error;
  const why = error.status === 0 ? "the API cannot be reached" : `the API answered ${error.status}`;
  stderr(`libredi: ${plain(why)}\n`);
  // A refusal or a wrong address is the caller's to fix (3); a failure of the instance, or a
  // request to wait, is not (4).
  return error.status >= 500 || error.status === 408 || error.status === 429
    ? EXIT.failed
    : EXIT.unreadable;
}

/** `libredi recheck`: the fixtures of the promoted versions an instance stores, then its last messages. */
export async function recheck(argv: readonly string[], context: CliContext): Promise<number> {
  const { stdout, stderr } = context;
  let options: ReturnType<typeof parseArguments>;
  try {
    options = parseArguments(argv, context.env);
  } catch (error) {
    stderr(`libredi: ${plain(reason(error))}\n\n${RECHECK_USAGE}`);
    return EXIT.usage;
  }
  if (options === "help") {
    await stdout(RECHECK_USAGE);
    return EXIT.ok;
  }
  const token = context.env["LIBREDI_API_TOKEN"];
  if (token === undefined || token === "") {
    stderr("libredi: set LIBREDI_API_TOKEN to an API token of the instance\n");
    return EXIT.unreadable;
  }
  const api = createApiClient({
    baseUrl: options.api,
    token,
    ...(context.fetch === undefined ? {} : { fetch: context.fetch }),
    timeoutMs: 30_000,
  });

  // Every promoted and retired version of every mapping (a retired one is kept for replays,
  // which run it): the versions carry their documents.
  const promoted: {
    mappingId: string;
    version: number;
    status: string;
    document: Record<string, unknown>;
  }[] = [];
  try {
    for (const mapping of (await api.listMappings()).items) {
      const versions = await api.listMappingVersions({ params: { id: mapping.id } });
      for (const version of versions.items) {
        if (version.status !== "draft") {
          promoted.push({
            mappingId: mapping.id,
            version: version.version,
            status: version.status,
            document: version.document,
          });
        }
      }
    }
  } catch (error) {
    return apiFailure(error, stderr);
  }
  // Nothing to check is no pass: the upgrade gate would say yes having read nothing.
  if (!promoted.some((v) => v.status === "promoted")) {
    stderr(
      "libredi: the instance has no promoted mapping version, so nothing was checked: is it the right one?\n",
    );
    return EXIT.unreadable;
  }

  const retired = promoted.filter((v) => v.status === "retired").length;
  const lines = [
    `Engine: ${MAPPING_ENGINE}. ${promoted.length - retired} promoted and ${retired} retired mapping versions.`,
  ];
  let failing = 0;
  const runnable: PromotedVersion[] = [];
  for (const { mappingId, version, status, document } of promoted) {
    let mapping: MappingDocument;
    try {
      // JSON is YAML: the document is read and checked as a mapping file would be.
      mapping = await readMapping(JSON.stringify(document));
      compileMapping(mapping);
    } catch (error) {
      failing++;
      const detail =
        error instanceof MappingError && error.field !== null
          ? `${error.field}: ${error.message}`
          : reason(error);
      lines.push(`FAIL mapping ${mappingId} version ${version}: not a valid mapping: ${detail}`);
      continue;
    }
    if (status === "promoted") runnable.push({ mappingId, version, mapping });
    const { lines: results, passed, total } = await runFixtures(mapping, options.timeoutMs);
    if (passed === total) {
      lines.push(
        `pass mapping ${mappingId} version ${version} (${mapping.name}): ${total} fixtures`,
      );
    } else {
      failing++;
      lines.push(`FAIL mapping ${mappingId} version ${version} (${mapping.name}):`);
      lines.push(...results.map((line) => `  ${line}`));
    }
  }
  let refused = 0;
  let unchecked = "";
  if (options.messages === 0) {
    unchecked = "no message was checked (--messages 0): this result is of the fixtures only";
  } else {
    try {
      const { messages: most, timeoutMs } = options;
      const messages = await recheckMessages(api, runnable, { most, timeoutMs });
      lines.push(...messages.lines);
      refused = messages.failing;
      if (messages.documents === 0) {
        unchecked = "no message could be checked: this result is of the fixtures only";
      }
    } catch (error) {
      return apiFailure(error, stderr);
    }
  }
  lines.push(
    failing === 0
      ? `Result: the fixtures of every promoted and retired version pass on ${MAPPING_ENGINE}.`
      : `Result: ${failing} of ${promoted.length} versions fail on ${MAPPING_ENGINE}: do not upgrade before they are fixed and promoted again.`,
  );
  if (unchecked !== "") lines.push(`Warning: ${unchecked}.`);
  if (refused > 0) {
    lines.push(
      `Result: ${refused} messages mapped lately would fail on this release: do not upgrade before their mappings are corrected and promoted again.`,
    );
  }
  await stdout(`${lines.map(plain).join("\n")}\n`);
  return failing === 0 && refused === 0 ? EXIT.ok : EXIT.invalid;
}
