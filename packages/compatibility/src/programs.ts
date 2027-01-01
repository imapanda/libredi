import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { compareSchemas } from "./json-schema.ts";
import { type Schema, SchemaSet } from "./schema.ts";

/*
 * What only running a version shows: the tools of its two MCP servers, with the schema of their
 * input; the commands of the `libredi` program, with their options and exit statuses; and what
 * `libredi inspect --json` and `libredi compare --json` write of a few files. Taken once from a checkout of the release
 * (capture.ts), kept in generated/programs.json, and taken again from this one by the tests.
 */

export interface Tool {
  readonly inputSchema: Schema;
  readonly outputSchema?: Schema;
}
export interface Command {
  readonly options: readonly string[];
  readonly statuses: readonly string[];
}
export interface Programs {
  /** The tools of the remote server (services/mcp) and of the local one (packages/mcp-local). */
  readonly tools: Readonly<Record<"mcp" | "mcp-local", Readonly<Record<string, Tool>>>>;
  readonly commands: Readonly<Record<string, Command>>;
  /** What a command writes with `--json`, by what it was asked. */
  readonly documents: Readonly<Record<string, unknown>>;
}

/** An order, an acknowledgement, a file refused by its envelope, one by its registry. */
const INSPECTED = [
  "samples/edifact/valid/contrl-s3-unoa-rejected.edi",
  "samples/edifact/valid/orders-d96a-s3-unoa-minimal.edi",
  "samples/edifact/invalid/unt-count-mismatch.edi",
  "samples/edifact/invalid/unknown-code.edi",
];
const FLOW = "examples/flows/orders-to-csv";

/** The commands whose JSON is kept, run in a version of the repository. */
const DOCUMENTS: readonly (readonly [what: string, arguments: readonly string[]])[] = [
  ...INSPECTED.map((path) => [`libredi inspect --json of ${path}`, ["inspect", path]] as const),
  [
    "libredi compare --json of two orders",
    [
      ...["compare", `${FLOW}/fixtures/po-0100.orders.csv`],
      ...[`${FLOW}/fixtures/po-0101-decimal-comma.orders.csv`, "--flow", `${FLOW}/flow.yaml`],
    ],
  ],
];

/** The schema without its prose, which breaks nothing and would change at every release. */
function withoutProse(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutProse);
  if (typeof schema !== "object" || schema === null) return schema;
  const entries = Object.entries(schema).filter(
    ([keyword, value]) =>
      keyword !== "$schema" && !(keyword === "description" && typeof value === "string"),
  );
  return Object.fromEntries(entries.map(([keyword, value]) => [keyword, withoutProse(value)]));
}

// biome-ignore lint/suspicious/noExplicitAny: the modules of another version have types of their own
type Module = Record<string, any>;
const load = (folder: string, path: string): Promise<Module> =>
  import(/* @vite-ignore */ pathToFileURL(`${folder}${path}`).href);

async function toolsOf(server: Module): Promise<Record<string, Tool>> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "compatibility", version: "0.0.0" });
  await server["connect"](serverSide);
  await client.connect(clientSide);
  try {
    const tools: Record<string, Tool> = {};
    for (const { name, inputSchema, outputSchema } of (await client.listTools()).tools) {
      tools[name] = {
        inputSchema: withoutProse(inputSchema) as Schema,
        ...(outputSchema === undefined
          ? {}
          : { outputSchema: withoutProse(outputSchema) as Schema }),
      };
    }
    return tools;
  } finally {
    await client.close();
  }
}

/**
 * Reads the programs of the checkout in `folder` (with a `/` at the end), its modules installed.
 * They run on the files of `files`, a version of the repository too.
 */
export async function programsOf(folder: string, files = folder): Promise<Programs> {
  const remote = await load(folder, "services/mcp/src/tools.ts");
  const local = await load(folder, "packages/mcp-local/src/server.ts");
  const createRemote = remote["createTools"] ?? remote["createReadTools"];
  if (typeof createRemote !== "function") {
    throw new Error(
      "services/mcp/src/tools.ts makes its tools under another name: say which, in packages/compatibility/src/programs.ts",
    );
  }
  const work = await mkdtemp(join(tmpdir(), "libredi-programs-"));
  let tools: Programs["tools"];
  try {
    await mkdir(join(work, "drafts"));
    // The local server has all its tools once it has a folder for the drafts. No tool is called.
    const folders = await local["Folders"].open([work], work);
    const drafts = await local["Drafts"].open(join(work, "drafts"), work);
    tools = {
      mcp: await toolsOf(createRemote(() => ({}))),
      "mcp-local": await toolsOf(local["createServer"](folders, "0.0.0", { drafts })),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  const { run, USAGE } = await load(folder, "packages/cli/src/run.ts");
  const help = async (...command: string[]): Promise<string> => {
    let out = "";
    await run([...command, "--help"], {
      env: {},
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        throw new Error(`libredi ${command.join(" ")} --help: ${text}`);
      },
    });
    return out;
  };
  const commands: Record<string, Command> = {};
  const list = (USAGE as string).split("Commands:")[1]?.split("\nRun `")[0] ?? "";
  // `  flow import <flow.yaml> --api <url>`: two spaces, then the words before its arguments.
  for (const [, name] of list.matchAll(/^ {2}([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*)(?= |$)/gm)) {
    const text = await help(...(name as string).split(" "));
    commands[name as string] = {
      options: [...new Set(text.match(/(?<![\w-])--[a-z][a-z0-9-]*/g) ?? [])].sort(),
      // `  0  converted`, or `Exit status: 0 when the flow is imported, 1 when ...`.
      statuses: [
        ...new Set(
          [...(text.split(/^Exit status/m)[1] ?? "").matchAll(/(?<=[\s:])(\d)(?= )/g)].map(
            (match) => match[1] as string,
          ),
        ),
      ],
    };
  }

  const { cli, corpusRegistryFolder } = await load(folder, "packages/cli/src/testing.ts");
  const registries = await corpusRegistryFolder();
  const documents: Record<string, unknown> = {};
  try {
    for (const [what, command] of DOCUMENTS) {
      // The paths are relative: the document says them, and is then the same on every machine.
      const registry = command[0] === "inspect" ? ["--registry", registries.folder] : [];
      const ran = await cli([...command, "--json", ...registry], { cwd: files });
      if (ran.out === "") throw new Error(`${what}: ${ran.err}`);
      documents[what] = JSON.parse(ran.out);
    }
  } finally {
    await registries.remove();
  }
  return { tools, commands, documents };
}

/** Texts for a person: their words may change, never their place. */
const PROSE = new Set(["message", "hint"]);

/** What a reader of `before` no longer finds in `after`: a new property is no break. */
export function missingFrom(before: unknown, after: unknown, path = ""): string[] {
  const kind = (value: unknown) =>
    value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (kind(before) !== kind(after)) {
    return [`${path}: ${kind(before)} becomes ${after === undefined ? "nothing" : kind(after)}`];
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) {
      return [`${path}: ${before.length} items become ${after.length}`];
    }
    return before.flatMap((item, i) => missingFrom(item, after[i], `${path}[${i}]`));
  }
  if (typeof before === "object" && before !== null) {
    return Object.entries(before).flatMap(([name, value]) =>
      missingFrom(
        value,
        (after as Record<string, unknown>)[name],
        path === "" ? name : `${path}.${name}`,
      ),
    );
  }
  const prose = PROSE.has(path.split(".").at(-1) ?? "") && typeof before === "string";
  return before === after || prose
    ? []
    : [`${path}: ${JSON.stringify(before)} becomes ${JSON.stringify(after)}`];
}

/** What breaks for the assistants and the scripts that use the programs, one line each. */
export function comparePrograms(before: Programs, after: Programs): string[] {
  const found: string[] = [];
  for (const server of ["mcp", "mcp-local"] as const) {
    for (const [name, tool] of Object.entries(before.tools[server])) {
      const what = `${server}: tool ${name}`;
      const now = after.tools[server][name];
      if (now === undefined) {
        found.push(`${what}: is removed`);
        continue;
      }
      const sides = [
        ["input", "accepts", tool.inputSchema, now.inputSchema],
        ["output", "gives", tool.outputSchema, now.outputSchema],
      ] as const;
      for (const [side, direction, one, other] of sides) {
        if (one === undefined) continue;
        const located = (schema: Schema) => ({
          set: new SchemaSet(new Map([["", schema]])),
          schema: { schema, file: "" },
        });
        const options = { side: direction };
        const gone = compareSchemas(
          located(one),
          located(other ?? true),
          `${what}: ${side}`,
          options,
        );
        // An assistant reads the inputs at each connection, and gives no other: a tool may refuse
        // what it does not know.
        const refused = `${what}: ${side}: unknown properties are no longer accepted`;
        found.push(...gone.filter((line) => line !== refused));
      }
    }
  }
  for (const [name, command] of Object.entries(before.commands)) {
    const what = `libredi ${name}`;
    const now = after.commands[name];
    if (now === undefined) {
      found.push(`${what}: is removed`);
      continue;
    }
    for (const option of command.options) {
      if (!now.options.includes(option)) found.push(`${what}: option ${option} is removed`);
    }
    for (const status of command.statuses) {
      if (!now.statuses.includes(status)) found.push(`${what}: exit status ${status} is removed`);
    }
  }
  for (const [what, document] of Object.entries(before.documents)) {
    found.push(...missingFrom(document, after.documents[what]).map((one) => `${what}: ${one}`));
  }
  return found;
}
