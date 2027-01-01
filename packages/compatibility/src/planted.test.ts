import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusRegistryFolder } from "@libredi/cli/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commitBefore, ROOT, snapshot, type Tree, workingTree } from "./baseline.ts";
import programs from "./generated/programs.json" with { type: "json" };
import { installationBreaks } from "./installation.ts";
import { comparePrograms, missingFrom, type Programs } from "./programs.ts";
import { exampleBreaks, flowBreaks, mappingBreaks, sampleBreaks } from "./release.ts";

/*
 * The checks that run the files of a release see a break: here, files of this checkout are changed
 * as if an earlier release had accepted, or given, something else.
 */

const now = workingTree();
const FLOW = "examples/flows/orders-to-csv";
let folder: string;
let registries: Awaited<ReturnType<typeof corpusRegistryFolder>>;

beforeAll(async () => {
  folder = `${await mkdtemp(join(tmpdir(), "libredi-planted-"))}/`;
  registries = await corpusRegistryFolder();
});
afterAll(async () => {
  await registries?.remove();
  if (folder !== undefined) await rm(folder, { recursive: true, force: true });
});

/** A release that has only some files of this checkout, one of them changed. */
async function release(paths: RegExp, file: string, from: string, to: string): Promise<Tree> {
  const root = `${await mkdtemp(join(folder, "release-"))}/`;
  const kept = now.paths.filter((path) => paths.test(path));
  for (const path of kept) await cp(`${ROOT}${path}`, `${root}${path}`);
  const text = await readFile(`${root}${file}`, "utf8");
  expect(text).toContain(from);
  await writeFile(`${root}${file}`, text.replace(from, to));
  const { readFileSync } = await import("node:fs");
  return {
    name: "a planted release",
    folder: root,
    paths: kept,
    has: (path) => kept.includes(path),
    text: (path) => readFileSync(`${root}${path}`, "utf8"),
  };
}
const flow = (file: string, from: string, to: string) =>
  release(/^examples\/flows\/orders-to-csv\//, `${FLOW}/${file}`, from, to);
const whats = (breaks: readonly { what: string }[]) => breaks.map(({ what }) => what);

describe("a release whose files", () => {
  it("have a key that the mapping format no longer knows is refused", async () => {
    const tree = await flow("orders.mapping.yaml", "fields:", "extraKey: true\nfields:");
    expect(whats(await mappingBreaks(tree))).toEqual([`${FLOW}/orders.mapping.yaml: is refused`]);
    const [broken] = await flowBreaks(tree, registries.folder, await mkdtemp(join(folder, "w-")));
    expect(broken).toMatchObject({
      what: expect.stringMatching(
        /^examples\/flows\/orders-to-csv\/flow\.yaml: fixture ".*": fails$/,
      ),
      how: expect.stringContaining("extraKey"),
    });
    expect(whats(await installationBreaks(tree))).toEqual([`${FLOW}/flow.yaml: is not imported`]);
  }, 60_000);

  it("gave another output is a break, of the mapping and of the file", async () => {
    const mapping = await flow("orders.mapping.yaml", "documentNumber: PO-", "documentNumber: XX-");
    expect(whats(await mappingBreaks(mapping))).toEqual([
      expect.stringMatching(/orders\.mapping\.yaml: fixture ".*": gives another output$/),
    ]);
    const csv = await flow("fixtures/po-0100.orders.csv", "PO-0100", "PO-0999");
    const work = await mkdtemp(join(folder, "w-"));
    expect(whats(await flowBreaks(csv, registries.folder, work))).toEqual([
      expect.stringMatching(/flow\.yaml: fixture ".*": gives other files$/),
    ]);
  }, 60_000);

  it("hold an example that its contract now refuses is a break", async () => {
    const path = "contracts/retention/examples/retention.json";
    const tree = await release(/^contracts\/retention\/examples\//, path, "{", '{ "former": 1,');
    expect(exampleBreaks(tree)).toEqual([
      { what: `${path}: is no longer valid`, how: expect.stringContaining("additional") },
    ]);
  });

  it("hold a sample that gave another error is a break", async () => {
    const path = "samples/edifact/invalid/unt-count-mismatch";
    const only = /^samples\/edifact\/invalid\/unt-count-mismatch\./;
    const tree = await release(only, `${path}.expected.json`, '"UNT_COUNT_MISMATCH"', '"OTHER"');
    expect(whats(await sampleBreaks(tree, registries.folder))).toEqual([
      `${path}.edi: gives UNT_COUNT_MISMATCH, not OTHER`,
    ]);
  });
});

describe("the programs of a release", () => {
  const before = programs as unknown as Programs;
  const after = (change: (programs: Programs) => void): string[] => {
    const changed = structuredClone(before);
    change(changed);
    return comparePrograms(before, changed);
  };
  // biome-ignore lint/suspicious/noExplicitAny: edited in place
  type Editable = any;

  it.each<[string, (programs: Editable) => void, string[]]>([
    ["nothing", () => {}, []],
    [
      "a removed tool",
      ({ tools }) => {
        delete tools.mcp.list_flows;
      },
      ["mcp: tool list_flows: is removed"],
    ],
    [
      "an input that becomes required",
      ({ tools }) => {
        tools.mcp.list_messages.inputSchema.required.push("partnerId");
      },
      ["mcp: tool list_messages: input.partnerId: is now required"],
    ],
    [
      "a renamed input",
      ({ tools }) => {
        const { properties } = tools["mcp-local"].explain_error.inputSchema;
        properties.errorCode = properties.code;
        delete properties.code;
      },
      ["mcp-local: tool explain_error: input.code: is no longer read"],
    ],
    [
      "a removed command",
      ({ commands }) => {
        delete commands.compare;
      },
      ["libredi compare: is removed"],
    ],
    [
      "a removed option and exit status",
      ({ commands }) => {
        commands.convert.options = ["--flow"];
        commands.convert.statuses = ["0", "1", "2", "3"];
      },
      expect.arrayContaining([
        "libredi convert: option --registry is removed",
        "libredi convert: exit status 4 is removed",
      ]),
    ],
    [
      "a JSON output that lost a field",
      ({ documents }) => {
        const inspected =
          "libredi inspect --json of samples/edifact/invalid/unt-count-mismatch.edi";
        delete documents[inspected].counts;
        delete documents["libredi compare --json of two orders"].summary;
      },
      [
        "libredi inspect --json of samples/edifact/invalid/unt-count-mismatch.edi: counts: object becomes nothing",
        "libredi compare --json of two orders: summary: object becomes nothing",
      ],
    ],
  ])("%s", (_, change, expected) => {
    expect(after(change)).toEqual(expected);
  });

  it("may write more in JSON, and say it in other words", () => {
    const one = { a: 1, issues: [{ code: "X", message: "one" }] };
    const more = { a: 1, b: 2, issues: [{ code: "X", message: "other", line: 3 }] };
    expect(missingFrom(one, more)).toEqual([]);
    expect(missingFrom(one, { a: "1", issues: [] })).toEqual([
      "a: number becomes string",
      "issues: 1 items become 0",
    ]);
    expect(missingFrom(one, { a: 2, issues: [{ code: "Y", message: "" }] })).toEqual([
      "a: 1 becomes 2",
      'issues[0].code: "X" becomes "Y"',
    ]);
  });
});

describe("the versions compared", () => {
  it("say what to fetch when the checkout does not have one", () => {
    const commit = "0".repeat(40);
    expect(() => snapshot("v0.0.0", commit)).toThrow(
      `git fetch --no-tags --depth=1 origin ${commit}`,
    );
  });

  it("are the first parent of the commit in the CI, which must have it", () => {
    expect(commitBefore({ GITHUB_ACTIONS: "true" })).toMatch(/^[0-9a-f]{40}$/);
  });
});
