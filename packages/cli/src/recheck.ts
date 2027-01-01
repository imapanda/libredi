import { parseArgs } from "node:util";
import { ApiError, createApiClient } from "@libredi/api-client";
import { compileMapping, DEFAULT_LIMITS, MAPPING_ENGINE, MappingError } from "@libredi/mapping";
import { type CliContext, EXIT } from "./context.ts";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { mappingVersions } from "./mapping-versions.ts";
import { patient } from "./patience.ts";
import { plain, reason } from "./plain.ts";
import { runFixtures } from "./test-mapping.ts";

const RECHECK_USAGE = `Usage: libredi recheck --api <url> [options]

Runs again the fixtures of every promoted mapping version that an instance stores, and of every
retired one (replays run them), on the engine of this release of Libredi (${MAPPING_ENGINE}). A
promoted version is frozen, the engine is not: run it from the new release, against the instance
about to be upgraded, before the upgrade. A version whose fixtures no longer pass would map its
messages differently after the upgrade. It reads the instance through its API and changes
nothing.

Options:
  --api <url>           Where the API is, such as https://edi.example.com/api, or
                        LIBREDI_API_URL. The token is read from LIBREDI_API_TOKEN (any role).
  --timeout <ms>        Most time for one fixture, in milliseconds. Default ${DEFAULT_LIMITS.timeoutMs}.
  -h, --help            Show this help.

Exit status:
  0  the fixtures of every promoted and retired version pass
  1  a fixture of such a version fails, or a version is no longer a valid mapping
  2  the command line is wrong
  3  the API cannot be read (wrong URL, no token, a refused token), or has no promoted version
  4  something else went wrong, such as the API failing (5xx) or asking to wait (408, 429)
`;

class UsageError extends Error {}

function parseArguments(
  argv: readonly string[],
  env: CliContext["env"],
): { api: string; timeoutMs: number } | "help" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      api: { type: "string" },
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
  return { api: withoutTrailingSlashes(api), timeoutMs };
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

/** `libredi recheck`: the fixtures of the promoted versions an instance stores, on this engine. */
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
  const client = createApiClient({
    baseUrl: options.api,
    token,
    ...(context.fetch === undefined ? {} : { fetch: context.fetch }),
    timeoutMs: 30_000,
  });
  // One call for each version: more than the api takes in a minute, on a large instance.
  const api = {
    listMappings: patient(client.listMappings, context.wait),
    listMappingVersions: patient(client.listMappingVersions, context.wait),
    getMappingVersion: patient(client.getMappingVersion, context.wait),
  };

  // Every promoted and retired version of every mapping (a retired one is kept for replays,
  // which run it), each read with its document.
  const promoted: {
    mappingId: string;
    version: number;
    status: string;
    document: Record<string, unknown>;
  }[] = [];
  try {
    for (const mapping of (await api.listMappings()).items) {
      for await (const listed of mappingVersions(api, mapping.id)) {
        const { version, status } = listed;
        if (status === "draft") continue;
        // The instance to upgrade may be one that lists the versions with their documents.
        const { document } =
          "document" in listed
            ? (listed as { document: Record<string, unknown> })
            : await api.getMappingVersion({
                params: { id: mapping.id, version: String(version) },
              });
        promoted.push({ mappingId: mapping.id, version, status, document });
      }
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error; // a bug: exit 4
    const why =
      error.status === 0 ? "the API cannot be reached" : `the API answered ${error.status}`;
    stderr(`libredi: ${plain(why)}\n`);
    // A refusal or a wrong address is the caller's to fix (3); a failure of the instance, or a
    // request to wait, is not (4).
    return error.status >= 500 || error.status === 408 || error.status === 429
      ? EXIT.failed
      : EXIT.unreadable;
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
  for (const { mappingId, version, document } of promoted) {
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
  lines.push(
    failing === 0
      ? `Result: the fixtures of every promoted and retired version pass on ${MAPPING_ENGINE}.`
      : `Result: ${failing} of ${promoted.length} versions fail on ${MAPPING_ENGINE}: do not upgrade before they are fixed and promoted again.`,
  );
  await stdout(`${lines.map(plain).join("\n")}\n`);
  return failing === 0 ? EXIT.ok : EXIT.invalid;
}
