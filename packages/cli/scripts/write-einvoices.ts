/*
 * Writes the electronic invoices of the reference flows that have an e-invoice format, from their
 * EDIFACT fixtures and cases, and one of 2,000 lines, into <folder>/ubl and <folder>/cii: each in
 * both syntaxes, whatever the one of its flow. scripts/en16931-validate.sh checks them against the EN 16931 validation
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
import { longInvoic } from "../src/testing/long-invoic.ts";

const folder = process.argv[2];
if (folder === undefined) throw new Error("usage: write-einvoices.ts <folder>");
const flows = fileURLToPath(new URL("../../../examples/flows/", import.meta.url));
const pool = createMappingPool({ size: 1, limits: { timeoutMs: 60_000 } });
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
      const paths = [
        ...flow.fixtures.map(({ input }) => resolve(flow.folder, input as string)),
        ...cases.map((file) => join(flow.folder, "cases", file)),
      ];
      const sources = new Map<string, Uint8Array>([["long", Buffer.from(longInvoic(2000))]]);
      for (const path of paths) sources.set(basename(path, ".edi"), await readFile(path));
      for (const [source, edifact] of sources) {
        const files = await convertInbound(inSyntax, edifact, corpusRegistries, pool);
        for (const file of files) {
          const target = `${name}.${source}.${file.name}`;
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
