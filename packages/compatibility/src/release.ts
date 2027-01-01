import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cli, type Ran } from "@libredi/cli/testing";
import { fixtureProblems } from "@libredi/contracts/fixtures";
import { compileMapping, diffJson, type Mapping } from "@libredi/mapping";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";
import type { Break } from "./accepted.ts";
import { type Tree, workingTree } from "./baseline.ts";

/*
 * Runs the files of a release on the code of today: its example flows, their mappings and formats,
 * which are what a user's own files look like. They must load, and give what they gave. They go
 * through the `libredi` program, with the options the release had: a script of a user does the same.
 */

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface MappingFile extends Mapping {
  readonly fixtures: readonly { name: string; input: unknown; expected: unknown }[];
}

/** The files of a release of one kind: none would mean that they are looked for in the wrong place. */
function filesOf(tree: Tree, kind: RegExp): string[] {
  const files = tree.paths.filter((path) => kind.test(path));
  if (files.length === 0) throw new Error(`${tree.name} has no file ${kind.source}`);
  return files;
}

/** Each mapping of the release gives, on its own fixtures, what they expect. */
export async function mappingBreaks(tree: Tree): Promise<Break[]> {
  const breaks: Break[] = [];
  for (const path of filesOf(tree, /\.mapping\.yaml$/)) {
    const ran = await cli(["test", `${tree.folder}${path}`]);
    if (ran.status === 0) continue;
    if (ran.status !== 1) {
      breaks.push({ what: `${path}: is refused`, how: `libredi test: ${ran.err}` });
      continue;
    }
    // Some fixture fails: which, and how, without reading the text written for a person.
    const mapping = parse(tree.text(path)) as MappingFile;
    const compiled = compileMapping(mapping);
    const problems = fixtureProblems(mapping);
    const known = breaks.length;
    for (const { name, input, expected } of mapping.fixtures) {
      const what = `${path}: fixture "${name}"`;
      try {
        const [difference] = diffJson(expected, await compiled.run(input));
        if (difference !== undefined) {
          breaks.push({ what: `${what}: gives another output`, how: JSON.stringify(difference) });
        }
      } catch (error) {
        breaks.push({ what: `${what}: fails`, how: said(error) });
      }
      const problem = problems.get(name);
      if (problem !== undefined) breaks.push({ what: `${what}: is not valid`, how: problem });
    }
    if (breaks.length === known) breaks.push({ what: `${path}: fails`, how: ran.out });
  }
  return breaks;
}

interface FlowFile {
  readonly fixtures: readonly {
    readonly name: string;
    /** Inbound, the EDIFACT file; outbound, the files of the ERP by the name the format gives. */
    readonly input: string | Readonly<Record<string, string>>;
    readonly expected: string | Readonly<Record<string, string>>;
    readonly reference?: string;
    readonly preparedAt?: string;
  }[];
}

export const flowsOf = (tree: Tree): string[] =>
  filesOf(tree, /^examples\/flows\/[^/]+\/flow\.yaml$/);

/**
 * Each flow of the release converts its fixtures to the same files, byte for byte. `registries` is a
 * folder of registries, `work` one to write in.
 */
export async function flowBreaks(tree: Tree, registries: string, work: string): Promise<Break[]> {
  const breaks: Break[] = [];
  for (const path of flowsOf(tree)) {
    const at = (file: string) => readFile(join(tree.folder, dirname(path), file));
    const { fixtures } = parse(tree.text(path)) as FlowFile;
    if (fixtures.length === 0) throw new Error(`${path} has no fixture to convert`);
    for (const [i, fixture] of fixtures.entries()) {
      const what = `${path}: fixture "${fixture.name}"`;
      const folder = join(work, dirname(path), String(i));
      await mkdir(join(folder, "in"), { recursive: true });
      await mkdir(join(folder, "out"));

      const inputs =
        typeof fixture.input === "string" ? { "input.edi": fixture.input } : fixture.input;
      const files: string[] = [];
      for (const [name, file] of Object.entries(inputs)) {
        files.push(join(folder, "in", name));
        await writeFile(files.at(-1) as string, await at(file));
      }
      const expected = new Map<string, Buffer>();
      const { expected: output } = fixture;
      const outputs = typeof output === "string" ? { "output.edi": output } : output;
      for (const [name, file] of Object.entries(outputs)) expected.set(name, await at(file));

      // One file goes to standard output; several, to a folder, under the names of the format.
      const several = expected.size > 1;
      const ran: Ran = await cli([
        "convert",
        ...files,
        ...["--flow", `${tree.folder}${path}`, "--registry", registries],
        ...(fixture.reference === undefined ? [] : ["--reference", fixture.reference]),
        ...(fixture.preparedAt === undefined ? [] : ["--prepared-at", fixture.preparedAt]),
        ...(several ? ["--output", join(folder, "out")] : []),
      ]);
      if (ran.status !== 0) {
        breaks.push({ what: `${what}: fails`, how: `libredi convert (${ran.status}): ${ran.err}` });
        continue;
      }
      const given = new Map<string, Buffer>();
      if (several) {
        for (const name of await readdir(join(folder, "out"))) {
          given.set(name, await readFile(join(folder, "out", name)));
        }
      } else {
        given.set([...expected.keys()][0] as string, Buffer.from(ran.bytes));
      }
      const other = [...new Set([...expected.keys(), ...given.keys()])].filter(
        (name) =>
          given.get(name) === undefined || !expected.get(name)?.equals(given.get(name) as Buffer),
      );
      if (other.length > 0) {
        const how = other.map(
          (name) => `${name}: ${given.get(name)?.toString("latin1") ?? "none"}`,
        );
        breaks.push({ what: `${what}: gives other files`, how: how.join("\n  ") });
      }
    }
  }
  return breaks;
}

interface ExpectedSample {
  readonly expectedErrors?: readonly { readonly code: string }[];
}

/** Each EDIFACT sample of the release is as valid as it was, with the same errors. */
export async function sampleBreaks(tree: Tree, registries: string): Promise<Break[]> {
  const breaks: Break[] = [];
  for (const path of filesOf(tree, /^samples\/edifact\/.*\.edi$/)) {
    const sample = JSON.parse(
      tree.text(path.replace(/\.edi$/, ".expected.json")),
    ) as ExpectedSample;
    const expected = (sample.expectedErrors ?? []).map(({ code }) => code);
    const file = `${tree.folder}${path}`;
    const ran = await cli(["inspect", file, "--json", "--registry", registries]);
    if (ran.status > 1) {
      breaks.push({
        what: `${path}: is not read`,
        how: `libredi inspect (${ran.status}): ${ran.err}`,
      });
      continue;
    }
    const report = JSON.parse(ran.out) as { issues: { code: string; severity: string }[] };
    const errors = report.issues.filter(({ severity }) => severity === "error");
    const given = errors.map(({ code }) => code);
    if (String(given) !== String(expected)) {
      const words = (codes: string[]) => codes.join(", ") || "no error";
      breaks.push({ what: `${path}: gives ${words(given)}, not ${words(expected)}` });
    }
  }
  return breaks;
}

/**
 * What an example of contracts/ must follow, by its name: `jobs/examples/x.json` the schema `jobs/x`.
 * The example of a job is the whole job: its payload follows the schema, and the rest the envelope.
 */
function checksOf(path: string, document: unknown): (readonly [schema: string, value: unknown])[] {
  const [, folder = "", name = ""] = /^(.*)\/examples\/(.*)\.json$/.exec(path) ?? [];
  const special: Record<string, string> = {
    "endpoint-alert-event": "alert-event",
    "fictitious-retailer.overrides": "overrides",
    "fictitious-registry": "registry",
  };
  const schema = `${folder}/${special[name] ?? name}.schema.json`;
  const payload = (document as { payload?: unknown }).payload;
  return payload === undefined || name === "job-envelope"
    ? [[schema, document]]
    : [
        [schema, payload],
        [`${folder}/job-envelope.schema.json`, document],
      ];
}

/** Each document that the contracts of the release give as an example is still a valid one. */
export function exampleBreaks(tree: Tree, now: Tree = workingTree()): Break[] {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  // The canonical schemas refer to each other by relative path, and to no other.
  for (const path of now.paths.filter((one) => one.endsWith("/common.schema.json"))) {
    ajv.addSchema(JSON.parse(now.text(path)) as object);
  }
  const validators = new Map<string, ValidateFunction>();
  const breaks: Break[] = [];
  for (const path of filesOf(tree, /^contracts\/.*\/examples\/[^/]+\.json$/)) {
    for (const [schema, value] of checksOf(path, JSON.parse(tree.text(path)))) {
      if (!now.has(schema)) {
        breaks.push({ what: `${path}: has no schema`, how: `no ${schema}` });
        continue;
      }
      const validate =
        validators.get(schema) ?? ajv.compile(JSON.parse(now.text(schema)) as object);
      validators.set(schema, validate);
      if (!validate(value)) {
        breaks.push({ what: `${path}: is no longer valid`, how: ajv.errorsText(validate.errors) });
      }
    }
  }
  return breaks;
}
