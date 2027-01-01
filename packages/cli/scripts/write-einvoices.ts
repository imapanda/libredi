/*
 * Writes the electronic invoices of the reference flows that have an e-invoice format, from their
 * EDIFACT fixtures, into <folder>/ubl and <folder>/cii: each fixture in both syntaxes, whatever the
 * one of its flow. scripts/en16931-validate.sh checks them against the EN 16931 validation
 * artefacts, next to those packages/einvoice writes from canonical invoices.
 *
 *   node scripts/write-einvoices.ts <folder>
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { createMappingPool } from "@libredi/mapping/pool";
import { type Flow, loadFlow } from "../src/flow.ts";
import { convertInbound } from "../src/pipeline.ts";

const folder = process.argv[2];
if (folder === undefined) throw new Error("usage: write-einvoices.ts <folder>");
const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const pool = createMappingPool({ size: 1 });
let written = 0;
try {
  for (const syntax of ["ubl", "cii"] as const) {
    await mkdir(join(folder, syntax), { recursive: true });
    for (const name of (await readdir(flows)).sort()) {
      const flow = await loadFlow(join(flows, name, "flow.yaml"));
      if (flow.format.format !== "einvoice") continue;
      const inSyntax: Flow = { ...flow, format: { ...flow.format, syntax } };
      // The fixtures, and the other invoices of `cases/`, which the flow file does not name.
      const cases = (await readdir(join(flow.folder, "cases"))).sort();
      const sources = [
        ...flow.fixtures.map(({ input }) => resolve(flow.folder, input as string)),
        ...cases.map((file) => join(flow.folder, "cases", file)),
      ];
      for (const source of sources) {
        const files = await convertInbound(
          inSyntax,
          await readFile(source),
          corpusRegistries,
          pool,
        );
        for (const file of files) {
          const target = `${name}.${basename(source, ".edi")}.${file.name}`;
          await writeFile(join(folder, syntax, target), file.bytes);
          written++;
        }
      }
    }
  }
} finally {
  await pool.close();
}
if (written === 0) throw new Error("no reference flow has an e-invoice format");
process.stdout.write(`${written} files written from the EDIFACT fixtures to ${folder}\n`);
