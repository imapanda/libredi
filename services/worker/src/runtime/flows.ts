import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RegistryView } from "@libredi/edifact";
import {
  loadCsvFormat,
  loadFixedWidthFormat,
  loadJsonFormat,
  loadXmlFormat,
} from "@libredi/erp-formats";
import { parse } from "yaml";
import type { ErpFormat, Flow, Flows, InboundFlow, OutboundFlow } from "../pipeline/ports.ts";

/*
 * Flows read from a folder, one subfolder each, as `libredi convert` reads them (flow.yaml, its
 * mappings and its ERP format; examples/flows), with a `deliver.yaml` for what only the worker
 * needs: the outbound endpoint of the connectors that receives what the flow writes, and for an
 * inbound flow the endpoint its CONTRLs go back to.
 *
 *   endpoint: erp-orders
 *   acknowledgements: { endpoint: distributor-sftp }
 *
 * The flows come from the configuration until the api serves them (#82): the database names a
 * flow by its id, which LIBREDI_FLOW_FOLDERS maps to a folder.
 */

export class FlowConfigError extends Error {
  override readonly name = "FlowConfigError";
}

const yaml = async (path: string) => parse(await readFile(path, "utf8")) as Record<string, unknown>;

function format(config: Record<string, unknown>): ErpFormat {
  switch (config["format"]) {
    case "csv":
      return loadCsvFormat(config) as ErpFormat;
    case "fixed-width":
      return loadFixedWidthFormat(config) as ErpFormat;
    case "json":
      return loadJsonFormat(config) as ErpFormat;
    case "xml":
      return loadXmlFormat(config) as ErpFormat;
    default:
      throw new FlowConfigError(`unknown ERP format ${String(config["format"])}`);
  }
}

const LINE_BREAKS: Record<string, string> = { none: "", lf: "\n", crlf: "\r\n" };

export async function loadFlow(
  folder: string,
  id: string,
  registries: readonly RegistryView[],
): Promise<Flow> {
  const settings = await yaml(join(folder, "flow.yaml"));
  const deliver = await yaml(join(folder, "deliver.yaml")).catch(() => {
    throw new FlowConfigError(
      `${folder}: deliver.yaml is missing (the endpoint of the connectors)`,
    );
  });
  const mappings = await Promise.all(
    ((settings["mappings"] as string[] | undefined) ?? []).map(
      async (file) =>
        (await yaml(join(folder, file))) as unknown as InboundFlow["mappings"][number],
    ),
  );
  if (mappings.length === 0) throw new FlowConfigError(`${folder}: the flow has no mapping`);
  const settingsOf = (mapping: unknown) =>
    (
      mapping as {
        flow?: {
          direction?: string;
          message?: { syntax?: string; type?: string; version?: string };
        };
      }
    ).flow;
  // The partner's mapping is the one on the EDIFACT side: its direction is the flow's. An ERP
  // mapping of an outbound flow reads ERP files into canonical documents, and says "inbound".
  const edifact = settingsOf(
    mappings.find((mapping) => settingsOf(mapping)?.message?.syntax === "edifact"),
  );
  if (edifact === undefined)
    throw new FlowConfigError(`${folder}: no mapping of the flow is on the EDIFACT side`);
  const direction = edifact.direction === "outbound" ? "outbound" : "inbound";
  const [version = "D", release = ""] = (edifact?.message?.version ?? "").split(".");
  const message = {
    type: edifact?.message?.type ?? "",
    version,
    release,
    agency: "UN",
    ...((settings["message"] as Record<string, string> | undefined) ?? {}),
  };
  const erp = format(await yaml(join(folder, settings["format"] as string)));
  const endpoint = deliver["endpoint"];
  if (typeof endpoint !== "string")
    throw new FlowConfigError(`${folder}/deliver.yaml: endpoint is missing`);
  if (direction === "inbound") {
    const ack = deliver["acknowledgements"] as { endpoint?: string } | undefined;
    return {
      direction,
      id,
      message,
      registries,
      mappings,
      format: erp,
      outputName: (settings["outputName"] as string | undefined) ?? "output",
      endpoint,
      ...(ack?.endpoint === undefined ? {} : { acknowledgements: { endpoint: ack.endpoint } }),
    };
  }
  if (erp.format !== "csv" && erp.format !== "fixed-width") {
    throw new FlowConfigError(`${folder}: an outbound flow reads CSV or fixed-width files`);
  }
  const { lineBreak, ...envelope } =
    (settings["envelope"] as Record<string, unknown> | undefined) ?? {};
  return {
    direction,
    id,
    message,
    registries,
    mappings,
    format: erp,
    envelope: {
      ...envelope,
      ...(lineBreak === undefined ? {} : { lineBreak: LINE_BREAKS[lineBreak as string] ?? "" }),
    } as unknown as OutboundFlow["envelope"],
    endpoint,
  };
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

/**
 * The flows of the folder, read once at start: by folder name, and by the database ids that
 * LIBREDI_FLOW_FOLDERS gives them.
 */
export async function folderFlows(
  root: string,
  aliases: ReadonlyMap<string, string>,
  registries: readonly RegistryView[],
): Promise<Flows & { readonly ids: readonly string[] }> {
  const flows = new Map<string, Flow>();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory())
      flows.set(entry.name, await loadFlow(join(root, entry.name), entry.name, registries));
  }
  for (const [id, folder] of aliases) {
    const flow = flows.get(folder);
    if (flow === undefined)
      throw new FlowConfigError(`LIBREDI_FLOW_FOLDERS: no flow folder ${folder}`);
    flows.set(id, { ...flow, id });
  }
  return { ids: [...flows.keys()], get: async (id) => flows.get(id) };
}
