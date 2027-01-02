import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REFERENCE } from "./generated/reference.ts";

/*
 * The texts of read_reference are those of the repository. LIBREDI_UPDATE_DOCS=1 makes the module
 * again after a change of the pages.
 */

const MODULE = fileURLToPath(new URL("./generated/reference.ts", import.meta.url));
const repository = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

/** A canonical schema with the definitions it uses, without what only a validator needs. */
function canonical(file: string): string {
  const strip = ({ $schema: _, $id: __, ...schema }: Record<string, unknown>) => schema;
  const read = (name: string) =>
    strip(JSON.parse(repository(`contracts/canonical/v1/${name}.schema.json`)));
  return JSON.stringify({ [file]: read(file), common: read("common") });
}

/** The page without its front links, whose targets an assistant cannot open. */
const mapping = () =>
  repository("docs/mapping-reference.md").replace(/\[([^\]]+)\]\((?!https?:)[^)]*\)/g, "$1");

/** The canonical documents of the contract by the names mappings use: `order-response`, orderResponse. */
const documents = () =>
  readdirSync(new URL("../../../contracts/canonical/v1/", import.meta.url))
    .filter((file) => file.endsWith(".schema.json") && file !== "common.schema.json")
    .map((file) => file.replace(".schema.json", ""))
    .sort()
    .map(
      (file) =>
        [file.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()), file] as const,
    );

function written(): string {
  const texts = {
    mapping: mapping(),
    ...Object.fromEntries(documents().map(([name, file]) => [name, canonical(file)])),
  };
  return [
    "// Made by reference.test.ts from docs/mapping-reference.md and contracts/canonical/v1:",
    "// LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/mcp exec vitest run src/reference.test.ts",
    "export const REFERENCE = {",
    ...Object.entries(texts).map(([topic, text]) => `  ${topic}:\n    ${JSON.stringify(text)},`),
    "} as const;",
    "",
  ].join("\n");
}

describe("the texts of read_reference", () => {
  it("are those of the repository", () => {
    if (process.env["LIBREDI_UPDATE_DOCS"] === "1") writeFileSync(MODULE, written());
    expect(existsSync(MODULE)).toBe(true);
    expect(
      readFileSync(MODULE, "utf8"),
      "out of date: LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/mcp exec vitest run src/reference.test.ts",
    ).toBe(written());
  });

  it("have every canonical document, by the name a mapping gives it", () => {
    const contract = JSON.parse(repository("contracts/mapping/mapping.schema.json"));
    const { canonical: about } = contract.properties.flow.properties;
    const kinds: string[] = about.properties.documentType.enum;
    expect(Object.keys(REFERENCE).sort()).toEqual(["mapping", ...kinds].sort());
  });

  it("fit in a few parts of an answer, and say what they are for", () => {
    expect(REFERENCE.mapping).toContain("# Mapping reference");
    expect(REFERENCE.mapping).toContain("SG25");
    for (const [topic, text] of Object.entries(REFERENCE)) {
      expect(text.length, topic).toBeGreaterThan(5_000);
      expect(text.length, topic).toBeLessThan(50_000);
    }
  });
});
