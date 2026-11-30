import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  buildFlow,
  type Flow,
  type FlowDefinition,
  FlowError,
  schemaProblem,
} from "@libredi/flows";
import { parse } from "yaml";
import { reason } from "./plain.ts";

/*
 * A flow file (contracts/flow): it names its mappings and its format by path. This reads them and
 * hands the documents to buildFlow of @libredi/flows, which checks that they fit together.
 */

export { FlowError } from "@libredi/flows";

/** A flow read from files, with the folder the paths of its fixtures are relative to. */
export type LoadedFlow = Flow & { readonly folder: string };

/** A flow file as contracts/flow/flow.schema.json describes it. */
interface FlowFile extends FlowDefinition {
  readonly mappings: readonly string[];
  readonly format: string;
}

async function readYaml(path: string, what: string, name: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new FlowError(`cannot read ${what} ${basename(path)}: ${reason(error)}`);
  }
  try {
    return parse(text);
  } catch (error) {
    throw new FlowError(`${name} is not valid YAML: ${reason(error)}`);
  }
}

/** Reads a flow file and the mappings and format it names, and checks that they fit together. */
export async function loadFlow(path: string): Promise<LoadedFlow> {
  const folder = dirname(path);
  const document = await readYaml(path, "flow", basename(path));
  const problem = schemaProblem("flow", document);
  if (problem !== null) throw new FlowError(`not a valid flow: ${problem}`);
  const flow = document as FlowFile;
  const mappings = [];
  for (const file of flow.mappings) {
    mappings.push({ name: file, document: await readYaml(resolve(folder, file), "mapping", file) });
  }
  const format = {
    name: flow.format,
    document: await readYaml(resolve(folder, flow.format), "format", flow.format),
  };
  return { ...buildFlow(flow, mappings, format), folder };
}
