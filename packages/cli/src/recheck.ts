import { parseArgs } from "node:util";
import { ApiError, createApiClient, type LibrediApi } from "@libredi/api-client";
import { compileMapping, DEFAULT_LIMITS, MAPPING_ENGINE, MappingError } from "@libredi/mapping";
import { createMappingPool, type MappingPool } from "@libredi/mapping/pool";
import { type CliContext, EXIT } from "./context.ts";
import { type MappingDocument, readMapping } from "./mapping-file.ts";
import { mappingVersions } from "./mapping-versions.ts";
import { patient } from "./patience.ts";
import { plain, reason } from "./plain.ts";
import { type MessagesApi, type RunningFlow, recheckMessages } from "./recheck-messages.ts";
import { runFixtures } from "./test-mapping.ts";

/** Messages checked in each environment and state, unless the command says. */
const DEFAULT_MESSAGES = 50;

const RECHECK_USAGE = `Usage: libredi recheck --api <url> [options]

Runs again the fixtures of the promoted and retired mapping versions that an instance stores, on
the engine of this release of Libredi (${MAPPING_ENGINE}). A promoted version is frozen, the engine
is not: run it from the new release, against the instance about to be upgraded, before the
upgrade. A version whose fixtures no longer pass would map its messages differently after the
upgrade. What decides is the versions that an enabled flow of an environment runs; the others, which
only the replay of an old message runs, are listed as warnings.

Then the documents of the messages mapped lately go through the versions their flow runs now, up to
their canonical document, which must be valid: real files take paths that fixtures do not. A message
that fails here would fail in production after the upgrade. What is not checked is said.

It reads the instance through its API and changes nothing.

Options:
  --api <url>           Where the API is, such as https://edi.example.com/api, or
                        LIBREDI_API_URL. The token is read from LIBREDI_API_TOKEN (any role,
                        allowed in every environment).
  --messages <n>        How many messages to check in each environment for each state of a mapped
                        message (mapped, delivered, acknowledged), the newest first: 0 to 100.
                        Default ${DEFAULT_MESSAGES}. With 0, the fixtures only.
  --timeout <ms>        Most time for one fixture or document, in milliseconds. Default ${DEFAULT_LIMITS.timeoutMs}.
  -h, --help            Show this help.

Exit status:
  0  the fixtures of every version that an enabled flow runs pass, and the messages checked
  1  a fixture of such a version fails, or a message, or the version is no longer a valid mapping
  2  the command line is wrong
  3  nothing was checked: the API cannot be read (wrong URL, no token, a refused token), or no
      enabled flow runs a promoted version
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

/** `libredi recheck`: the fixtures an instance stores, then its last messages, on this release. */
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
  // One call for each version and message: more than the api takes in a minute, on a large instance.
  const api: Api = {
    listEnvironments: patient(client.listEnvironments, context.wait),
    listFlows: patient(client.listFlows, context.wait),
    listMappings: patient(client.listMappings, context.wait),
    listMappingVersions: patient(client.listMappingVersions, context.wait),
    getMappingVersion: patient(client.getMappingVersion, context.wait),
    listMessages: patient(client.listMessages, context.wait),
    getMessageHistory: patient(client.getMessageHistory, context.wait),
    getMessageFile: patient(client.getMessageFile, context.wait),
  };

  const print = (line: string) => stdout(`${plain(line)}\n`);
  const { timeoutMs, messages: most } = options;
  // The same workers for every version: an instance can hold hundreds.
  const pool = createMappingPool({ size: 4, limits: { timeoutMs } });
  let result: Tally;
  let refused = 0;
  let unchecked = "no message was checked (--messages 0)";
  try {
    const flows = await flowsOf(api);
    await print(`Engine: ${MAPPING_ENGINE}.`);
    const mappings = new Map<string, MappingDocument>();
    result = await checkAll(api, flows, pool, mappings, print);
    if (result.running > 0 && most > 0) {
      const running = flows.enabledFlows.map(({ steps, ...flow }): RunningFlow => {
        const chain = steps.flatMap((step) => mappings.get(step) ?? []);
        return { ...flow, mappings: chain.length === steps.length ? chain : null };
      });
      const messages = await recheckMessages(api, running, { most, timeoutMs });
      for (const line of messages.lines) await print(line);
      refused = messages.failing;
      unchecked = messages.documents === 0 ? "no message could be checked" : "";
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
  } finally {
    await pool.close();
  }
  const { promoted, running, failing, others, failingOthers } = result;
  // Nothing to check is no pass: the upgrade gate would say yes having read nothing.
  if (running === 0) {
    const what =
      promoted > 0
        ? "no enabled flow of the instance runs a promoted mapping version"
        : "the instance has no promoted mapping version";
    stderr(`libredi: ${what}, so nothing was checked: is it the right one?\n`);
    return EXIT.unreadable;
  }
  if (others > 0) {
    await print(
      `Versions that no enabled flow runs, only the replay of an old message: ${others}, of which ${failingOthers} fail${failingOthers === 1 ? "s" : ""}. They do not change the result.`,
    );
  }
  await print(
    failing === 0
      ? `Result: ${running === 1 ? "the version" : `the ${running} versions`} that enabled flows run ${running === 1 ? "passes" : "pass"} on ${MAPPING_ENGINE}.`
      : `Result: ${failing} of the ${running} versions that enabled flows run ${failing === 1 ? "fails" : "fail"} on ${MAPPING_ENGINE}: do not upgrade before the flows run a version that passes.`,
  );
  if (unchecked !== "") await print(`Warning: ${unchecked}: this result is of the fixtures only.`);
  if (refused > 0) {
    await print(
      `Result: ${refused} message${refused === 1 ? "" : "s"} mapped lately would fail on this release: do not upgrade before the flows run mappings that take them.`,
    );
  }
  return failing === 0 && refused === 0 ? EXIT.ok : EXIT.invalid;
}

type Api = MessagesApi &
  Pick<LibrediApi, "listFlows" | "listMappings" | "listMappingVersions" | "getMappingVersion">;

/** How many versions were checked, and how many of them fail. */
interface Tally {
  /** Versions whose status is `promoted`. */
  promoted: number;
  /** Versions that an enabled flow runs: those that decide. */
  running: number;
  failing: number;
  others: number;
  failingOthers: number;
}

/** The mapping versions that the flows of every environment run, as `<mapping id> <version>`. */
interface Flows {
  readonly enabled: ReadonlySet<string>;
  readonly disabled: ReadonlySet<string>;
  /** The enabled flows, each with the versions it runs, in order. */
  readonly enabledFlows: readonly (Omit<RunningFlow, "mappings"> & { readonly steps: string[] })[];
}

async function flowsOf(api: Api): Promise<Flows> {
  const enabled = new Set<string>();
  const disabled = new Set<string>();
  const enabledFlows: Flows["enabledFlows"][number][] = [];
  for (const { key } of (await api.listEnvironments()).items) {
    for (const flow of (await api.listFlows({ params: { environment: key } })).items) {
      const steps = flow.mappings.map((step) => `${step.mappingId} ${step.version}`);
      for (const step of steps) (flow.enabled ? enabled : disabled).add(step);
      const { id, name, direction } = flow;
      if (flow.enabled) enabledFlows.push({ id, name, environment: key, direction, steps });
    }
  }
  return { enabled, disabled, enabledFlows };
}

/**
 * Checks every promoted and retired version of every mapping: one that no flow runs any more is
 * kept for the replays, which run it. One mapping after the other, each line printed as it is
 * known: an instance can hold hundreds of mappings, and a version carries its document. Only those
 * that an enabled flow runs are kept, in `running`, for the messages.
 */
async function checkAll(
  api: Api,
  flows: Flows,
  pool: MappingPool,
  running: Map<string, MappingDocument>,
  print: (line: string) => unknown,
): Promise<Tally> {
  const tally: Tally = { promoted: 0, running: 0, failing: 0, others: 0, failingOthers: 0 };
  for (const { id } of (await api.listMappings()).items) {
    for await (const stored of mappingVersions(api, id)) {
      // A draft runs in test only: it is promoted, or not, on the new release.
      if (stored.status === "draft") continue;
      // The instance to upgrade may be one that lists the versions with their documents.
      const { document } =
        "document" in stored
          ? (stored as { document: Record<string, unknown> })
          : await api.getMappingVersion({ params: { id, version: String(stored.version) } });
      const step = `${id} ${stored.version}`;
      const decides = flows.enabled.has(step);
      const checked = await checkVersion(document, pool);
      const { passes, warns, name, says, details } = checked;
      if (decides && checked.mapping !== undefined) running.set(step, checked.mapping);
      if (stored.status === "promoted") tally.promoted++;
      tally[decides ? "running" : "others"]++;
      if (!passes) tally[decides ? "failing" : "failingOthers"]++;
      const verdict = passes && !warns ? "pass" : passes || !decides ? "warn" : "FAIL";
      const who = decides
        ? ""
        : flows.disabled.has(step)
          ? ", which only a disabled flow runs"
          : ", which no flow runs";
      await print(`${verdict} mapping ${id} version ${stored.version}${name}${who}: ${says}`);
      for (const line of details) await print(`  ${line}`);
    }
  }
  return tally;
}

const counted = (fixtures: number): string => `${fixtures} fixture${fixtures === 1 ? "" : "s"}`;

/** What the fixtures of a version give on this engine: whether it passes, and what to say of it. */
interface Checked {
  readonly passes: boolean;
  /** It passes, with something to correct. */
  readonly warns: boolean;
  /** The name of the mapping, in parentheses, when it can be read. */
  readonly name: string;
  readonly says: string;
  readonly details: readonly string[];
  /** The mapping, when it is a valid one. */
  readonly mapping?: MappingDocument;
}

async function checkVersion(
  document: Record<string, unknown>,
  pool: MappingPool,
): Promise<Checked> {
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
    const says = `not a valid mapping: ${detail}`;
    return { passes: false, warns: false, name: "", says, details: [] };
  }
  const { lines, passed, invalid, total } = await runFixtures(mapping, pool);
  const name = ` (${mapping.name})`;
  if (passed === total) {
    return { passes: true, warns: false, name, says: counted(total), details: [], mapping };
  }
  // A fixture that breaks a rule newer than the version is not a difference of the engine: the
  // output is still the one it expects (#652).
  if (passed + invalid === total) {
    const says = `the output is the one expected (${counted(total)}), but this release refuses ${invalid} as a fixture, which the next version must correct`;
    return { passes: true, warns: true, name, says, details: lines, mapping };
  }
  return {
    passes: false,
    warns: false,
    name,
    says: "the output is not the one expected",
    details: lines,
    mapping,
  };
}
