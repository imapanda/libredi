import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ApiError, createApiClient, isTemporary, type LibrediApi } from "@libredi/api-client";
import { documentSha256 } from "@libredi/mapping/digest";
import { parse } from "yaml";
import { checkApiAddress } from "./api-address.ts";
import { type CliContext, EXIT } from "./context.ts";
import { loadFlow } from "./flow.ts";
import { mappingVersions } from "./mapping-versions.ts";
import { plain, reason } from "./plain.ts";

/*
 * `libredi flow import`: a flow file (contracts/flow, as examples/flows has them) into the
 * configuration of a test environment, through the api, so that the worker runs it (#452). The
 * worker runs only the flows the api stores; the files are a way to write them, checked as
 * `libredi convert` checks them, then imported, then promoted to production in the console.
 */

export const FLOW_USAGE = `Usage: libredi flow import <flow.yaml> --api <url> --partner <name> --destination <endpoint>
          [--environment <key>] [--source <endpoint>] [--acknowledgements <endpoint>] [--json]

Imports a flow file (contracts/flow), its mappings and its ERP format into the configuration of
an environment, through the api: the worker runs the flows the api stores, not files.

  - each mapping is found by its name, or created; its document becomes a new version unless the
    latest version that has the same document is reused;
  - the flow of the same partner, direction and message is updated, or created, with the ERP
    format and the envelope in its settings and the versions in its chain. The file and the
    options are what the flow becomes: its settings, endpoints and acknowledgement are replaced,
    but for the settings a flow file cannot hold (acceptTests, fileNames), which stay.

Options:
  --api <url>                 The api, such as http://localhost:8080 or https://edi.example.com/api:
                              over https, or http to this machine.
  --allow-http                Send the token over http to another machine: on a network you trust
                              only.
  --environment <key>         A test environment (default test): production is reached by
                              promotion only, in the console or the api.
  --partner <name>            The partner of the flow, by name or id: it must exist.
  --destination <endpoint>    Where the worker delivers: the ERP's endpoint for an inbound flow,
                              the partner's for an outbound one, by name or id.
  --source <endpoint>         Where the files come from, by name or id.
  --acknowledgements <endpoint>
                              Inbound: send the CONTRLs the partner asks for to this endpoint.
  --json                      Write what was done as JSON.

The token is read from LIBREDI_API_TOKEN: a token of the admin role for the environment.

Exit status: 0 when the flow is imported, 1 when the api refuses it or the partner or an endpoint
does not exist, 2 on a usage error, 3 when the flow cannot be read, 4 on another failure.
`;

/** A flow file as the api stores a flow: its columns, its settings, its mapping documents. */
export interface FlowImport {
  readonly name: string;
  readonly direction: "inbound" | "outbound";
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly mappings: readonly {
    readonly name: string;
    readonly document: Readonly<Record<string, unknown>>;
  }[];
  /** What the flow file has that is probably a mistake: see Flow. */
  readonly warnings: readonly string[];
}

/**
 * Reads a flow file, checked as `libredi convert` checks it, as the api stores a flow: the ERP
 * format as a document in `settings.format`, the envelope in `settings.envelope`, the agency of
 * UNH in `settings.message`, and the file name of a JSON or XML format in `settings.outputName`
 * (contracts/flow, "In the database"). The envelope's `test` stays in the file, for
 * `libredi convert`: on the platform, the environment says what is a test (#604).
 */
export async function readFlowImport(path: string): Promise<FlowImport> {
  const flow = await loadFlow(path);
  const folder = dirname(path);
  const file = parse(await readFile(path, "utf8")) as {
    format: string;
    mappings: string[];
    message?: { agency?: string };
    envelope?: Record<string, unknown>;
    parties?: Record<string, unknown>;
  };
  const format = parse(await readFile(resolve(folder, file.format), "utf8")) as Record<
    string,
    unknown
  >;
  const { test: _forConvert, ...envelope } = file.envelope ?? {};
  const mappings = flow.mappings.map((document) => ({
    name: document.name,
    document: document as unknown as Record<string, unknown>,
  }));
  return {
    name: flow.name,
    direction: flow.direction,
    messageType: flow.message.type,
    messageVersion: `${flow.message.version}.${flow.message.release}`,
    associationCode: flow.message.associationCode ?? "",
    settings: {
      format,
      ...(file.envelope === undefined ? {} : { envelope }),
      ...(file.message?.agency === undefined ? {} : { message: { agency: file.message.agency } }),
      ...(format["format"] === "json" || format["format"] === "xml"
        ? { outputName: flow.outputName }
        : {}),
      ...(file.parties === undefined ? {} : { parties: file.parties }),
      ...(flow.overrides.length === 0
        ? {}
        : { overrides: flow.overrides.map(({ overrides }) => overrides) }),
    },
    mappings,
    warnings: flow.warnings,
  };
}

/**
 * A document as written, to tell two apart: the order of the fields of a mapping is the order of
 * its output (#533), so a file whose fields only moved is a new version. The api gives the versions
 * as written (migration 0033); one stored before it comes in jsonb's order, and its file, imported
 * again, makes a new version once.
 */
const asWritten = (value: unknown): string => JSON.stringify(value);

/**
 * The newest version of a mapping that holds this document as written, if any. The list gives no
 * document: only those of the same SHA-256, which are the same but for the order of their fields,
 * are read. A retired version is kept for replays, not chained again: the same document gets a new
 * one.
 */
async function sameVersion(
  api: LibrediApi,
  mappingId: string,
  document: unknown,
): Promise<{ readonly version: number } | undefined> {
  const sha256 = documentSha256(document);
  for await (const known of mappingVersions(api, mappingId)) {
    if (known.status === "retired" || known.sha256 !== sha256) continue;
    const version = await api.getMappingVersion({
      params: { id: mappingId, version: String(known.version) },
    });
    if (asWritten(version.document) === asWritten(document)) return version;
  }
  return undefined;
}

/** Something the configuration lacks for the import: the partner or an endpoint. */
export class ImportRefused extends Error {}

export interface ImportOptions {
  readonly environment: string;
  readonly partner: string;
  readonly destination: string;
  readonly source?: string | undefined;
  readonly acknowledgements?: string | undefined;
}

/**
 * The settings that a flow file and the options of the import write. The others are the operator's,
 * set through the api: an import that dropped them would change what production takes or sends at
 * the next promotion, and nothing in test would show it.
 */
const WRITTEN = [
  "format",
  "envelope",
  "message",
  "outputName",
  "parties",
  "overrides",
  "acknowledgements",
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface ImportResult {
  /** The settings the flow had that a flow file cannot hold: they stay. */
  readonly kept: readonly string[];
  readonly flow: { readonly id: string; readonly name: string; readonly created: boolean };
  readonly mappings: readonly {
    readonly mappingId: string;
    readonly name: string;
    readonly version: number;
    readonly created: boolean;
  }[];
}

/** Imports a flow read by {@link readFlowImport} into an environment, through the api. */
export async function importFlow(
  api: LibrediApi,
  flow: FlowImport,
  options: ImportOptions,
): Promise<ImportResult> {
  const { environment } = options;
  const params = { environment };
  const partners = (await api.listPartners({ params })).items;
  const partner = partners.find((p) => p.id === options.partner || p.name === options.partner);
  if (partner === undefined) {
    throw new ImportRefused(
      `${environment} has no partner "${options.partner}": create it first (console or api).`,
    );
  }
  const endpoints = (await api.listEndpoints({ params })).items;
  const endpoint = (wanted: string | undefined, what: string) => {
    if (wanted === undefined) return undefined;
    const found = endpoints.find((e) => e.id === wanted || e.name === wanted);
    if (found === undefined) {
      throw new ImportRefused(
        `${environment} has no endpoint "${wanted}" (${what}): create it first (console or api).`,
      );
    }
    return found;
  };
  const destination = endpoint(options.destination, "--destination") as { id: string };
  const source = endpoint(options.source, "--source");
  const acknowledgements = endpoint(options.acknowledgements, "--acknowledgements");

  const known = (await api.listMappings()).items;
  const chain: ImportResult["mappings"][number][] = [];
  for (const { name, document } of flow.mappings) {
    let mapping = known.find((m) => m.name === name);
    if (mapping === undefined) mapping = await api.createMapping({ body: { name } });
    const same = await sameVersion(api, mapping.id, document);
    const version =
      same ??
      (await api.createMappingVersion({
        params: { id: mapping.id },
        body: { document: document as Record<string, unknown> },
      }));
    chain.push({
      mappingId: mapping.id,
      name,
      version: version.version,
      created: same === undefined,
    });
  }

  // One flow handles a message of a partner in an environment: the same is updated.
  const existing = (await api.listFlows({ params })).items.find(
    (f) =>
      f.partnerId === partner.id &&
      f.direction === flow.direction &&
      f.messageType === flow.messageType &&
      f.messageVersion === flow.messageVersion &&
      f.associationCode === flow.associationCode,
  );
  const before: Readonly<Record<string, unknown>> = existing?.settings ?? {};
  const kept = Object.fromEntries(Object.entries(before).filter(([key]) => !WRITTEN.includes(key)));
  const answers = isObject(before["acknowledgements"]) ? before["acknowledgements"] : {};
  const settings = {
    ...kept,
    ...flow.settings,
    ...(acknowledgements === undefined
      ? {}
      : { acknowledgements: { ...answers, endpoint: acknowledgements.name } }),
  };
  const fields = {
    name: flow.name,
    sourceEndpointId: source?.id ?? null,
    destinationEndpointId: destination.id,
    acknowledgement: acknowledgements === undefined ? ("none" as const) : ("contrl" as const),
    settings,
    mappings: chain.map((m) => ({ mappingId: m.mappingId, version: m.version })),
  };
  const saved =
    existing === undefined
      ? await api.createFlow({
          params,
          body: {
            ...fields,
            partnerId: partner.id,
            direction: flow.direction,
            messageType: flow.messageType,
            messageVersion: flow.messageVersion,
            associationCode: flow.associationCode,
          } as Parameters<LibrediApi["createFlow"]>[0]["body"],
        })
      : await api.updateFlow({
          params: { environment, id: existing.id },
          body: fields as Parameters<LibrediApi["updateFlow"]>[0]["body"],
        });
  return {
    flow: { id: saved.id, name: saved.name, created: existing === undefined },
    mappings: chain,
    kept: Object.keys(kept),
  };
}

/** `libredi flow <subcommand>`: `import` only, for now. */
export async function flowCommand(
  argv: readonly string[],
  context: CliContext,
  client: (options: { baseUrl: string; token: string }) => LibrediApi = createApiClient,
): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (subcommand === "-h" || subcommand === "--help" || subcommand === "help") {
    await context.stdout(FLOW_USAGE);
    return EXIT.ok;
  }
  if (subcommand !== "import") {
    context.stderr(
      `libredi flow: ${subcommand === undefined ? "a subcommand is needed" : `unknown subcommand "${plain(subcommand)}"`}\n\n${FLOW_USAGE}`,
    );
    return EXIT.usage;
  }
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: {
        api: { type: "string" },
        environment: { type: "string", default: "test" },
        partner: { type: "string" },
        destination: { type: "string" },
        source: { type: "string" },
        acknowledgements: { type: "string" },
        json: { type: "boolean", default: false },
        "allow-http": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    context.stderr(`libredi flow import: ${plain(reason(error))}\n\n${FLOW_USAGE}`);
    return EXIT.usage;
  }
  if (values["help"] === true) {
    await context.stdout(FLOW_USAGE);
    return EXIT.ok;
  }
  const missing = ["api", "partner", "destination"].filter((name) => values[name] === undefined);
  if (positionals.length !== 1 || missing.length > 0) {
    context.stderr(
      `libredi flow import: ${positionals.length !== 1 ? "one flow file is needed" : `--${missing.join(", --")} is needed`}\n\n${FLOW_USAGE}`,
    );
    return EXIT.usage;
  }
  try {
    checkApiAddress(values["api"] as string, values["allow-http"] === true);
  } catch (error) {
    context.stderr(`libredi flow import: ${plain(reason(error))}\n\n${FLOW_USAGE}`);
    return EXIT.usage;
  }
  const token = context.env["LIBREDI_API_TOKEN"];
  if (token === undefined || token === "") {
    context.stderr("libredi flow import: LIBREDI_API_TOKEN is needed: an admin token of the api\n");
    return EXIT.usage;
  }
  const path = resolve(context.cwd ?? process.cwd(), positionals[0] as string);
  let flow: FlowImport;
  try {
    flow = await readFlowImport(path);
  } catch (error) {
    context.stderr(`libredi flow import: ${plain(reason(error))}\n`);
    return EXIT.unreadable;
  }
  for (const warning of flow.warnings) {
    context.stderr(`libredi flow import: warning: ${plain(warning)}\n`);
  }
  const baseUrl = (values["api"] as string).replace(/\/+$/, "");
  try {
    const result = await importFlow(client({ baseUrl, token }), flow, {
      environment: values["environment"] as string,
      partner: values["partner"] as string,
      destination: values["destination"] as string,
      source: values["source"] as string | undefined,
      acknowledgements: values["acknowledgements"] as string | undefined,
    });
    if (values["json"] === true) {
      await context.stdout(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const lines = [
        `Flow ${result.flow.id} "${result.flow.name}" ${result.flow.created ? "created" : "updated"} in ${values["environment"] as string}.`,
        ...result.mappings.map(
          (m) =>
            `  ${m.name}: version ${m.version} (${m.created ? "new version" : "same document as this version"})`,
        ),
        ...(result.kept.length === 0
          ? []
          : [`  settings kept, which a flow file cannot hold: ${result.kept.join(", ")}`]),
      ];
      await context.stdout(`${lines.map(plain).join("\n")}\n`);
    }
    return EXIT.ok;
  } catch (error) {
    if (error instanceof ImportRefused) {
      context.stderr(`libredi flow import: ${plain(error.message)}\n`);
      return EXIT.invalid;
    }
    if (isTemporary(error)) {
      // Nothing is wrong with the flow: what was written stays, and the same import goes on from
      // there (a mapping version that is there already is used again).
      context.stderr(
        `libredi flow import: the api cannot take it now: ${plain(reason(error))}\nRun the same command again once it can: what is already imported is not imported twice.\n`,
      );
      return EXIT.failed;
    }
    if (error instanceof ApiError && error.status !== 0) {
      context.stderr(`libredi flow import: the api refused it: ${plain(error.message)}\n`);
      return EXIT.invalid;
    }
    context.stderr(`libredi flow import: ${plain(reason(error))}\n`);
    return EXIT.failed;
  }
}
