import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

/*
 * The code blocks of the pages are what the code takes: a shell reads them, the JSON and the YAML
 * follow the schemas of contracts/, the bodies of the calls are those of the api, and the options of
 * `libredi` and the names imported from a package exist. What the pages name besides is in
 * docs.test.ts; the examples of connectors.json are read by the connectors' own loader
 * (services/connectors/internal/service/docs_test.go).
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

interface Block {
  /** `docs/install.md:220`, the line of the fence. */
  readonly at: string;
  readonly page: string;
  readonly line: number;
  readonly language: string;
  readonly text: string;
}

const pages = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "*.md"],
  {
    cwd: root,
    encoding: "utf8",
  },
)
  .split("\0")
  .filter((path) => path !== "" && path !== "CHANGELOG.md" && existsSync(join(root, path)))
  .filter((path) => !/^(\.claude|docs\/research|site)\//.test(path));

const blocks: Block[] = pages.flatMap((page) => {
  const text = read(page);
  return [...text.matchAll(/^( *)```([a-z]+)\n([\s\S]*?)^\1```$/gm)].map((match) => {
    const [, indent = "", language = "", body = ""] = match;
    const line = text.slice(0, match.index).split("\n").length;
    return {
      at: `${page}:${line}`,
      page,
      line,
      language,
      text: body.replaceAll(new RegExp(`^${indent}`, "gm"), ""),
    };
  });
});
const shell = blocks.filter(({ language }) => ["bash", "sh"].includes(language));

/** What a page writes for the reader to replace (`<id>`, `<the partner's id>`), as a word. */
const filled = (text: string) => text.replace(/<[a-zA-Z][\w .,'/-]*>/g, "1");

/** The languages of the blocks: those that a test here reads, and those that none can. */
const CHECKED = ["bash", "sh", "json", "yaml", "ts"];
const NOT_CHECKED = ["text", "mermaid", "cron", "sql", "csv", "jsonl", "xml"];

it("has blocks to check, each of a language this test knows", () => {
  expect(shell.length).toBeGreaterThan(120);
  expect(blocks.filter(({ language }) => language === "json").length).toBeGreaterThan(15);
  // Every fence of every page is one of a block found above: none is skipped in silence.
  const fences = pages.flatMap((page) => read(page).match(/^ *```.*$/gm) ?? []);
  expect(fences.length).toBe(blocks.length * 2);
  const unknown = blocks.filter(({ language }) => ![...CHECKED, ...NOT_CHECKED].includes(language));
  expect(unknown.map(({ at, language }) => `${at}: ${language}`)).toEqual([]);
});

// One shell for each block: a second on an idle machine, more on a busy one.
it("has shell blocks that a shell reads, each whole: a part of a script is `text`", {
  timeout: 60_000,
}, () => {
  const wrong = shell.flatMap(({ page, line, text }) => {
    const { status, stderr } = spawnSync("bash", ["-n"], { input: filled(text), encoding: "utf8" });
    if (status === 0) return [];
    const [, of = "0", message = stderr] = /^bash: line (\d+): (.*)$/m.exec(stderr) ?? [];
    return [`${page}:${line + Number(of)}: ${message}`];
  });
  expect(wrong).toEqual([]);
});

describe("the bodies that the pages send to the api", () => {
  const spec = parse(read("contracts/openapi/api.yaml")) as {
    paths: Record<string, Record<string, { requestBody?: { content: Record<string, unknown> } }>>;
  };
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ ...spec, $id: "https://libredi.test/api" });
  const pointer = (part: string) =>
    encodeURIComponent(part.replace(/~/g, "~0").replace(/\//g, "~1"));

  /** The schema of a body, by its method and a path as a page writes it. */
  function schemaOf(method: string, path: string) {
    const words = path.replace(/\?.*$/, "").split("/");
    const route = Object.keys(spec.paths)
      // `/tokens/current` before `/tokens/{id}`.
      .sort((a, b) => a.split("{").length - b.split("{").length)
      .find((known) => {
        const parts = known.slice(1).split("/");
        return (
          parts.length === words.length &&
          parts.every((part, n) => part.startsWith("{") || part === words[n]) &&
          spec.paths[known]?.[method.toLowerCase()]?.requestBody?.content["application/json"] !==
            undefined
        );
      });
    if (route === undefined) return undefined;
    return ajv.getSchema(
      `https://libredi.test/api#/paths/${pointer(route)}/${method.toLowerCase()}/requestBody/content/application~1json/schema`,
    );
  }

  it("are those of the alert settings, in the example of alerts.json too", () => {
    // The worker refuses in its file what the api refuses (docs/operations.md, "Alerts").
    const files = blocks
      .filter(({ page, language }) => page === "docs/operations.md" && language === "json")
      .map(({ text }) => JSON.parse(text) as { consoleUrl?: string; environments?: object })
      .filter((document) => document.environments !== undefined);
    const validate = ajv.getSchema(
      "https://libredi.test/api#/components/schemas/AlertSettingsUpdate",
    );
    const settings = files.flatMap(({ consoleUrl, environments }) =>
      Object.values(environments ?? {}).map((environment) => ({ consoleUrl, ...environment })),
    );
    expect(settings.length).toBeGreaterThan(0);
    for (const one of settings) {
      validate?.(one);
      expect(validate?.errors ?? []).toEqual([]);
    }
  });

  /** A body as the shell gives it to the command: in single quotes as it is, in double ones read. */
  const BODY = String.raw`'(\{[^']*\})'|"(\{(?:[^"\\]|\\.)*\})"`;
  const bodyOf = (single = "", double = "") =>
    single !== "" ? single : double.replace(/\\(["\\$])/g, "$1").replace(/\$\w+/g, "1");

  const calls = shell.flatMap(({ at, text }) => {
    const joined = filled(text).replace(/\\\n\s*/g, " ");
    const curls = joined
      .split(/\n(?! )|&&|\|/)
      .filter((command) => /\bcurl\b/.test(command))
      .flatMap((command) => {
        const body = new RegExp(`(?:-d|--data(?:-raw)?) +(?:${BODY})`).exec(command);
        const path = /(?:\/api|\$api)\/(?!v2\/)([^\s"'?]+)/.exec(command)?.[1];
        if (body === null || path === undefined) return [];
        const method = /(?:-X|--request) *([A-Z]+)/.exec(command)?.[1] ?? "POST";
        return [{ at, method, path, body: bodyOf(body[1], body[2]) }];
      });
    // The helpers that install.md and day-2.md define: `post tokens '{…}'`, `send PUT "x" '{…}'`.
    const helpers = [
      ...joined.matchAll(
        new RegExp(`\\b(?:post|send +([A-Z]+)) +"?([a-z][^\\s"']*)"?\\s+(?:${BODY})`, "g"),
      ),
    ].map(([, method = "POST", path = "", single, double]) => ({
      at,
      method,
      path,
      body: bodyOf(single, double),
    }));
    return [...curls, ...helpers];
  });

  it("has some", () => {
    expect(calls.length).toBeGreaterThan(19);
  });

  it.each(calls)("$at $method $path", ({ method, path, body }) => {
    const validate = schemaOf(method, path.replace(/\$\{?\w+\}?/g, "1"));
    expect(validate, `${method} ${path} takes no JSON in contracts/openapi/api.yaml`).toBeDefined();
    validate?.(JSON.parse(body));
    expect(validate?.errors ?? [], `the contract refuses ${body}`).toEqual([]);
  });
});

describe("the documents that the pages show", () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const schema = (path: string) => JSON.parse(read(`contracts/${path}`)) as Record<string, unknown>;
  // All of them, as one may refer to another of any folder.
  for (const path of readdirSync(join(root, "contracts"), { recursive: true })) {
    if (String(path).endsWith(".schema.json")) ajv.addSchema(schema(String(path)));
  }
  const load = (path: string) => parse(read(path)) as Document;
  type Document = Record<string, unknown>;

  /** The parts of a document that a page shows alone, put in a whole one. */
  const registryParts = (part: Document): Document => {
    const whole = load("contracts/registry/examples/fictitious-registry.json");
    for (const [name, entry] of Object.entries(part) as [string, Document][]) {
      const list =
        "codes" in entry ? "codeLists" : "elements" in entry ? "segments" : "dataElements";
      whole[list] = { ...(whole[list] as Document), [name]: entry };
    }
    return whole;
  };
  const mapping = "contracts/mapping/examples/csv-to-order-response.mapping.yaml";

  /** What kind of document an example is, by what it holds: its schema, and the whole of it. */
  function kindOf(page: string, example: Document): [schema: string, whole: Document] | undefined {
    const has = (...keys: string[]) => keys.every((key) => key in example);
    // A flow names its ERP format, in a key of the same name.
    if (has("formatVersion", "mappings")) return ["flow/flow.schema.json", example];
    if (has("formatVersion", "format")) {
      return [`erp-formats/v1/${String(example["format"])}.schema.json`, example];
    }
    if (has("formatVersion", "fields")) return ["mapping/mapping.schema.json", example];
    if (has("schemaVersion", "directory")) return ["overrides/overrides.schema.json", example];
    if (has("schemaVersion", "environments")) return ["retention/retention.schema.json", example];
    if (page === "contracts/flow/README.md") {
      const whole = load("examples/flows/orders-to-csv/flow.yaml");
      return ["flow/flow.schema.json", { ...whole, ...example }];
    }
    if (page === "contracts/registry/README.md") {
      return ["registry/registry.schema.json", registryParts(example)];
    }
    if (page === "contracts/mapping/README.md" && !has("interchange")) {
      const settings = ["flow", "fields", "lookups", "fixtures"].some((key) => key in example);
      const part = settings ? example : { fields: example };
      return ["mapping/mapping.schema.json", { ...load(mapping), ...part }];
    }
    return undefined;
  }

  /** A JSON block: a document, or several in a list, or members of an object, without what is around. */
  function jsonOf(text: string): Document[] {
    const bare = text.trim().replace(/,$/, "");
    for (const whole of [bare, `[${bare}]`, `{${bare}}`]) {
      try {
        return [JSON.parse(whole) as Document | Document[]].flat();
      } catch {
        // The next way to read it.
      }
    }
    throw new Error(`not JSON: ${bare.slice(0, 80)}`);
  }

  const examples = blocks
    .filter(({ language }) => ["json", "yaml"].includes(language))
    .flatMap(({ at, page, language, text }) => {
      const documents =
        language === "yaml"
          ? parseAllDocuments(text).map((document) => document.toJS() as Document)
          : jsonOf(text);
      return documents.flatMap((document) => {
        const kind = kindOf(page, document);
        return kind === undefined ? [] : [{ at, path: kind[0], whole: kind[1] }];
      });
    });

  it("are of each kind", () => {
    const kinds = new Set(examples.map(({ path }) => path));
    for (const kind of [
      "erp-formats/v1/csv.schema.json",
      "erp-formats/v1/einvoice.schema.json",
      "erp-formats/v1/fixed-width.schema.json",
      "erp-formats/v1/xml.schema.json",
      "flow/flow.schema.json",
      "mapping/mapping.schema.json",
      "overrides/overrides.schema.json",
      "registry/registry.schema.json",
      "retention/retention.schema.json",
    ]) {
      expect(kinds).toContain(kind);
    }
  });

  it.each(examples)("$at follows $path", ({ path, whole }) => {
    const validate = ajv.getSchema(schema(path)["$id"] as string);
    validate?.(whole);
    expect(validate).toBeDefined();
    expect(validate?.errors ?? []).toEqual([]);
  });
});

describe("the command line that the pages give", () => {
  const SOURCES: Readonly<Record<string, string>> = {
    inspect: "packages/cli/src/inspect.ts",
    convert: "packages/cli/src/convert.ts",
    compare: "packages/cli/src/compare.ts",
    test: "packages/cli/src/test-mapping.ts",
    "pilot day": "packages/cli/src/pilot.ts",
    recheck: "packages/cli/src/recheck.ts",
    "flow import": "packages/cli/src/flow-import.ts",
    "registry build": "packages/registry/src/cli.ts",
  };
  const pattern = new RegExp(
    `\\blibredi (${Object.keys(SOURCES).join("|")})\\b((?: +[^\\s\`|;&)>]+)*)`,
    "g",
  );

  it.each(pages)("%s", (page) => {
    const wrong = [
      ...read(page)
        .replace(/\\\n\s*/g, " ")
        .matchAll(pattern),
    ].flatMap(([, command = "", args = ""]) => {
      const source = read(SOURCES[command] ?? "");
      return (args.match(/(?<= )--[a-z][a-z-]*/g) ?? [])
        .filter((option) => !new RegExp(`${option}(?![\\w-])`).test(source))
        .map((option) => `libredi ${command} ${option}`);
    });
    expect(wrong).toEqual([]);
  });
});

describe("the imports of the examples in TypeScript", () => {
  const imports = blocks
    .filter(({ language }) => language === "ts")
    .flatMap(({ at, text }) =>
      [...text.matchAll(/import \{([^}]+)\} from "@libredi\/([a-z0-9-]+)(\/[\w/-]+)?"/g)].map(
        ([, names = "", name = "", path = ""]) => ({
          at,
          module: `packages/${name}`,
          entry: `.${path}`,
          names: names.split(",").map((word) => word.replace(/^\s*type /, "").trim()),
        }),
      ),
    );

  /** The source of a module, with that of the files it exports whole. */
  function source(path: string): string {
    const text = read(path);
    const whole = [...text.matchAll(/export \* from "(\.[^"]+)"/g)];
    return [text, ...whole.map(([, file = ""]) => source(join(path, "..", file)))].join("\n");
  }

  it.each(imports)("$at: $module", ({ module, entry, names }) => {
    const { exports } = JSON.parse(read(`${module}/package.json`)) as {
      exports: Record<string, string>;
    };
    expect(exports).toHaveProperty([entry]);
    const text = source(join(module, exports[entry] ?? ""));
    const exported = [
      ...text.matchAll(/export (?:type )?\{([^}]*)\}/g),
      ...text.matchAll(/export (?:async )?(?:const|function|class|interface|type) (\w+)/g),
    ].flatMap(([, found = ""]) =>
      found.split(",").map((word) =>
        word
          .replace(/^\s*type /, "")
          .replace(/.* as /s, "")
          .trim(),
      ),
    );
    expect(names.filter((name) => name !== "" && !exported.includes(name))).toEqual([]);
  });
});
