import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { mappingDocument } from "./mappings.ts";

/*
 * The mapping document an assistant gives, as the tool describes it, against the contract the api
 * checks it with (contracts/mapping/mapping.schema.json): a property or a value the contract gets
 * would otherwise be refused here, or one it loses be offered.
 */

interface Schema {
  readonly $ref?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly items?: Schema;
  readonly additionalProperties?: Schema | boolean;
  readonly $defs?: Readonly<Record<string, Schema>>;
}

/** What a schema says of names and values, a line each; the fields of a group are not followed. */
function facts(schema: Schema, root: Schema, path = ""): string[] {
  const at =
    schema.$ref === undefined
      ? schema
      : (root.$defs?.[schema.$ref.replace("#/$defs/", "")] as Schema);
  if (path.split(".fields").length > 2) return [];
  const values = at.enum ?? (at.const === undefined ? undefined : [at.const]);
  const rest = at.additionalProperties;
  return [
    ...(values === undefined ? [] : [`${path} is ${JSON.stringify(values)}`]),
    ...(rest === false ? [`${path} has no other property`] : []),
    ...(typeof rest === "object" ? facts(rest, root, `${path}.*`) : []),
    ...(at.items === undefined ? [] : facts(at.items, root, `${path}[]`)),
    ...Object.entries(at.properties ?? {}).flatMap(([name, property]) => [
      `${path}.${name}${at.required?.includes(name) === true ? " is needed" : ""}`,
      ...facts(property, root, `${path}.${name}`),
    ]),
  ];
}

describe("the mapping document of create_mapping_version", () => {
  it("is the one of the contract", () => {
    const contract = JSON.parse(
      readFileSync(
        new URL("../../../../contracts/mapping/mapping.schema.json", import.meta.url),
        "utf8",
      ),
    ) as Schema;
    const tool = z.toJSONSchema(mappingDocument, { io: "input" }) as Schema;
    const wanted = facts(contract, contract).sort();
    expect(wanted).toContain(".flow.message.syntax is needed");
    expect(wanted.length).toBeGreaterThan(30);
    expect(facts(tool, tool).sort()).toEqual(wanted);
  });
});
