import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { convertInbound, convertOutbound } from "@libredi/flows";
import { compileMapping, diffJson } from "@libredi/mapping";
import { createMappingPool } from "@libredi/mapping/pool";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "./flow.ts";

/*
 * The reference flows of examples/flows: each mapping passes its own fixtures, and each fixture of
 * a flow, run through the whole chain, gives its expected files byte for byte. The registries are
 * the hand-written ones of the sample corpus (ADR 7).
 */

const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const names = readdirSync(flows, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

describe("the reference flows", () => {
  const pool = createMappingPool({ size: 2 });
  afterAll(() => pool.close());

  it("are the three of the roadmap", () => {
    expect(names.sort()).toEqual(["csv-to-desadv", "csv-to-ordrsp", "orders-to-csv"]);
  });

  describe.each(names)("%s", (name) => {
    const path = `${flows}${name}/flow.yaml`;

    it("has mappings that pass their own fixtures", async () => {
      const flow = await loadFlow(path);
      for (const mapping of flow.mappings) {
        const compiled = compileMapping(mapping);
        for (const fixture of mapping.fixtures) {
          const output = await compiled.run(fixture.input);
          expect(diffJson(fixture.expected, output), `${mapping.name}: ${fixture.name}`).toEqual(
            [],
          );
        }
      }
    });

    it("gives the expected files for each fixture", async () => {
      const flow = await loadFlow(path);
      expect(flow.fixtures.length).toBeGreaterThan(0);
      const at = (file: string) => readFile(resolve(flow.folder, file));
      for (const fixture of flow.fixtures) {
        if (flow.direction === "inbound") {
          const outputs = await convertInbound(
            flow,
            await at(fixture.input as string),
            corpusRegistries,
            pool,
          );
          const expected = fixture.expected as Record<string, string>;
          expect(outputs.map((file) => file.name).sort()).toEqual(Object.keys(expected).sort());
          for (const file of outputs) {
            expect(Buffer.from(file.bytes), `${fixture.name}: ${file.name}`).toEqual(
              await at(expected[file.name] as string),
            );
          }
        } else {
          const inputs: Record<string, Uint8Array> = {};
          for (const [file, input] of Object.entries(fixture.input as Record<string, string>)) {
            inputs[file] = await at(input);
          }
          const bytes = await convertOutbound(flow, inputs, corpusRegistries, pool, {
            reference: fixture.reference as string,
            preparedAt: fixture.preparedAt as string,
          });
          const expected = await at(fixture.expected as string);
          expect(Buffer.from(bytes).toString("latin1"), fixture.name).toBe(
            expected.toString("latin1"),
          );
          // The expected file itself is a valid interchange, whoever edits it next.
          expect(validate(expected, { registries: [...corpusRegistries] }).issues).toEqual([]);
        }
      }
    });
  });
});
