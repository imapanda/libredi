import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { chainProblem } from "@libredi/contracts/canonical-check";
import { applyOverrides, type OverridesView, partiesOf, type RegistryView } from "@libredi/edifact";
import { loadEInvoiceFormat } from "@libredi/einvoice";
import {
  LayoutError,
  loadCsvFormat,
  loadFixedWidthFormat,
  loadJsonFormat,
  loadXmlFormat,
  whyNotReadable,
} from "@libredi/erp-formats";
import type { Mapping } from "@libredi/mapping";
import type { SqlClient } from "@libredi/queue";
import { checkOverrides, type Registry, validateOverrides } from "@libredi/registry";
import { deliveryNameProblem, perMessage as perMessageName } from "../pipeline/jobs.ts";
import {
  type ErpFormat,
  type Flow,
  type FlowMapping,
  FlowNotConfigured,
  type FlowRequest,
  type Flows,
  type InboundFlow,
  type OutboundFlow,
} from "../pipeline/ports.ts";

/*
 * The flows the worker runs are those the api stores (#452): the flow of a message in its
 * environment (api.flows), the mapping versions it chains (api.flow_mappings, or those a replay
 * chose), and the names of its endpoints, read through api.worker_flow (migration 0020) on the
 * connection of the job. Besides its columns, a flow keeps in `settings` what the worker needs
 * that a column does not say (contracts/flow, "In the database"):
 *
 *   format           the ERP format (contracts/erp-formats), as a document
 *   envelope         outbound: UNB, as in a flow file (syntax, sender, recipient, lineBreak...)
 *   message          { agency }: UNH 0051, UN when not given
 *   outputName       the file name of a JSON or XML format, which names none
 *   fileNames        inbound: per-message (the default) or as-configured; outbound: per-message
 *                    adds the message id to `<reference>.edi`, as the worker does by itself when
 *                    another partner's interchanges go to the same endpoint (#608)
 *   acknowledgements { endpoint, fileNames }: where the CONTRLs of an inbound flow with
 *                    acknowledgement `contrl` go, an endpoint of the connectors, and their names,
 *                    as for outbound interchanges
 *
 *   acceptTests      true for production to take what the partner marks as a test (UNB 0035) and
 *                    fails there otherwise: the interchanges of an inbound flow (#848), the CONTRLs
 *                    of what an outbound one sent (#919)
 *   overrides        what the partner changes in the directory (contracts/overrides), a list of
 *                    documents applied in order (#711)
 *
 * `envelope.test` is not read: the environment of a message says whether what it sends is a test
 * (#604).
 *
 * The ERP files go to the flow's destination endpoint. A flow that cannot run as stored fails the
 * message with FLOW_NOT_CONFIGURED and the reason (the pipeline's flowOf), never a dead letter.
 */

/** A mapping version as api.worker_flow gives it. */
export interface StoredVersion {
  readonly versionId: string;
  readonly mappingId: string;
  readonly name: string;
  readonly version: number;
  readonly status: "draft" | "promoted" | "retired";
  readonly document: Readonly<Record<string, unknown>>;
}

/** A flow as api.worker_flow gives it. */
export interface FlowRecord {
  readonly id: string;
  readonly environment: string;
  readonly isProduction: boolean;
  readonly direction: string;
  readonly syntax: string;
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode: string;
  readonly acknowledgement: string;
  readonly settings: Readonly<Record<string, unknown>>;
  /** A disabled flow takes no new message (the intake), and runs none. */
  readonly enabled: boolean;
  readonly destinationEndpoint: string | null;
  readonly mappings: readonly StoredVersion[];
  /** Outbound: another partner's interchanges go to the destination endpoint too (#608). */
  readonly destinationShared: boolean;
  /** Inbound: another partner's CONTRLs go to the endpoint of this flow's too. */
  readonly acknowledgementsShared: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What the connectors take as an endpoint name (contracts/jobs, transport.deliver). */
const ENDPOINT_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const LINE_BREAKS: Record<string, string> = { none: "", lf: "\n", crlf: "\r\n" };

function erpFormat(config: Record<string, unknown>): ErpFormat {
  switch (config["format"]) {
    case "csv":
      return loadCsvFormat(config) as ErpFormat;
    case "fixed-width":
      return loadFixedWidthFormat(config) as ErpFormat;
    case "json":
      return loadJsonFormat(config) as ErpFormat;
    case "xml":
      return loadXmlFormat(config) as ErpFormat;
    case "einvoice":
      return loadEInvoiceFormat(config);
    default:
      throw new Error("its format must be csv, fixed-width, json, xml or einvoice");
  }
}

/** `D.96A (UN)`. */
const nameOf = ({ agency, version, release }: RegistryView["directory"]) =>
  `${version}.${release} (${agency})`;

/**
 * The partner's rules of a flow (settings.overrides), each checked against the directory as the
 * ones before it leave it: a rule that would apply to nothing is a mistake to tell, not to ignore.
 * Undefined with a reason when one cannot be used.
 */
function overridesOf(
  value: unknown,
  registries: readonly RegistryView[],
  directory: RegistryView["directory"],
): { overrides: readonly OverridesView[]; problem?: undefined } | { problem: string } {
  if (value === undefined) return { overrides: [] };
  if (!Array.isArray(value)) return { problem: "they are a list of documents" };
  const overrides: OverridesView[] = [];
  for (const [i, document] of value.entries()) {
    const wrong = (first: { path: string; message: string }) => ({
      problem: `document ${i + 1}, ${first.path || "/"}: ${first.message}`,
    });
    const [shape] = validateOverrides(document);
    if (shape !== undefined) return wrong(shape);
    const view = document as OverridesView;
    if (nameOf(view.directory) !== nameOf(directory)) {
      return {
        problem: `document ${i + 1} is for ${nameOf(view.directory)}, and the flow's messages are of ${nameOf(directory)}: it would change nothing`,
      };
    }
    const registry = registries.find((known) => nameOf(known.directory) === nameOf(directory));
    if (registry !== undefined) {
      const ruled = overrides.reduce(applyOverrides, registry) as Registry;
      const [first] = checkOverrides(document, ruled);
      if (first !== undefined) return wrong(first);
    }
    overrides.push(view);
  }
  return { overrides };
}

/** An id as long as any message's, for the length of a name that holds it. */
const ANY_MESSAGE = "00000000-0000-4000-8000-000000000000";

/** The names of what goes to a partner hold the message id: as its settings ask, or as they must. */
const perMessage = (asked: unknown, shared: boolean): { fileNames?: "per-message" } =>
  asked === "per-message" || shared ? { fileNames: "per-message" } : {};

/** `D.96A` or `D96A`: the version and release of UNH (0052, 0054). */
function versionAndRelease(text: string): { version: string; release: string } | undefined {
  const match = /^([A-Z0-9]{1,3})\.?([0-9]{2}[A-Z])$/.exec(text);
  return match === null ? undefined : { version: match[1] as string, release: match[2] as string };
}

/**
 * The flow the pipeline runs, from its record: throws FlowNotConfigured, with what to fix, when
 * the record cannot run. `chosen` are the version ids a replay asked for, to check that each
 * exists. Production runs no draft: its versions were frozen by the promotion.
 */
export function flowOfRecord(
  record: FlowRecord,
  registries: readonly RegistryView[],
  chosen?: readonly string[],
): Flow {
  const problem = (text: string) => new FlowNotConfigured(`Flow ${record.id}: ${text}`);
  if (!record.enabled) {
    throw problem("it is disabled: enable it, then replay the message.");
  }
  if (record.syntax !== "edifact") {
    throw problem(`the worker runs EDIFACT flows, and this one is ${record.syntax}.`);
  }
  if (chosen !== undefined) {
    const found = new Set(record.mappings.map((mapping) => mapping.versionId));
    const missing = chosen.find((id) => !found.has(id));
    if (missing !== undefined) {
      throw problem(`mapping version ${missing}, chosen for this replay, does not exist.`);
    }
  }
  if (record.mappings.length === 0) throw problem("it has no mapping.");
  if (record.isProduction) {
    // The flow's own chain runs promoted versions only. A replay may run a retired one: a version
    // is retired, not deleted, to be replayed with (api.replay_message refuses a draft there).
    const draft = record.mappings.find((mapping) => mapping.status === "draft");
    if (draft !== undefined) {
      throw problem(
        `mapping "${draft.name}" version ${draft.version} is a draft, and ${record.environment} runs promoted versions only: promote the flow.`,
      );
    }
    const retired = record.mappings.find((mapping) => mapping.status !== "promoted");
    if (chosen === undefined && retired !== undefined) {
      throw problem(
        `mapping "${retired.name}" version ${retired.version} is ${retired.status}, and ${record.environment} runs promoted versions only: promote the flow with a promoted version.`,
      );
    }
  }
  const empty = record.mappings.find((stored) => !isObject(stored.document));
  if (empty !== undefined) {
    throw problem(`mapping "${empty.name}" version ${empty.version} has no document.`);
  }
  const mappings: FlowMapping[] = record.mappings.map((stored) => {
    // The fixtures stay with the api, which runs them before a promotion: the translator never
    // does, and they would go with every document mapped (a third of the reference mapping).
    const { fixtures: _fixtures, ...document } = stored.document;
    return {
      ...(document as unknown as Mapping),
      // The api's name and number, which the history records, whatever the document says.
      name: stored.name,
      version: stored.version,
      versionId: stored.versionId,
    };
  });
  if (record.direction === "inbound" || record.direction === "outbound") {
    const chain = chainProblem(record.direction, mappings);
    if (chain !== null) throw problem(chain);
  }
  const unh = versionAndRelease(record.messageVersion);
  if (unh === undefined) {
    throw problem(
      `its message version "${record.messageVersion}" is not a directory such as D.96A.`,
    );
  }
  const { settings } = record;
  const message = isObject(settings["message"]) ? settings["message"] : {};
  const agency = typeof message["agency"] === "string" ? message["agency"] : "UN";
  if (!isObject(settings["format"])) {
    throw problem("it has no ERP format (settings.format, contracts/erp-formats).");
  }
  let format: ErpFormat;
  try {
    format = erpFormat(settings["format"]);
  } catch (error) {
    const detail =
      error instanceof LayoutError && error.problems[0] !== undefined
        ? `${error.problems[0].path || "/"} ${error.problems[0].message}`
        : error instanceof Error
          ? error.message
          : String(error);
    throw problem(`its ERP format (settings.format) is not valid: ${detail}.`);
  }
  if (format.format === "einvoice") {
    // It writes the canonical invoice itself: what an ERP mapping gives is another document.
    const about = record.mappings[0]?.document["flow"] as
      | { canonical?: { documentType?: unknown } }
      | undefined;
    if (record.mappings.length > 1 || about?.canonical?.documentType !== "invoice") {
      throw problem(
        "an e-invoice format writes the canonical invoice itself: the flow has one mapping, from the partner's message to a canonical invoice.",
      );
    }
  }
  const endpoint = record.destinationEndpoint;
  if (endpoint === null) throw problem("it has no destination endpoint to deliver to.");
  const connectorsEndpoint = (name: string, what: string) => {
    if (!ENDPOINT_NAME.test(name)) {
      throw problem(
        `${what} "${name}" cannot name an endpoint of the connectors: lowercase letters, digits, dots, dashes and underscores, 63 at most.`,
      );
    }
    return name;
  };
  connectorsEndpoint(endpoint, "its destination endpoint");
  const { parties, problem: partiesProblem } = partiesOf(settings, record.environment);
  if (partiesProblem !== undefined) {
    throw problem(`its expected parties are not valid: ${partiesProblem}.`);
  }
  const rules = overridesOf(settings["overrides"], registries, { agency, ...unh });
  if (rules.problem !== undefined) {
    throw problem(
      `its partner overrides (settings.overrides, contracts/overrides) cannot be used: ${rules.problem}.`,
    );
  }
  const common = {
    id: record.id,
    registries,
    ...(rules.overrides.length === 0 ? {} : { overrides: rules.overrides }),
    mappings,
    endpoint,
    ...(parties === undefined ? {} : { parties }),
    ...(settings["acceptTests"] === true ? { acceptTests: true } : {}),
  };
  if (record.direction === "inbound") {
    let acknowledgements: InboundFlow["acknowledgements"];
    if (record.acknowledgement === "contrl") {
      const ack = isObject(settings["acknowledgements"]) ? settings["acknowledgements"] : {};
      if (typeof ack["endpoint"] !== "string") {
        throw problem(
          "it sends CONTRLs, and names no endpoint to send them to (settings.acknowledgements.endpoint).",
        );
      }
      acknowledgements = {
        endpoint: connectorsEndpoint(ack["endpoint"], "its acknowledgement endpoint"),
        ...perMessage(ack["fileNames"], record.acknowledgementsShared),
      };
    }
    const fileNames = settings["fileNames"];
    const outputName =
      format.format === "einvoice"
        ? "invoice.xml"
        : typeof settings["outputName"] === "string"
          ? settings["outputName"]
          : `output.${format.format}`;
    // The names its files would be delivered under, before any file of the partner is accepted
    // (#654): a name the connectors refuse would fail each message once its CONTRL is sent.
    for (const name of "files" in format ? format.files.map((file) => file.name) : [outputName]) {
      const delivered = fileNames === "as-configured" ? name : perMessageName(name, ANY_MESSAGE);
      const refused = deliveryNameProblem(delivered);
      if (refused !== undefined) throw problem(`${refused}.`);
    }
    return {
      ...common,
      direction: "inbound",
      message: { type: record.messageType, ...unh, agency },
      format,
      outputName,
      ...(fileNames === "per-message" || fileNames === "as-configured" ? { fileNames } : {}),
      ...(acknowledgements === undefined ? {} : { acknowledgements }),
    };
  }
  if (record.direction !== "outbound") throw problem(`its direction is ${record.direction}.`);
  const cannotRead = (why: string) =>
    problem(`its ERP format (settings.format) cannot read the files of an outbound flow: ${why}.`);
  if (format.format === "einvoice") throw cannotRead("einvoice is written only");
  const unreadable = whyNotReadable(format);
  if (unreadable !== undefined) throw cannotRead(unreadable);
  const envelope = settings["envelope"];
  const party = (value: unknown) => isObject(value) && typeof value["id"] === "string";
  if (
    !isObject(envelope) ||
    !isObject(envelope["syntax"]) ||
    typeof envelope["syntax"]["identifier"] !== "string" ||
    typeof envelope["syntax"]["version"] !== "number" ||
    !party(envelope["sender"]) ||
    !party(envelope["recipient"])
  ) {
    throw problem(
      "an outbound flow needs the envelope of its interchanges (settings.envelope: syntax with its identifier and version, sender and recipient with their id).",
    );
  }
  const { lineBreak, test: _environmentSays, ...rest } = envelope;
  if (lineBreak !== undefined && (typeof lineBreak !== "string" || !(lineBreak in LINE_BREAKS))) {
    throw problem("settings.envelope.lineBreak is lf, crlf or none.");
  }
  return {
    ...common,
    direction: "outbound",
    message: {
      type: record.messageType,
      ...unh,
      agency,
      ...(record.associationCode === "" ? {} : { associationCode: record.associationCode }),
    },
    format,
    ...perMessage(settings["fileNames"], record.destinationShared),
    envelope: {
      ...rest,
      ...(typeof lineBreak === "string" ? { lineBreak: LINE_BREAKS[lineBreak] } : {}),
    } as unknown as OutboundFlow["envelope"],
  };
}

/**
 * The directory a flow's messages are of must be one the worker has (#748): without it every message
 * would be tried for 50 minutes, and fail with an error of ours.
 */
function requireRegistry(flow: Flow, registries: readonly RegistryView[]): void {
  const { agency, version, release } = flow.message;
  const known = registries.some(
    ({ directory }) =>
      directory.agency === agency && directory.version === version && directory.release === release,
  );
  if (!known) {
    throw new FlowNotConfigured(
      `Flow ${flow.id}: the worker has no registry of the directory ${version}.${release} (${agency}), which its messages are checked with. Build it (docs/install.md), restart the worker, then replay the message.`,
    );
  }
}

type FlowRow = {
  id: string;
  environment: string;
  is_production: boolean;
  direction: string;
  syntax: string;
  message_type: string;
  message_version: string;
  association_code: string;
  acknowledgement: string;
  settings: Record<string, unknown> | null;
  enabled: boolean;
  destination_endpoint: string | null;
  mappings: StoredVersion[] | null;
  destination_shared: boolean;
  acknowledgements_shared: boolean;
};

/** The flow as api.worker_flow gives it, with a replay's versions instead of the flow's. */
export async function readFlow(
  client: SqlClient,
  id: string,
  mappingVersionIds?: readonly string[],
): Promise<FlowRecord | undefined> {
  if (!/^[1-9][0-9]{0,18}$/.test(id)) return undefined;
  const [row] = (
    await client.query<FlowRow>("SELECT * FROM api.worker_flow($1::bigint, $2::bigint[])", [
      id,
      mappingVersionIds === undefined ? null : [...mappingVersionIds],
    ])
  ).rows;
  if (row === undefined) return undefined;
  return {
    id: String(row.id),
    environment: row.environment,
    isProduction: row.is_production,
    direction: row.direction,
    syntax: row.syntax,
    messageType: row.message_type,
    messageVersion: row.message_version,
    associationCode: row.association_code,
    acknowledgement: row.acknowledgement,
    settings: row.settings ?? {},
    enabled: row.enabled,
    destinationEndpoint: row.destination_endpoint,
    mappings: row.mappings ?? [],
    destinationShared: row.destination_shared,
    acknowledgementsShared: row.acknowledgements_shared,
  };
}

type Cached =
  | { readonly at: number; readonly flow: Flow | undefined }
  | { readonly at: number; readonly error: FlowNotConfigured };

/**
 * The stored flows, kept in memory between messages. A change of configuration notifies the
 * workers (migration 0020), whose listener calls {@link invalidate}: a promotion takes effect at
 * the next step of a message, without a restart. An entry also expires after `maxAgeMs`, for a
 * notification lost while the listener reconnected. A flow read while a change commits is not
 * kept: the generation tells that a notification came in between. The jobs' transactions are READ
 * COMMITTED (@libredi/queue): a read sees every change committed before it. Consumers that miss
 * the same flow at once share one read.
 */
export class StoredFlows implements Flows {
  readonly #registries: readonly RegistryView[];
  readonly #maxAgeMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #read: typeof readFlow;
  readonly #cache = new Map<string, Cached>();
  readonly #reading = new Map<string, Promise<Cached>>();
  #generation = 0;

  constructor(
    registries: readonly RegistryView[],
    options: {
      maxAgeMs?: number;
      maxEntries?: number;
      now?: () => number;
      read?: typeof readFlow;
    } = {},
  ) {
    this.#registries = registries;
    this.#maxAgeMs = options.maxAgeMs ?? 60_000;
    this.#maxEntries = options.maxEntries ?? 500;
    this.#now = options.now ?? Date.now;
    this.#read = options.read ?? readFlow;
  }

  /** Forgets every flow: the configuration changed, or may have while no one listened. */
  invalidate(): void {
    this.#generation++;
    this.#cache.clear();
    this.#reading.clear();
  }

  /** How many flows are kept, for the tests. */
  get size(): number {
    return this.#cache.size;
  }

  async get(id: string, request?: FlowRequest): Promise<Flow | undefined> {
    if (request === undefined) {
      throw new Error("a stored flow is read on the connection of a job");
    }
    const chosen = request.mappingVersionIds;
    const key = chosen === undefined ? id : `${id}:${chosen.join(",")}`;
    const now = this.#now();
    const hit = this.#cache.get(key);
    const entry =
      hit !== undefined && now - hit.at < this.#maxAgeMs
        ? hit
        : await (this.#reading.get(key) ?? this.#load(key, id, request.client, chosen, now));
    if ("error" in entry) throw entry.error;
    return entry.flow;
  }

  /** Reads a flow, once for every consumer that asks at the same time, and keeps it. */
  #load(
    key: string,
    id: string,
    client: SqlClient,
    chosen: readonly string[] | undefined,
    now: number,
  ): Promise<Cached> {
    const generation = this.#generation;
    const reading = (async (): Promise<Cached> => {
      const record = await this.#read(client, id, chosen);
      let entry: Cached;
      try {
        const flow =
          record === undefined ? undefined : flowOfRecord(record, this.#registries, chosen);
        if (flow !== undefined) requireRegistry(flow, this.#registries);
        entry = { at: now, flow };
      } catch (error) {
        // What the record holds is a configuration to fix, whatever went wrong with it: a retry
        // would read the same.
        const refused =
          error instanceof FlowNotConfigured
            ? error
            : new FlowNotConfigured(
                `Flow ${id} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
              );
        entry = { at: now, error: refused };
      }
      if (generation === this.#generation) {
        this.#cache.delete(key);
        if (this.#cache.size >= this.#maxEntries) {
          const oldest = this.#cache.keys().next();
          if (oldest.done !== true) this.#cache.delete(oldest.value);
        }
        this.#cache.set(key, entry);
      }
      return entry;
    })();
    this.#reading.set(key, reading);
    const done = () => {
      if (this.#reading.get(key) === reading) this.#reading.delete(key);
    };
    reading.then(done, done);
    return reading;
  }
}

/** The registries of a folder: every .json file of contracts/registry in it. */
export async function loadRegistries(folder: string | undefined): Promise<RegistryView[]> {
  if (folder === undefined) return [];
  const names = (await readdir(folder))
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort();
  return Promise.all(
    names.map(
      async (name) => JSON.parse(await readFile(join(folder, name), "utf8")) as RegistryView,
    ),
  );
}
