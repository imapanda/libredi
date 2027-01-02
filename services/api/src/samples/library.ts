import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { applyOverrides, type OverridesView, type RegistryView } from "@libredi/edifact";
import {
  checkOverrides,
  checkRegistry,
  type Overrides,
  type Problem,
  type Registry,
  validateOverrides,
  validateRegistry,
} from "@libredi/registry";

/**
 * What samples are validated against: the registries (contracts/registry) and the partner
 * overrides (contracts/overrides) the deployment configures. Without a registry, only the file
 * and its envelopes are checked.
 */
export interface SampleLibrary {
  readonly registries: readonly RegistryView[];
  /** Overrides by name: the `name` of the document, or its file name without `.json`. */
  readonly overrides: ReadonlyMap<string, OverridesView>;
  /** Why what the deployment configures cannot be used: no sample is then checked at all. */
  readonly problem?: string;
}

export const EMPTY_LIBRARY: SampleLibrary = { registries: [], overrides: new Map() };

const describe = (problems: readonly Problem[]) =>
  problems
    .slice(0, 3)
    .map((problem) => `${problem.path === "" ? "/" : problem.path} ${problem.message}`)
    .join("; ");

const key = ({ directory }: { directory: { agency: string; version: string; release: string } }) =>
  `${directory.agency} ${directory.version} ${directory.release}`;

async function jsonFiles(folder: string): Promise<{ name: string; document: unknown }[]> {
  // As the worker reads the same folder: a hidden file is one that is being written.
  const names = (await readdir(folder))
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort();
  const files = [];
  for (const name of names) {
    const text = await readFile(join(folder, name), "utf8");
    try {
      files.push({ name, document: JSON.parse(text) as unknown });
    } catch {
      throw new Error(`${name} is not JSON.`);
    }
  }
  return files;
}

/**
 * Reads LIBREDI_REGISTRY_DIR and LIBREDI_OVERRIDES_DIR (folders of `.json` files), each optional,
 * and checks every document as `libredi validate` does: a registry against contracts/registry and
 * its own rules, a document of overrides against contracts/overrides and the registry of its
 * directory. A document that does not pass is refused with the rest, saying which and why: a sample
 * checked against half a configuration would mislead.
 */
export async function readSampleLibrary(env: NodeJS.ProcessEnv): Promise<SampleLibrary> {
  const registryDir = env["LIBREDI_REGISTRY_DIR"] ?? "";
  const overridesDir = env["LIBREDI_OVERRIDES_DIR"] ?? "";
  const registries = new Map<string, Registry>();
  if (registryDir !== "") {
    for (const { name, document } of await jsonFiles(registryDir)) {
      const shape = validateRegistry(document);
      if (shape.length > 0) throw new Error(`registry ${name}: ${describe(shape)}`);
      const references = checkRegistry(document as Registry);
      if (references.length > 0) throw new Error(`registry ${name}: ${describe(references)}`);
      const registry = document as Registry;
      if (registries.has(key(registry))) {
        throw new Error(`registry ${name}: another file is already the registry of its directory`);
      }
      registries.set(key(registry), registry);
    }
  }
  const overrides = new Map<string, OverridesView>();
  if (overridesDir !== "") {
    for (const { name, document } of await jsonFiles(overridesDir)) {
      const shape = validateOverrides(document);
      if (shape.length > 0) throw new Error(`overrides ${name}: ${describe(shape)}`);
      const doc = document as Overrides;
      const registry = registries.get(key(doc));
      if (registry !== undefined) {
        const references = checkOverrides(doc, registry);
        if (references.length > 0) throw new Error(`overrides ${name}: ${describe(references)}`);
        // Applied once here so that a broken rule shows at start-up, not on the first sample.
        applyOverrides(registry, doc);
      }
      const called = doc.name ?? basename(name, ".json");
      if (overrides.has(called)) throw new Error(`overrides ${name}: the name ${called} is taken`);
      overrides.set(called, doc);
    }
  }
  return { registries: [...registries.values()], overrides };
}

/**
 * {@link readSampleLibrary}, for the start of the api: a folder that cannot be used stops the check
 * of the samples, not the api, which takes the partners' files. `report` gets the reason, and so
 * does whoever asks for a check.
 */
export async function loadSampleLibrary(
  env: NodeJS.ProcessEnv,
  report: (problem: string) => void,
): Promise<SampleLibrary> {
  try {
    return await readSampleLibrary(env);
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    report(problem);
    return { ...EMPTY_LIBRARY, problem };
  }
}
