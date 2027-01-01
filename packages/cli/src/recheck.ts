import { parseArgs } from "node:util";
import { ApiError, createApiClient } from "@libredi/api-client";
import { compileMapping, DEFAULT_LIMITS, MAPPING_ENGINE, MappingError } from "@libredi/mapping";
import { type CliContext, EXIT } from "./context.ts";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { plain, reason } from "./plain.ts";
import { runFixtures } from "./test-mapping.ts";

const RECHECK_USAGE = `Usage: libredi recheck --api <url> [options]

Runs again the fixtures of the promoted and retired mapping versions that an instance stores, on
the engine of this release of Libredi (${MAPPING_ENGINE}). A promoted version is frozen, the engine
is not: run it from the new release, against the instance about to be upgraded, before the
upgrade. A version whose fixtures no longer pass would map its messages differently after the
upgrade. What decides is the versions that an enabled flow of an environment runs; the others, which
only the replay of an old message runs, are listed as warnings. It reads the instance through its
API and changes nothing.

Options:
  --api <url>           Where the API is, such as https://edi.example.com/api, or
                        LIBREDI_API_URL. The token is read from LIBREDI_API_TOKEN (any role,
                        allowed in every environment).
  --timeout <ms>        Most time for one fixture, in milliseconds. Default ${DEFAULT_LIMITS.timeoutMs}.
  -h, --help            Show this help.

Exit status:
  0  the fixtures of every version that an enabled flow runs pass
  1  a fixture of such a version fails, or the version is no longer a valid mapping
  2  the command line is wrong
  3  the API cannot be read (wrong URL, no token, a refused token), or no enabled flow runs a
     promoted version, so that nothing was checked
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
  const api = createApiClient({
    baseUrl: options.api,
    token,
    ...(context.fetch === undefined ? {} : { fetch: context.fetch }),
    timeoutMs: 30_000,
  });

  // Every promoted and retired version of every mapping (a superseded or retired one is kept for
  // replays, which run it), and those that a flow in service runs: the versions carry their
  // documents.
  const versions: StoredVersion[] = [];
  try {
    const running = new Set<string>();
    for (const { key } of (await api.listEnvironments()).items) {
      for (const flow of (await api.listFlows({ params: { environment: key } })).items) {
        if (!flow.enabled) continue;
        for (const step of flow.mappings) running.add(`${step.mappingId} ${step.version}`);
      }
    }
    for (const { id } of (await api.listMappings()).items) {
      for (const stored of (await api.listMappingVersions({ params: { id } })).items) {
        // A draft runs in test only: it is promoted, or not, on the new release.
        if (stored.status === "draft") continue;
        versions.push({
          mappingId: id,
          version: stored.version,
          status: stored.status,
          running: running.has(`${id} ${stored.version}`),
          document: stored.document,
        });
      }
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error; // a bug: exit 4
    const why =
      error.status === 0
        ? "the API cannot be reached"
        : error.status === 403
          ? "the API answered 403: the token must be allowed in every environment"
          : `the API answered ${error.status}`;
    stderr(`libredi: ${plain(why)}\n`);
    // A refusal or a wrong address is the caller's to fix (3); a failure of the instance, or a
    // request to wait, is not (4).
    return error.status >= 500 || error.status === 408 || error.status === 429
      ? EXIT.failed
      : EXIT.unreadable;
  }
  // Nothing to check is no pass: the upgrade gate would say yes having read nothing.
  if (!versions.some((v) => v.running)) {
    const what = versions.some((v) => v.status === "promoted")
      ? "no enabled flow of the instance runs a promoted mapping version"
      : "the instance has no promoted mapping version";
    stderr(`libredi: ${what}, so nothing was checked: is it the right one?\n`);
    return EXIT.unreadable;
  }

  const inService = versions.filter((v) => v.running);
  const others = versions.filter((v) => !v.running);
  const lines = [
    `Engine: ${MAPPING_ENGINE}. Enabled flows run ${inService.length} of the ${versions.length} promoted or retired mapping versions.`,
  ];
  const check = async (stored: StoredVersion, failed: string): Promise<boolean> => {
    const checked = await checkVersion(stored, options.timeoutMs);
    const { mappingId, version } = stored;
    const verdict = checked.passes ? (checked.warns ? "warn" : "pass") : failed;
    lines.push(`${verdict} mapping ${mappingId} version ${version}${checked.says}`);
    lines.push(...checked.details.map((line) => `  ${line}`));
    return checked.passes;
  };
  let failing = 0;
  for (const stored of inService) if (!(await check(stored, "FAIL"))) failing++;
  let failingOthers = 0;
  if (others.length > 0) {
    lines.push("Versions that no enabled flow runs, only the replay of an old message:");
    for (const stored of others) if (!(await check(stored, "warn"))) failingOthers++;
  }
  lines.push(
    failing === 0
      ? `Result: the fixtures of every version that an enabled flow runs pass on ${MAPPING_ENGINE}.`
      : `Result: ${failing} of the ${inService.length} versions that enabled flows run fail on ${MAPPING_ENGINE}: do not upgrade before the flows run a version that passes.`,
  );
  if (failingOthers > 0) {
    lines.push(
      `Warning: ${failingOthers} other ${failingOthers === 1 ? "version fails" : "versions fail"}: after the upgrade, a message they mapped may not give the same result when it is replayed with them.`,
    );
  }
  await stdout(`${lines.map(plain).join("\n")}\n`);
  return failing === 0 ? EXIT.ok : EXIT.invalid;
}

/** A promoted or retired version of a mapping, as the instance stores it. */
interface StoredVersion {
  readonly mappingId: string;
  readonly version: number;
  readonly status: string;
  /** An enabled flow of an environment runs it. */
  readonly running: boolean;
  readonly document: Record<string, unknown>;
}

const counted = (fixtures: number): string => `${fixtures} fixture${fixtures === 1 ? "" : "s"}`;

/** What the fixtures of a version give on this engine: whether it passes, and what to say of it. */
async function checkVersion(
  { document }: StoredVersion,
  timeoutMs: number,
): Promise<{ passes: boolean; warns: boolean; says: string; details: readonly string[] }> {
  let mapping: MappingDocument;
  try {
    // JSON is YAML: the document is read and checked as a mapping file would be.
    mapping = await readMapping(JSON.stringify(document));
    compileMapping(mapping);
  } catch (error) {
    const detail =
      error instanceof MappingError && error.field !== null
        ? `${error.field}: ${error.message}`
        : reason(error);
    return { passes: false, warns: false, says: `: not a valid mapping: ${detail}`, details: [] };
  }
  const { lines, passed, invalid, total } = await runFixtures(mapping, timeoutMs);
  if (passed === total) {
    return {
      passes: true,
      warns: false,
      says: ` (${mapping.name}): ${counted(total)}`,
      details: [],
    };
  }
  // A rule on fixtures that is newer than the version says nothing of the engine: the output is the
  // one expected, and the version maps its messages as before.
  const passes = passed + invalid === total;
  const says = passes
    ? ` (${mapping.name}): gives what its ${counted(total)} expect, but this release refuses ${invalid} as a fixture`
    : ` (${mapping.name}):`;
  return { passes, warns: passes, says, details: lines };
}
